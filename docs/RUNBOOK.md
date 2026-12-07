# Runbook: launching and running the service

This is the operating manual. Part 1 is done once. Parts 2–4 are how you run the business
day to day. Keep it updated: every incident should end with a line added here.

---

## Part 1: First launch (about 2 hours)

### 1.1 Things you need
- [ ] A domain (~$10/yr: Cloudflare Registrar, Namecheap, Porkbun). Pick a brandable name and check that it isn't someone else's trademark.
- [ ] A free Cloudflare account (DNS, DDoS protection, Turnstile bot protection)
- [ ] Azure subscription (Azure for Students to start, see the warning below)
- [ ] Local tools: `az` CLI, `terraform` ≥ 1.6, `ssh-keygen`

> ⚠️ **About Azure for Students.** It is great for building and testing. Before launch, read its
> offer terms: student credits are meant for learning, and creating extra accounts to keep getting
> credits can get the subscription suspended, which would take your site offline. This
> setup is built so moving to Hetzner (about €5/mo) or a paid Azure plan takes about 30 minutes (Part 4.3).
> Plan to move before you depend on the site for revenue.

### 1.2 Create two SSH keys
```bash
ssh-keygen -t ed25519 -f ~/.ssh/anonchat_admin  -C "anonchat admin"    # for you
ssh-keygen -t ed25519 -f ~/.ssh/anonchat_deploy -C "github-actions"    # for CI only
```

### 1.3 Create the server
```bash
az login
cd infra/terraform/azure
cp terraform.tfvars.example terraform.tfvars   # fill in subscription_id + both PUBLIC keys
terraform init
terraform plan        # read it! know what you're creating
terraform apply
terraform output      # -> public_ip
```
Wait about 3 minutes for cloud-init to finish, then check:
```bash
ssh -i ~/.ssh/anonchat_admin azureuser@<public_ip> 'cloud-init status --wait && docker --version'
```

### 1.4 DNS
In Cloudflare DNS, add an `A` record from `chat` (or `@`) to `<public_ip>`.
**Start with the proxy OFF (grey cloud)** so Caddy can get its certificate. Once the site works
you can turn the orange cloud on. If you do, set `TRUST_PROXY_HOPS=2` and add Cloudflare's IP ranges to
`trusted_proxies` in the Caddyfile, or bans and rate limits will treat all users as one IP.

### 1.5 Configure the server (one time)
```bash
ssh -i ~/.ssh/anonchat_admin azureuser@<ip>
sudo -iu deploy
cd /opt/anonchat
# The first CI deploy copies the files here. To set up .env first, copy deploy/.env.example by hand:
nano .env            # paste .env.example, fill in values
chmod 600 .env
# Generate each secret with:
openssl rand -hex 32
```
**Store `.env` in a password manager** (Bitwarden, 1Password). If you lose `IP_HASH_SECRET`, every IP ban is lost;
if you lose `SESSION_SECRET`, every browser gets a new device id (so device bans are lost). If either leaks, rotate it.
`ADMIN_TOKEN` must be at least 32 characters; a shorter one only works from the server itself.

### 1.6 GitHub settings
Repository → Settings:
- **Secrets → Actions**: `DEPLOY_SSH_KEY` = contents of `~/.ssh/anonchat_deploy` (the *private* key)
- **Variables → Actions**: `DEPLOY_ENABLED=true`, `DEPLOY_HOST=<public_ip>`, `DOMAIN=chat.yourdomain.com`
- **Environments → production**: add yourself as a *required reviewer* (manual approval before each deploy)
- **Branches**: protect `main` and require the "Typecheck & test" check to pass
- After the first image is pushed: Packages → anonymous-chat → visibility (public is fine for an open-source repo)

### 1.7 First deploy
Merge to `main`. The pipeline runs tests → validates Terraform → builds → scans → pushes → waits for your
approval → deploys → health-checks → smoke-tests from the internet. Open `https://<domain>`. 🎉

### 1.8 Before telling anyone about it
- [ ] Fill every `[PLACEHOLDER]` in `app/public/terms.html` and `privacy.html`, then have a lawyer review them (see SAFETY_AND_LEGAL.md)
- [ ] Turnstile keys set (Cloudflare dashboard → Turnstile → add site)
- [ ] `BLOCKED_TERMS_FILE` set up (see Part 3.4)
- [ ] Log in at `/admin` with `ADMIN_TOKEN`
- [ ] Free uptime monitor (UptimeRobot / Better Stack) on `https://<domain>/healthz` that alerts your phone
- [ ] Off-site backups: `rclone config` as the deploy user, then `RCLONE_REMOTE=...` in `.env`
- [ ] Do a test restore (Part 2.4). An untested backup is not a backup.

---

## Part 2: Daily and weekly routines

| When | Task | Time |
|---|---|---|
| Daily | `/admin` → **Reports**: clear high-priority reports first | 10–20 min |
| Daily | Glance at the Grafana dashboard and uptime monitor | 2 min |
| Weekly | Read **Feedback** (ideas, bugs, appeals) and answer the appeals | 15 min |
| Weekly | Merge Dependabot PRs once CI is green | 10 min |
| Monthly | `ssh` in: `df -h`, `free -m`, `docker system df`; check that backups exist off-site | 10 min |
| Monthly | Review costs (Azure Cost Management) and the KPIs (Part 5) | 30 min |
| Quarterly | Rotate `ADMIN_TOKEN` and the deploy SSH key; do a test restore | 30 min |

### 2.1 Opening Grafana
```bash
ssh -i ~/.ssh/anonchat_admin -L 3001:localhost:3001 azureuser@<ip>
# then open http://localhost:3001  (admin / GRAFANA_ADMIN_PASSWORD)
```
Grafana is never exposed to the internet. For alerts: Grafana → Alerting → Contact points → add
Telegram/Email/Discord, then make alert rules from the dashboard panels. `deploy/monitoring/alerts.yml`
already holds the rules worth alerting on.

### 2.2 Deploying
Merge to `main` and approve the deployment in GitHub. That's it.
Manual deploy (if GitHub is down): `ssh deploy@<ip> 'cd /opt/anonchat && ./scripts/deploy.sh ghcr.io/<owner>/anonymous-chat:<sha>'`

### 2.3 Rolling back
Automatic if the health check fails. Manual: `ssh deploy@<ip> 'cd /opt/anonchat && ./scripts/rollback.sh'`
Or re-run an older successful workflow in GitHub Actions.

### 2.4 Backups
Daily at 03:17 UTC (cron, set up by cloud-init) to `/opt/anonchat/backups`, kept 14 days, plus off-site if
`RCLONE_REMOTE` is set. They hold bans, reports and stats. Chats are never backed up because they are never stored.
```bash
./scripts/backup.sh                                   # on demand
./scripts/restore.sh backups/redis-<stamp>.rdb.gz     # restore (asks for confirmation)
```

### 2.5 Useful commands (as `deploy` in `/opt/anonchat`)
```bash
docker compose ps                                  # what is running / healthy
docker compose logs -f --tail 100 app              # live app logs (JSON)
docker compose logs app | grep '"level":50'        # errors only
docker compose exec redis redis-cli INFO memory    # Redis memory
docker compose exec redis redis-cli DBSIZE
docker stats --no-stream                           # CPU/RAM per container
```

---

## Part 3: Incident playbooks

**First rule:** stabilise first, investigate second. Write down what happened afterwards.

### 3.1 Site is down
1. `curl -I https://<domain>/healthz` from your laptop. Is it DNS, TLS or the app?
2. `ssh` in → `docker compose ps`. Anything not `healthy`?
3. `docker compose logs --tail 200 app caddy redis`
4. Quick fixes: `docker compose up -d` (restarts anything stopped); `./scripts/rollback.sh` if it started after a deploy.
5. VM unreachable? Restart it in the Azure portal. Disk full? `docker system prune -af` and check `backups/`.

### 3.2 Certificate errors
Caddy renews certificates automatically. If it fails: `docker compose logs caddy | grep -i acme`. Usual causes are DNS
not pointing at the VM, port 80 blocked, or the Cloudflare proxy turned on before the first certificate was issued.

### 3.3 Spam or bot wave (many reports, the same messages over and over)
1. Turn on Turnstile if it is off (set both keys in `.env`, then `docker compose up -d app`).
2. Tighten limits in `.env`: `SEARCHES_PER_MINUTE_PER_DEVICE=10`, `MAX_CONNECTIONS_PER_DEVICE=2`, `LINK_BLOCK_SECONDS=120`.
   Be careful with the `_PER_IP` limits: one mobile IP can be thousands of real users. Lower them only if the
   attack clearly comes from a few IPs (`docker compose logs app | grep rate`).
3. Add the spam phrases to the blocked-terms file.
4. Cloudflare → Security → turn on "I'm Under Attack" mode for the worst of it.

### 3.4 Blocked terms file
`deploy/config/blocked-terms.txt` (one case-insensitive regex per line) is already mounted into the app.
Edit it in git so changes are reviewed and deployed by CI, or on the server for an emergency, then
`docker compose up -d --force-recreate app`. **An emergency edit on the server is overwritten by the next deploy**
(it copies the repo's `deploy/` folder over the server's), so commit the same change to git straight away.
The same is true of every file in `/opt/anonchat` except `.env` and `backups/`. Put in it: known CSAM-related terms (get vetted
lists from trust & safety resources such as the Tech Coalition or Thorn, and don't invent your own),
spam domains, and scam phrases. A match ends the chat and files a high-priority report.

### 3.5 🚨 Child safety report (`underage` or `illegal` with sexual content involving a minor)
This is the most important procedure in the company.
1. **Ban permanently** from the admin panel straight away.
2. **Preserve evidence.** Do *not* dismiss the report. Its record must be kept beyond 30 days:
   `redis-cli PERSIST ac:rep:<id>`. Do not download, copy or forward any images or media (text only is possible here).
3. **Report it.** If you have US users, US law (18 U.S.C. §2258A) requires providers to report apparent CSAM to the
   NCMEC CyberTipline (report.cybertip.org, and register as an Electronic Service Provider beforehand).
   In India, report at cybercrime.gov.in. In the EU/UK, contact the national hotline listed at inhope.org.
   Get a lawyer to confirm which duties apply to you **before launch**.
4. Write it in your private incident log: date, report id, action, reference number.

### 3.6 Police or legal request
Do not ignore it, and do not hand over data on an informal email. Check that it is real by contacting the agency
through its official channels. Tell them what exists: IP *hashes*, open reports for up to 30 days, nothing else. Talk to a lawyer.

### 3.7 Redis out of memory
Symptoms: errors containing `OOM command not allowed`. Fix: raise `REDIS_MAXMEMORY` (keep it below about 50% of VM RAM),
`docker compose up -d redis`. Long term: a bigger VM.

### 3.8 Leaked secret
- `ADMIN_TOKEN`: generate a new one, update `.env`, `docker compose up -d app`.
- `DEPLOY_SSH_KEY`: remove it from `/home/deploy/.ssh/authorized_keys`, create a new key, update the GitHub secret.
- `IP_HASH_SECRET`: rotating it **drops all IP bans**. Do it only if it has really leaked.
- `SESSION_SECRET`: rotating it logs every browser out of its device id and **drops all device bans**.
- Locked out of `/admin` (`locked_out`)? 20 wrong tokens from one IP lock it for an hour. Wait, or
  `docker compose exec redis redis-cli --scan --pattern 'ac:rl:admin_fail:*' | xargs docker compose exec -T redis redis-cli DEL`.

---

## Part 4: Changes

### 4.1 Scaling up on one VM
`APP_REPLICAS=2` in `.env` → `docker compose up -d`. Need more RAM or CPU? Change `vm_size` in tfvars →
`terraform apply` (Azure resizes in place, with a few minutes of downtime).

### 4.2 Terraform state
State is local (`terraform.tfstate`). **Back it up** (password manager or private storage). When
someone else joins, move it to an `azurerm` backend (Storage Account + container) with `terraform init -migrate-state`.

### 4.3 Moving to another cloud (e.g. student credits end)
1. `cd infra/terraform/hetzner && terraform apply` (same cloud-init, so the same server setup)
2. Put the same `.env` on the new server in `/opt/anonchat/`
3. Update the GitHub variable `DEPLOY_HOST`, then re-run the last deploy
4. Copy the latest backup across and restore it: `./scripts/restore.sh ...`
5. Lower the DNS TTL to 60 s a day before, then switch the A record. Watch traffic move over in Grafana.
6. A week later: `terraform destroy` on the old cloud.

---

## Part 5: KPIs to look at weekly (`/admin` → Overview)

| Metric | Healthy sign |
|---|---|
| Visitors/day (unique) | Growing week over week |
| Chats ÷ searches | > 0.7. Lower means not enough people online: market in fewer time zones |
| Median match wait | < 10 s |
| Chat duration (p50) | > 60 s. Very short chats mean bad matches or bots |
| Reports ÷ chats | < 2%. Higher means moderation needs work |
| Messages/chat | Rising means people are enjoying the conversations |
