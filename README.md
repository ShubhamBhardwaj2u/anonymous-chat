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
