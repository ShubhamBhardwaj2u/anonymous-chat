# Roadmap

Owner: you (founder and operator). Architect and planner: Claude. Review this at the start of every week.

## ✅ Phase 0: Foundation (done in this rebuild)
- [x] Rewrote the backend in TypeScript; all state in Redis; multi-replica safe (tested)
- [x] Atomic matchmaking with interest tags, random fallback and no instant re-matching
- [x] Safety: age gate + signed pass, Turnstile support, reports with evidence, escalating cooldowns,
      pair blocking, blocked-terms filter, link/flood/duplicate spam rules, live ban kicking
- [x] Moderator admin panel (reports, bans, appeals, KPIs)
- [x] New responsive UI (dark/light, mobile, typing, sounds, reconnect, Esc-to-skip)
- [x] Privacy by design: hashed IPs, no message logs, no access logs, auto-expiring transcripts
- [x] Docker image, Compose stack, Caddy auto-HTTPS, Prometheus/Grafana dashboard + alert rules
- [x] Terraform (Azure + Hetzner) with shared cloud-init; CI/CD with scan, approval gate, auto-rollback
- [x] Backups + tested restore, runbook, legal templates

## 🚀 Phase 1: Public launch (target: 2–4 weeks)
**Goal:** live on a real domain, safe enough for strangers, first 100 daily users.
- [ ] Choose the brand name + domain; replace "Anonymous Chat" in `app/public/*`
- [ ] Follow RUNBOOK Part 1 to go live
- [ ] Lawyer reviews the Terms/Privacy pages; fill in the placeholders; decide where you operate the business from
- [ ] Register with the NCMEC CyberTipline as an Electronic Service Provider (US users) and note the Indian reporting channel
- [ ] Turnstile on; blocked-terms list filled from vetted sources
- [ ] Uptime monitor plus Grafana alerts to your phone
- [ ] Soft launch: friends and a few communities (Reddit r/MakeNewFriendsHere style subs, Discord servers). Watch the reports
- [ ] SEO basics: landing copy, `sitemap.xml`, Open Graph image, Search Console
- [ ] Privacy-friendly analytics (Plausible/Umami self-hosted, which works with this stack)

## 📈 Phase 2: Growth features (months 2–4)
Pick based on feedback and KPIs, not guesses:
- [ ] **AI moderation**: run messages through a moderation model asynchronously. Auto-flag sexual content,
      hate and grooming patterns; warn or end the chat; feed the moderator queue. This is the biggest safety upgrade.
- [ ] **Video chat** (WebRTC): signalling over the existing Socket.IO, a coturn TURN server, plus mandatory automated
      nudity detection on video frames. Only after AI moderation for text is working.
- [ ] Language and country filters (matching on more than interests)
- [ ] "Spy mode" / question mode (two strangers discuss a question) for retention
- [ ] Installable PWA + push notifications ("someone with your interests is online")
- [ ] Moderator roles (several moderators, audit log), moving reports to Postgres
- [ ] Load testing (k6 / Artillery) to find the limits of one VM before a viral spike does it for you

## 🏗️ Phase 3: Scale (once there are about 2k+ concurrent users)
- [ ] Cloudflare proxy in front and the origin firewalled to Cloudflare IPs only
- [ ] Managed Redis with a replica (high availability)
- [ ] Kubernetes (AKS or k3s) with Helm charts, HPA, rolling zero-downtime deploys, GitOps (Argo CD)
- [ ] Multi-region (match users regionally for latency)
- [ ] Status page, on-call rotation (even if the "rotation" is you plus one friend)

## 💰 Business track
| Stage | Monetisation idea | Notes |
|---|---|---|
| < 1k DAU | None. Focus on the experience and safety | Ads ruin small communities |
| 1k–10k DAU | Non-intrusive ads on the landing page only (never in chat) | Check each ad network's policy on anonymous chat sites first |
| 10k+ DAU | **Premium** (~$3–5/mo): gender/country filters, no ads, re-connect with the last stranger, badges | Needs accounts and payments → Postgres + Stripe/Razorpay |
| Later | Sponsored "topic rooms", API/white-label for communities | |

Costs to plan for: domain ~$10/yr · server $0–35/mo · lawyer once (budget ~$300–1000) · later: moderation
tooling, TURN bandwidth for video (the largest variable cost).

## How we work
- Every change goes through a PR → CI green → merge → approve the deploy.
- One small, finished thing per week beats a big half-finished thing.
- Every incident gets a line in the runbook.
- Watch the KPIs weekly (RUNBOOK Part 5) and let them decide the next feature.
