# Architecture

## The big picture

```mermaid
flowchart LR
    U[Browser] -- HTTPS / WSS --> CF[(Cloudflare<br/>optional: DNS, DDoS, Turnstile)]
    CF --> C[Caddy<br/>TLS, HTTP/3, load balancer]
    C --> A1[App replica 1<br/>Node.js + Socket.IO]
    C --> A2[App replica N]
    A1 <--> R[(Redis<br/>state, queue, bans,<br/>reports, pub/sub)]
    A2 <--> R
    P[Prometheus] -. scrapes .-> A1 & A2 & R
    G[Grafana] --> P
    GH[GitHub Actions] -- build, scan, push --> GHCR[(ghcr.io)]
    GH -- ssh deploy --> C
```

Everything runs as Docker containers from **one** `docker-compose.yml` on one Linux VM.
Terraform creates the VM; a provider-neutral `cloud-init` file configures it. To move from
Azure to Hetzner (or anywhere), you run a different Terraform folder, restore a Redis
backup, and change the DNS record. Nothing in the app knows which cloud it is on.

## Components

| Component | What it does | Why this choice |
|---|---|---|
| **App** (`app/`) | Express (HTTP API, static site, admin API) + Socket.IO (real-time chat). TypeScript, stateless. | You already knew Express + Socket.IO; TypeScript catches bugs before users do. |
| **Redis** | Single source of truth: sessions, match queues, chat pairs, rate limits, bans, reports, daily stats. Also the Socket.IO pub/sub bus between replicas. | Sub-millisecond, atomic Lua scripts make matchmaking race-free, one small container. |
| **Caddy** | Automatic Let's Encrypt HTTPS, HTTP/3, gzip/zstd, load-balances app replicas with health checks, hides `/metrics`. | Zero-config TLS; nginx + certbot would need much more config. |
| **Prometheus + Grafana** | Metrics, dashboard, alert rules. Optional `monitoring` profile. | Industry standard; same skills you use in your DevOps job. |
| **GitHub Actions** | Test → validate infra → build → vulnerability scan → push → deploy → health check → auto-rollback. | Free for public repos. |

## How a chat works

1. **Age gate.** `POST /api/session` with `ageConfirmed: true` (+ Turnstile token if enabled) returns a
   signed **pass** bound to the user's IP hash and device id, plus a signed **device token** that the
   browser keeps in localStorage and sends back next time. The WebSocket handshake rejects anyone
   without a valid pass, so bots can't skip the gate by talking to the socket directly.
2. **Search.** Client emits `search {interests, note, profile: {gender, country}}`. The note is checked
   (`core/note.ts`) and gender/country are validated (`core/profile.ts`; anything invalid = "not said").
   They are kept only in the session hash, copied to the chat for evidence, and shown to the partner at match time.
   `want`/`only` (who they'd like to meet) are never shown; SEARCH uses them so both sides must accept each other,
   strictly for `PREF_STRICT_SECONDS`, then anyone (unless a woman chose "only"), with a fairness streak cap. The `SEARCH` Lua script (in `app/src/core/lua.ts`)
   runs atomically inside Redis: it looks for a waiting stranger who shares an interest, isn't
   the same device, isn't someone this user reported, and isn't the person they just skipped. If it finds one,
   both are paired in the same atomic step, so two replicas can never grab the same stranger.
   If not, the user is queued. Users with interests fall back to random matching after
   `INTEREST_FALLBACK_SECONDS`.
3. **Chat.** Messages go: client → app (filters + rate limit) → `io.to(partnerSocketId)`. The Redis
   adapter delivers it even if the partner is connected to a different replica.
4. **End.** Skip, disconnect, idle timeout, report or ban runs the `LEAVE` script, which atomically
   unpairs both sides.
5. **Dropped connections (phones).** Phones freeze background tabs, which drops the WebSocket.
   - **Seats:** a tab's records are keyed by its *seat* id, which is the socket id of the tab's first
     connection. Its messages go to a room of that name.
   - **The token:** on connect the server sends a signed seat token (`session` event). The browser keeps
     it in sessionStorage, in this tab only, while chatting.
   - **Grace period:** when a chatting connection drops, the chat is kept for
     `RECONNECT_GRACE_SECONDS` (default 60). The seat is marked `away` and the partner is told
     (`partner_away`).
   - **Coming back:** a reconnect from the same device presenting the token takes the seat back. Any
     older connection still holding it is told `replaced` and closed. The tab gets the messages it
     missed from the chat's rolling transcript (`tx:<id>`), and the partner gets `partner_back`.
   - **Page reloads:** if the phone reloaded the tab, the whole transcript is replayed, so the chat
     is restored on screen.
   - **Expiry:** if the tab is not back in time, the chat ends as a normal disconnect.
   - **Desktop:** closing the page there ends the chat at once, with no wait.
   - **Dead but "open" connections:** a phone back from the background can hold a socket that looks
     connected but is not. A search or room request with no answer in 8s makes the page reconnect and
     send it again, and the page sends an `alive` check (with an ack) whenever it becomes visible.
   - Nothing new is stored: the transcript already existed (60 lines, report evidence).

6. **Private chats (rooms).** `room_create` makes `room:<id>` (a 22-character random id, 128 bits) and
   puts the creator in it to wait. The link is `/#room=<id>`: the id is in the hash, so it never reaches
   server or proxy logs, and the page removes it from the address bar.
   - **PIN:** the server also makes a 6-digit PIN, told only to the creator, and keeps only an HMAC of it
     (`SESSION_SECRET`, bound to the room id). The joiner sends `{id, pin}`. After `ROOM_PIN_TRIES` (5) wrong
     PINs the room is deleted, so guessing has about a 1 in 200,000 chance. Wrong PINs are also limited per browser (10 an hour); right ones never count, so a creator whose phone reconnects often is not blocked. A ban closes the room the banned person was waiting in.
   - **Misuse:** a browser reported in the last 24h can't create rooms. Reports from a private chat are high
     priority and tagged `privateChat`. Messages still pass the same filters; nothing extra is stored.
   - `room_join` runs the `ROOM_JOIN` Lua script: it checks the room still exists and is waiting, that the
     joiner is not the creator's device and not blocked by a report, then pairs both atomically into a
     normal chat (the chat hash carries `room=<id>`). Everything after that (messages, reports, drops) is
     the same as a random chat.
   - **Coming back by the link:** if a full room is joined by the same browser (device) as one of its two people,
     e.g. a phone opened the link again in a new tab after a drop, the server answers `rejoin` with a resume
     token for that person's seat, and the tab reconnects through the normal resume path.
   - The room is deleted when that chat ends (`LEAVE`), when the creator cancels (`ROOM_LEAVE`), or after 24h.
   - A private chat is not followed by an automatic random search.

## Identity: device first, IP second

India's mobile carriers put thousands of people behind one public IPv4 address (CGNAT). If identity
were the IP, one ban would lock out a whole neighbourhood, and two strangers on Jio could never be
matched. So:

| | Device (browser) | IP hash |
|---|---|---|
| What it is | random id in localStorage, HMAC-signed with `SESSION_SECRET` | HMAC of the IP (IPv6 grouped by /64) |
| Used for | matching (never match a browser with itself), pair blocks, report escalation, bans, tight rate limits | loose rate limits (100× the device limits), short bans for severe cases |
| Weakness | can be thrown away by clearing site data | shared by many innocent people |
| Ban length | anything up to permanent | capped at `IP_BAN_MAX_MINUTES` (60) |

Clearing site data does get a banned user a fresh device, which is why severe reports (`underage`,
`illegal`, blocked terms marked `!`) also put a short ban on the IP, and why Phase B adds accounts and
trust scores for anything that is paid for.

## Safety system

| Layer | Mechanism |
|---|---|
| Bots | Signed session pass, Turnstile (optional), max connections per device and per IP, search rate limits (refused searches get a `search_rejected` reply) |
| Spam | Links blocked for the first 30s of a chat, repeated-message block, message burst limit, 1000-char cap, invisible-character stripping |
| Abuse | Report button (7 reasons) → chat ends instantly, pair never re-matched, evidence transcript saved for moderators |
| Escalation | Reports from **different** devices within 24h: 1 = pair block only, 2 = 15 min, 3 = 1 h, 4 = 6 h, 5+ = 24 h + high priority (all device cooldowns). `underage`/`illegal` = at least 1 h + high priority, and the IP too for at most 1 h, but only for reports made by a person: automatic flags never ban an IP, since anyone could type a flagged phrase on purpose to get a shared mobile IP blocked |
| Illegal content | `BLOCKED_TERMS_FILE` regex list → message dropped, chat ended, high-priority auto-report |
| Minors | A note mentioning an age under 18 is refused. A **message** where the sender says they are under 18 ("i am 15", "main 15 saal ki hu", "16 f") is not delivered, the chat ends, and an `underage` auto-report is filed (1 h browser cooldown until a moderator decides; the ban screen says the site is 18+ only). The message check is stricter than the note check, so "i am 15 minutes away" passes |
| Safe mode | Explicit words (English + Hinglish) are not delivered to a safe-mode user; 3 tries end the chat. Applies to random and private chats, and switching it on mid-chat counts from the next message. If she sends a clearly sexual message herself (not swearing, not a refusal like "no nudes"), it turns off for that chat only and she is told, with "Keep it on"; turning it on in a chat sticks for that chat. A 🛡️ switch in the chat's top bar changes it for the open chat. The stranger is never told |
| Moderators | `/admin` panel: review reports with transcripts, ban the device (24h / 7d / permanent, optionally the IP for up to 1 h), lift bans, read appeals and lift the ban they refer to |
| Privacy | Raw IPs never stored (HMAC-SHA256 hash, IPv6 grouped by /64). Messages are never logged. Transcripts auto-delete 5 min after a chat unless reported. Reports (with evidence) are kept 30 days; a slim history per device (reason, date, outcome, no messages) 180 days, to spot repeat offenders. No access logs. |

## Redis key map (`ac:` prefix)

| Key | Type | TTL | Purpose |
|---|---|---|---|
| `sess:<seatId>` | hash | 6h, renewed while the socket is active | state, ipHash, device, tags, partner, chat id, `conn` (socket now holding the seat), `away` (when it dropped), intro (`note`, `gender`, `country`), preferences (`want`, `only`, `streak`), `safe`, `safekeep` (chat in which she turned safe mode on herself), `room` (private room it waits in) |
| `q:all`, `q:t:<tag>` | zset | – | waiting queues (score = enqueue time) |
| `chat:<id>`, `tx:<id>` | hash, list | 5 min after end | pair metadata (sockets, IP hashes, devices, last message time), rolling transcript (60 msgs) |
| `lastchat:<seatId>` | string | 5 min | lets a user report a chat that just ended |
| `blk:<devA>\|<devB>` | string | 24h | never re-match a reporter with the reported device |
| `ban:d:<device>`, `ban:i:<ipHash>` | string (JSON) | ban length (IP: max 1 h) | cooldowns and bans |
| `reported:<device>` | zset | 24h | distinct reporting devices (escalation) |
| `rep:<id>`, `reports:open` | string, zset | 30d | report records and moderation queue |
| `devhist:<device>` | hash | 180d | slim report history per device (reason, date, outcome) |
| `appeal:<id>`, `appeals:open` | string, zset | 30d | ban appeals, linked to the ban and its report |
| `rl:<bucket>:<device or ipHash>:<window>` | counter | window | rate limits, admin login lockout (`admin_fail`) |
| `stats:<date>`, `uv:<date>` | hash, HyperLogLog | 400d | daily KPIs, unique visitors (anonymous) |
| `room:<id>` | hash | 24h, deleted when its chat ends, is cancelled or gets too many wrong PINs | private chat: creator device, waiting seat, PIN hash, wrong PIN count |
| `nodes` | hash | – | per-replica connection counts → "N online" |

## Scaling path

| Stage | Concurrent users | Setup | Rough cost |
|---|---|---|---|
| Launch | 0 – 500 | 1 × B1s/B1ms VM, 1 replica | $0 (credits) – $15/mo |
| Traction | 500 – 5k | 1 × 4 GB VM, `APP_REPLICAS=2–4` | $5 (Hetzner) – $35 (Azure B2s) |
| Growth | 5k – 50k | 2–3 app VMs behind a load balancer + managed Redis (or Redis on its own VM), Cloudflare in front | $50 – $300 |
| Scale | 50k+ | Kubernetes (AKS/GKE/k3s) with Helm, HPA on connections, Redis Cluster with hash tags, multi-region | $500+ |

The app is already stateless and multi-replica safe (the test suite runs two instances against one Redis),
so each step is an infrastructure change, not a rewrite.

### Known limitations (deliberate for now)
- **Single Redis.** It is the single point of failure. AOF persistence + daily backups cover data; for
  high availability, move to a managed Redis with a replica when revenue allows.
- **Deploys cause a ~5 s blip.** `docker compose up -d` recreates replicas together; clients reconnect
  automatically and resume searching. Zero-downtime rolling deploys come with Kubernetes (Phase 3).
- **A seat's grace timer lives in the instance that saw the drop.** If that instance dies during the grace
  period, the waiting partner is released by the idle timeout instead. On a deploy, away seats are ended
  cleanly first.
- **If a whole VM dies mid-chat,** partners on *other* VMs find out only when they send a message
  or hit the idle timeout. This only matters once there are multiple VMs.

## Key decisions

1. **Redis only, no SQL database (yet).** All data is ephemeral or small. Add Postgres when we
   add accounts, payments or long-term analytics.
2. **No message storage.** This is a product promise and it reduces legal risk. The only exception is
   the short rolling buffer used as report evidence.
3. **WebSocket-only transport on the client.** No sticky sessions needed at the load balancer.
4. **Vanilla JS frontend, no build step.** Fast to load, easy for one person to maintain. Move to a
   framework when the UI grows (accounts, video, settings).
5. **Docker Compose before Kubernetes.** Kubernetes costs at least $70/mo and a lot of operations time. Compose on one VM
   is enough for the first ~5k concurrent users.
