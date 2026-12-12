# CLAUDE.md

Anonymous 1-on-1 text chat (18+, global, India first). Video comes later. Hosted on Azure for now, but must stay easy to move.

The owner is a DevOps engineer. Claude acts as architect and manager: decide, explain trade-offs briefly, and teach while building.

## Rules (always)
- **Don't break what works.**
  - Run `npm run typecheck`, `npm test` and `npm run test:e2e` (in `app/`) before every commit.
  - Add a test for every new behaviour, and for every bug that gets fixed.
  - Check UI changes in a real browser (Playwright screenshots). For any UI change, also run `app/scripts/ui-walk.cjs` (phone and desk), which taps through every screen, and look at every frame. Test bad networks too (connection dropped mid-search or mid-chat).
- **Merge to `main` only when the owner says "merge".** Work on a `claude/...` branch. No pull requests unless asked.
- Never put the owner's personal details (name, email) in code, commits, docs or requests to outside services.
- No illegal features. Child safety comes first: no under-18 users, no under-18 ages in notes or messages, and reports of minors are handled before anything else.
- Messages are never stored. Only reports keep a short transcript as evidence.
- After finishing anything, give the owner short step-by-step instructions to test it themselves (Windows/PowerShell, local).
- Keep `docs/BACKLOG.md` current: mark items ✅ when done, and add new ideas or deferred work there.

## Design
- Minimal and calm: white cards on a soft grey page, small UPPERCASE section labels, big tap targets, segmented controls, switches for on/off, and a coral accent.
- Keep IDs stable (tests use them). Check 360px, 390px and desktop, in light and dark mode.

## Where things are
- `app/`: Node 22 + TypeScript (ESM), Express 5, Socket.IO 4 + Redis. Frontend in `app/public` (plain JS). Tests in `app/test` (vitest; `test/e2e` uses real Chromium).
- `docs/ARCHITECTURE.md`: design, Redis key map, privacy. `docs/BACKLOG.md`: everything done, planned and deferred.
- `infra/terraform` (Azure), `deploy/` (Docker Compose, scripts), `.github/workflows/ci-cd.yml`. Deploying needs `vars.DEPLOY_ENABLED=true`.

## Current phase
Phase A (core chat, moderation, appeals, admin dashboard, stranger notes) is done.

**Phase B** (in progress): see "Phase B" in `docs/BACKLOG.md`.
