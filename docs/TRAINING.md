# Training plan: from "vibe coder" to running this in production

You're a DevOps engineer, so the infrastructure half will feel familiar. This plan makes sure you
**understand every line you are responsible for**, because at 3 a.m. during an incident nobody else will.
Each week has a goal, what to read, and a hands-on exercise. Do the exercises on a branch and open a PR.

## Week 1: Run it, break it, read it
- **Read:** `docs/ARCHITECTURE.md`, then `app/src/socket/chat.ts` from top to bottom.
- **Do:** run it locally (README "Local development"). Open a normal and a private/incognito window (or two
  different browsers) and chat with yourself. Two tabs of the *same* window never match: they are the same device.
  On Windows PowerShell, use `npm.cmd` if `npm` is blocked by the execution policy, and set env vars with
  `$env:ADMIN_TOKEN="dev-admin-token"; npm.cmd run dev`.
- **Do:** run `npm test` and read `app/test/chat.test.ts`. Every test is a feature spec in plain code.
- **Exercise:** change the idle timeout to 2 minutes via env var only (no code change). Why does that work? (`src/config.ts`)
- **Check yourself:** why can't two app replicas ever match the same stranger? (Answer: `src/core/lua.ts`, Redis runs scripts atomically.)

## Week 2: Redis is the brain
- **Read:** `app/src/core/store.ts` and `lua.ts` alongside the key map in ARCHITECTURE.md.
- **Do:** while chatting locally, run `redis-cli --scan --pattern 'ac:*'` and `redis-cli HGETALL ac:sess:<id>`. Watch the keys appear and expire.
- **Exercise:** add a `chats_today` number to `/api/online` using `store.dailyStats(1)`. Write a test for it.
- **Learn:** Redis data types (hash, zset, HyperLogLog), TTLs, `MULTI`, Lua scripting, AOF vs RDB persistence.

## Week 3: Ship it
- **Read:** `.github/workflows/ci-cd.yml`, `deploy/docker-compose.yml`, `deploy/caddy/Caddyfile`, `infra/`.
- **Do:** RUNBOOK Part 1, the real launch.
- **Exercise:** break a deploy on purpose (make `/readyz` return 500 on a branch, deploy it) and watch the auto-rollback.
  Then revert. Now you trust the safety net.
- **Learn:** Let's Encrypt/ACME, how WebSockets pass through a reverse proxy, GHCR, GitHub environments.

## Week 4: Operate it
- **Do:** set up Grafana alerts to Telegram/email; set up UptimeRobot; do a full backup → restore drill.
- **Exercise:** write a k6 load test (`k6 run`) that opens 500 sockets, pairs them and sends messages.
  Find out where the B1s VM falls over (CPU? memory? Redis?). Write the number in the runbook.
- **Learn:** PromQL basics: `rate()`, `histogram_quantile()`, and why the dashboard queries look the way they do.

## Week 5: Trust & safety is the product
- **Read:** `docs/SAFETY_AND_LEGAL.md`, `app/src/core/filter.ts`, the escalation table in `chat.ts`.
- **Do:** moderate for 15 minutes a day. Notice the patterns: bots, spam domains, repeat offenders.
- **Exercise:** add a "warn" action in the admin panel that shows a warning to a user instead of banning them.

## Week 6+: Grow
Pick from the ROADMAP Phase 2 list based on what the KPIs tell you. For each feature:
1. Write down the problem and how you'll measure success.
2. Ask Claude to propose a design, and push back on it.
3. Build it behind a config flag, with tests.
4. Ship, then measure.

## Skills map
| Area | You need | Where to practise |
|---|---|---|
| TypeScript/Node | async/await, events, error handling | `app/src` |
| Real-time | Socket.IO rooms, adapters, acks | `chat.ts`, tests |
| Data | Redis | `store.ts`, `lua.ts` |
| Web security | CSP, rate limiting, XSS, secrets | `http/app.ts`, `pass.ts` |
| Infrastructure | Docker, Compose, Terraform, cloud-init | `deploy/`, `infra/` |
| Observability | Prometheus, Grafana, logs | `deploy/monitoring/` |
| Product | KPIs, user feedback, moderation | `/admin` |
| Business | Legal basics, cost control, growth | ROADMAP, SAFETY_AND_LEGAL |
