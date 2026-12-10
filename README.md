# Anonymous Chat

One-on-one anonymous text chat with strangers. 18+ only, interest matching, moderation built in,
nothing stored. Built to run in production on a single €5 VM and scale out from there.

![CI/CD](https://github.com/ShubhamBhardwaj2u/anonymous-chat/actions/workflows/ci-cd.yml/badge.svg)

## Features
- **Chat:** instant random matching, interest tags with random fallback, typing indicator, Esc to skip,
  sounds and unread badge, dark/light theme, mobile-first, auto-reconnect
- **Safety:** 18+ gate with signed session pass, optional Cloudflare Turnstile, reports with evidence,
  escalating cooldowns, never re-matching a reported pair, blocked-terms filter, anti-spam (links, floods, repeats),
  live bans, appeals
- **Moderation:** `/admin` panel with reports + transcripts, bans, feedback/appeals, daily KPIs
- **Privacy:** no accounts, IPs stored only as keyed hashes, no message logs, transcripts deleted 5 min after a chat ends
- **Ops:** horizontally scalable (Redis-backed state + Socket.IO Redis adapter), Prometheus metrics, Grafana dashboard,
  alert rules, health/readiness probes, graceful shutdown, JSON logs
- **Delivery:** Docker, Compose, Caddy auto-HTTPS, Terraform (Azure + Hetzner), GitHub Actions with
  vulnerability scan, approval gate and automatic rollback

## Repository layout
```
app/        Node.js + TypeScript service, static frontend (public/) and tests
deploy/     docker-compose.yml, Caddyfile, monitoring, deploy/backup/restore scripts, .env.example
infra/      Terraform (azure/, hetzner/) + shared cloud-init
docs/       ARCHITECTURE · RUNBOOK · ROADMAP · SAFETY_AND_LEGAL · TRAINING
.github/    CI/CD pipeline, Dependabot
```

## Local development
Requires Node 22+ and Redis (or Docker).
```bash
docker run -d --name redis -p 6379:6379 redis:7.4-alpine   # or: redis-server
cd app
npm install
ADMIN_TOKEN=dev-admin-token npm run dev
# open http://localhost:3000 in a normal AND a private window (two tabs of one window are the same
# "device" and are never matched with each other) · admin: http://localhost:3000/admin
npm test          # 47 API/socket tests against a real Redis (spawns one automatically)
npm run test:e2e  # real-browser tests (Chromium): chat, report, ban, appeal, stranger note, admin.
                  # Needs Playwright once: npm i -D playwright && npx playwright install chromium
```
Windows (PowerShell):
```powershell
$env:ADMIN_TOKEN="dev-admin-token"; npm.cmd run dev   # npm.cmd avoids the "running scripts is disabled" error
```
`make help` lists shortcuts.

## Production
See **[docs/RUNBOOK.md](docs/RUNBOOK.md)**. In short: `terraform apply` → DNS → `.env` on the server → merge to `main`.

## Configuration
All settings are environment variables, validated at startup. See `app/src/config.ts` (documented inline)
and `deploy/.env.example`.

## Test from a phone (GitHub Codespaces, no laptop needed)
1. On github.com, open the repo, tap **Code → Codespaces → ⋯ → New with options**, pick the branch, and tap **Create codespace**.
2. Wait 2–4 minutes for the first build. Redis and the app start by themselves.
3. Open the **Ports** tab and tap the globe icon next to port 3000. That's your app link (it only works when you're signed in to GitHub).
4. To chat with yourself, open the same link in a second tab. Same-device matching is switched on in Codespaces.
5. Admin: open `<link>/admin`. The token is printed in the terminal and saved in `.devcontainer/admin-token.txt`.
6. The Codespace sleeps after 30 minutes without use. Stop or delete it in github.com/codespaces to save free hours.

### Share the test link with other people
- In the Codespace terminal, run `bash .devcontainer/share.sh`. It makes port 3000 public and prints a link anyone can open, with no GitHub account needed. You can also do this by hand: in the **Ports** tab, right-click or long-press port 3000, choose **Port visibility**, then **Public**.
- Visitors may first see a GitHub "you are about to visit…" page. They just tap **Continue**.
- A small **TEST** badge shows in the header. In this mode, "Continue (test account)" gives anyone free Plus.
- The link only works while your Codespace is running.
- When you're done, run `bash .devcontainer/share.sh private`.
- This is for friends and small tests only, not a public launch: the Terms are still placeholders.
