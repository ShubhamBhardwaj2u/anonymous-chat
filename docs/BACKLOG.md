# Improvement backlog

✅ = fixed in Phase A (branch `claude/phase-a-fixes`) · 🟡 = partly fixed · everything else is open.

Collected while building and testing v2. Fix in the next round.

## Moderation and safety
1. ✅ **Dismissed reports still count toward escalation.** Two reports that were both dismissed still trigger a 15-minute cooldown. Dismissing should remove the report from the reported user's count.
2. ✅ **No way to lift the 24-hour pair block** from the admin panel. Add a "Dismiss + unblock pair" action for false reports and tests.
3. ✅ **Ban appeals aren't linked to the ban.** Appeals arrive in Feedback with no visible user or ban, so a moderator can't tell which ban to lift. Show the IP hash on appeals, and add an Unban button next to them.
4. **No moderator audit log** of who banned or dismissed what, and when. Needed once there's more than one moderator.
5. ✅ Moderator notes are typed into a browser `prompt()` popup. Replace it with a proper form.
6. Changes to the blocked-terms file need an app restart. Reload it automatically.

## Chat experience
7. ✅ **Reporting after your own skip is impossible.** Skipping starts the next search right away, which clears the screen and the "Report" button for the previous chat.
8. ✅ **Readers get disconnected.** The 10-minute idle timer only resets when you type or send. Someone only reading a long conversation gets kicked. It should also reset when the partner sends.
- ✅ **Motion and polish (2026-12-11).** The search screen shows a coral pulse (rippling rings, breathing dot) with a hint that changes with the wait and rotating safety tips. The private-room waiting card has a small pulse. Phones buzz briefly on a match (Android). Private chats say "Typing…" instead of "Stranger is typing". Everything stays still for people who turn on reduced motion.
- ✅ **Fixes from a full screen-by-screen walk (2026-12-12).**
  - When the connection dropped while searching, the screen kept saying "Looking for someone…", and every Stop/New added another "Search stopped" notice. Now it says "Connecting…" with a grey pulse, a new search always starts on a clean screen, and it searches again by itself once back.
  - The online count shows "–" with a grey dot while offline, and never shows 0 while you are connected (you count yourself).
  - The second line on top ("Looking for someone…") is gone while searching and on the private-chat cards. "Chat ended" only shows after a real chat, not after a stopped search or a dead link.
  - The Esc hint is readable on the green New and red Sure? buttons. Toasts no longer block taps on buttons under them. The ban end time is short ("Dec 13, 4:16 PM").
  - `app/scripts/ui-walk.cjs` taps through every screen on a phone and a desktop and saves a screenshot per step.
- ✅ **Safe mode follows her choice, and fairer private-chat limits (2026-12-12).**
  - If she (safe mode on) sends a clearly sexual message herself, safe mode turns off for that chat only and she is told, with a "Keep it on" button. Swearing ("fuck off") or saying no ("no nudes", "nahi") does not count. Her home setting stays on for the next chat. The stranger is never told.
  - A 🛡️ Safe on/off switch in the chat's top bar (women only) changes it for the open chat.
  - Bug fixed: "chodo / chhod do / chhodna" (Hinglish for "leave it / leave me alone") were treated as explicit and hidden.
  - Private chats cancelled before anyone joined no longer count toward the 3-per-hour limit. The limit message says when the next one is possible ("in about 23 min"). Wrong-PIN limits have their own message.
  - Narrow phones: the header always fits (the online count shortens to 1.2K, and the ⭐ hides under 400px).
- ✅ **Enter sends on phones too (2026-12-12).** The keyboard's Enter/Send key sends the message on every device (it used to make a new line on phones). Also works with Android keyboards that send a "line break" instead of an Enter key. Shift+Enter still makes a new line on a computer.
- ✅ **Cleaner message bar (2026-12-12).** A white sheet with rounded top corners, a soft grey pill to type in, a round coral send button (dim until there is text), and Skip/Leave as a quiet coral text button (Sure? and New stay as filled pills).
- **Photos and voice notes: decided 2026-12-12: the beta is text only; photos in private chats come first after the beta.** These are the riskiest features for an anonymous 18+ site: child sexual abuse material, unwanted nudes, and voices that reveal age or identity. If built, the plan is:
  - only in private chats, or after both people tap "Allow photos" in a random chat
  - photos arrive blurred, tap to view. Metadata is stripped (location, phone model). Size is capped, and there are limits per chat.
  - every photo is checked for known abuse material (PhotoDNA-style hash matching) and for nudity before delivery
  - relayed and never stored, except that a report keeps the photo as evidence for moderators
  - voice notes: short (≤30s), view/listen once, same report rules
  - lawyer check first: India IT Rules 2021 duties, POCSO reporting, and how abuse material is reported (NCMEC, and India's cybercrime portal / NCRB).
- Ideas (safe mode): ask her before hiding the first message ("Show anyway?"), a per-chat "they asked for socials" warning, and a weekly review of the word list with real (anonymised) hidden counts. See #65.
- Ideas for more polish: a soft sound/visual on a new message while scrolled up ("↓ New message" chip), a gentle confetti-free "Connected" moment, skeleton loading on the admin pages.
9. A user whose network changes (e.g. Wi-Fi to mobile data) gets a new IP. With Turnstile on, they see the age gate again mid-session.

## Developer experience (found while testing on Windows)
10. ✅ README is missing the Windows steps: the PowerShell execution policy fix (or `npm.cmd`), `$env:` syntax, and a warning about running from OneDrive.
11. Add a one-command local setup: a dev Docker Compose file (Redis plus the app), so there's no separate `docker run redis`.
12. Add a "share for testing" script that starts the app with the right settings (`TRUST_PROXY_HOPS=1`, a generated strong admin token) together with the Cloudflare tunnel.
13. Add a dev/test command to reset local data (blocks, reports, bans) instead of `redis-cli FLUSHALL`.
14. ✅ Dev mode accepts weak admin tokens like `dev-admin-token`, even when the app is exposed through a tunnel. Require a strong token whenever the app isn't on localhost.

## Ops and CI
15. Terraform has never been validated (blocked here). The first CI run on `main` is its first real check.
16. Pin the Trivy scanner image version instead of `latest`, and confirm the GitHub Action versions and the Dependabot `docker-compose` setting.
17. Grafana falls back to the password `change-me` if none is set. Refuse to start without a real one.
18. Deploys cause about 5 seconds of downtime (no rolling deploy).
19. If a whole server dies mid-chat, partners on other servers aren't told. This only matters with multiple servers.
20. ✅ Flaky test found and fixed: two users queued in the same millisecond had a random order (test now cancels one first).
21. ✅ Browser end-to-end tests (`npm run test:e2e`, 5 journeys) run in CI with Playwright.

## Launch blockers (not code)
22. Brand name and domain. "Anonymous Chat" is a placeholder.
23. Fill in the Terms and Privacy placeholders, then have a lawyer review them.
24. Set up the NCMEC / India reporting channels, Turnstile keys, the blocked-terms list, and an uptime monitor.
64. **India legal duties (ask a lawyer before launch).** Moderation can't make planning crime impossible, but the law expects us to respond.
    - IT Rules 2021: publish a Grievance Officer with contact details; acknowledge complaints in 24h and resolve them in 15 days. 🟡 Terms (section 13) and Privacy now state the officer, the deadlines and the GAC appeal; the name and email come from the server `.env`.
    - ✅ Terms and Privacy rewritten to match what the code really does (data table with real retention times, DPDP Act 2023 notice, IT Act intermediary, liability, governing law). Still needs a lawyer's read before public launch.
    - A written process for law-enforcement requests: who answers, what we can share (reports with transcripts for 30 days, ban records, device and IP hashes), and how to preserve data on request.
    - CERT-In directions (2022): may require keeping some logs (e.g. connection logs) for 180 days and reporting cyber incidents within 6 hours. Decide with the lawyer what metadata to keep, because today we keep almost nothing. Never keep message content.
65. Review blocked-terms regularly, including terms for planning violence or selling illegal goods, not only CSAM and spam.
25. ✅ **CI security scan fails** on the `cross-spawn` bug inside the npm copy bundled with the Node.js base image (Windows-only, not exploitable here, but it blocks publishing). Fix: remove npm and corepack from the final image.

## Round 2: full code review (2026-12-07)

### Critical bugs
26. ✅ **Searches dropped on connect.** The server sets up its event handlers only after slow setup steps, so a search sent the instant a user connects is lost. Measured: 51 of 100 dropped locally. The user is stuck on "Looking for someone…" forever.
27. ✅ **The client gets no answer when a search is refused** (too many skips, an expired session, or a duplicate request), so the spinner runs forever. The server must always reply.
28. ✅ **The chat session expires after 6 hours connected** with no messages, after which every search is silently ignored (e.g. a tab left open all day).
29. ✅ **Stale JS/CSS after deploys.** JS and CSS are cached for 1 hour without versioned filenames, so after a deploy users run old JS against the new server and HTML.
30. ✅ **Admin brute-force limit not enforced.** The failed-login counter is recorded but never checked.
31. 🟡 **Shared mobile IPs.** Indian carriers put thousands of users behind one shared IPv4 address (CGNAT). A ban, a rate limit, the 6-connection limit or the "never match the same IP" rule then hits innocent strangers. Fix: a device ID combined with IP, and accounts for paying users. *(device ID done; accounts come with payments in Phase C)*

### Medium
32. ✅ After a skip, a leftover one-time listener can auto-start a search later at a random moment.
33. ✅ If the Turnstile script loads after the age-gate popup opens, the widget never appears and the user can't continue.
34. The idle checker queries Redis every 15 s for every idle connected socket, and idle home-page sockets are never disconnected (cost at scale).
35. The per-IP connection counter can drift (every connect refreshes its expiry) and lock users out for up to an hour.
36. ✅ `/metrics` is publicly reachable when running without Caddy (e.g. through the tunnel).
37. ✅ One secret is used for both IP hashing and pass signing. Use separate secrets.
38. ✅ Each deploy's file sync (`rsync --delete`) wipes emergency edits made to `config/` on the server, which contradicts the runbook.
39. ✅ `.env.example` turns monitoring on by default, which can run a 1 GB B1s server out of memory.
40. ✅ The online count on the home page isn't live for first-time visitors.
41. When Redis fills up (`noeviction`), the whole site goes down. Degrade gracefully and alert earlier.
42. No staging environment: every merge goes straight to production.
43. ✅ An orphan session is left behind if a user disconnects during connection setup (minor).
44. Matching only looks at the first 100 people in the queue. Blocked pairs at the front can starve matching (edge case).

### Product
45. Hindi/Hinglish UI (translations).
46. SEO: Open Graph image, sitemap, landing copy.
47. Funnel analytics: how many people drop off at the age gate, the search, the first message.
48. PWA service worker (installable app, offline page).

## Monetization and roles (planned, see chat)
49. Ask for gender and country at onboarding (optional, with "prefer not to say").
50. Device identity plus optional accounts (Google / phone OTP), required only for purchases.
51. Coins or passes, entitlements, Razorpay (UPI) and Stripe, refunds, GST invoices.
52. Gender-filtered matching with fairness controls, plus a trust score (did their gender match what they said).
53. Admin roles (super admin / moderator / support), 2FA login, audit log.
54. Super admin dashboards: live sessions by gender, supply vs demand, wait times, revenue.
56. ✅ Admin: appeals tab, appeals linked to their ban and report, bans link to their report, short colour-coded ids, "Active bans" vs "Bans issued" on the dashboard, unblock pair.
58. ✅ Admin case queue: compact rows, filters (high priority / appealed / repeat offenders), case screen with sections, earlier reports against the device, child-safety reminder, next case opens after each decision, bans grouped per case.
59. ✅ Dashboard: live count, needs-attention panel with clickable cases, today tiles with sparklines, 14-day chart per metric with hover, table view.
60. ✅ Accepting an appeal keeps the 24h pair block; report history (reason/date/outcome, no messages) kept 180 days per device (REPORT_HISTORY_DAYS).
61. Hourly stats so the dashboard can compare "today so far" with "yesterday at this time".
62. ✅ Appeals no longer share the 3/day feedback limit (own limit, one per ban); feedback/appeal errors shown inside the dialog; Send disabled while sending.
63. ✅ Stranger note: optional 40-char line (was 80, shortened) shown to the partner when the chat starts ("Looking for female 24, into music" is fine). Refused: ages under 18, usernames/phone numbers/other apps, links, blocked words. Kept in the report as evidence.
57. Ban screen could show the user a short reference code to quote in support emails (appeals no longer need it).
55. AI moderation of every message (automated, no human reading) to make the paid tier safe. When the AI confirms a "sexual" report from the transcript, ban immediately (decided: no instant ban on a single user report before then; re-check whether "sexual" reports should weigh double once there is data).

## Phase B (current): more women, fair matching, private rooms, friends
Order: P1 → P2 → P3 → P4 → P5 → P6 → P7.
- P1. ✅ Onboarding: optional gender and country, with "prefer not to say" (#49).
  - Shown to the stranger at match time ("Stranger: 👩 Woman · 🇮🇳 India") and kept in reports.
  - Searches are counted per gender per day, and the admin dashboard has a "Women %" tile.
  - The browser's country is suggested first, but nothing is pre-selected.
- P2. ✅ "I'd like to meet: Anyone / Women / Men" (free).
  - Strict for the first PREF_STRICT_SECONDS (10), then anyone. Both sides must accept each other.
  - Women can tick "only this choice" so it never relaxes.
  - Fairness: after FAIR_STREAK_CAP (3) chats in a row with people who sought out her gender, she is shielded from such seekers for one search window.
  - Known limit: self-declared gender can be faked to get "women only" matches; the P6 trust score addresses this.
- P2b. ✅ Safe mode: on by default for women (checkbox under "I am").
  - Explicit messages (built-in English/Hinglish list, catches disguises like s3xy and n.u.d.e.s) are not delivered. She sees "Safe mode hid an explicit message"; the sender is told it wasn't delivered.
  - After 3 such messages the chat ends for her and the pair is blocked for 24h.
  - Reports from women get high priority.
  - Later: let operators extend the word list from a file, and add AI moderation (#55).
- P2c. ✅ Plus + Google sign-in.
  - Only "Meet women" needs Plus, and it stays free for women. "Meet men" is free for everyone (men are not the scarce side).
  - The Plus dialog shows plans: 1 day ₹29, 1 week ₹79, 1 month ₹199. These are placeholder prices until payments (#51), and the plan choice isn't used yet. Free for everyone signed in during the beta (`PLUS_FREE_WITH_ACCOUNT`).
  - The account stores no name, email or photo: only an HMAC of the Google id, its creation date and plusUntil. It can be deleted from the dialog.
  - Google's script loads only when the Plus dialog opens. `AUTH_DEV_LOGIN=true` gives a dev sign-in for local tests (refused in production).
  - We do **not** ask Google for gender or birthday. It would need sensitive scopes, Google app verification and a scary consent screen, and those values are self-entered anyway, so they verify nothing.
  - Accounts live in Redis (AOF on). Move accounts to Postgres before real payments (#51).
- UI refresh ✅ (inspired by clean chat apps, our own design).
  - Warm coral theme: `--accent` for big buttons, `--accent-ink` for small text, both contrast-checked.
  - Start card: I am (icon tiles) → safe-mode switch → Meet (segmented) → collapsed "Interests, country & note" with a summary → Start.
  - ✅ Compact scale (14.5px base, 11px labels), plans as list rows, dialogs and intro card restyled, line icons in the intro card.
  - ✅ Admin console restyled with the app's coral theme and a "control room" look.
    - The look: live status light in the header, monospace figures, small uppercase labels, a dot-grid page and glowing card edges.
    - Phones: a scrollable tab bar, and the case view opens as a full-screen sheet.
    - Fixed: the tab menu showed before login; the stat tiles overflowed on phones.
  - ✅ iPhone fixes (found testing on a real phone):
    - Text boxes are 16px on touch screens, so Safari no longer zooms in.
    - The chat fits the area above the keyboard, and the header and newest message stay visible.
    - No "Esc" hints on phones.
    - Covered by an e2e test.
- P2d. ✅ **Survive short drops** (found testing on an iPhone). Built as planned (see ARCHITECTURE "Dropped connections").
  - Also restores the chat when the phone reloads the tab, and closing the page on a computer still ends the chat at once.
  - Metric: `chat_connection_drops_total{outcome="back"|"expired"}`.
  - ✅ Ticks on my messages: clock (sending) → ✓ sent → ✓✓ delivered, a real receipt from the stranger's browser and never "read". A red ! means the stranger dropped and never came back.
  - Problem: phones freeze background tabs and apps, so the connection drops. Today the chat ends at once, so switching to WhatsApp for 30s loses the stranger.
  - Plan: keep the chat for about 60s after a drop. The partner sees "Stranger's connection dropped, waiting…".
  - The same browser rejoins with a short-lived, signed resume token, and queued messages are delivered on return (still never stored after the chat).
  - Ends normally after the grace period. Add tests.
- P3. ✅ **Private rooms** (free; brings new users in by invitation). See ARCHITECTURE "Private chats".
  - "Chat privately with a friend" on the home page gives a one-time link (`/#room=<id>`, 128-bit random id) and a 6-digit PIN.
  - ✅ **PIN:** the friend needs the link and the PIN. 5 wrong PINs close the room for good (the creator is told). The PIN is stored only as a keyed hash. The creator is told to send the two in different ways.
  - Exactly 2 seats: the room is used up once the friend joins, and deleted when that chat ends. It is also deleted when the creator cancels, and expires after 24h unused.
  - ✅ **Against misuse (e.g. planning crime):**
    - Same 18+ gate, bans, message filters and Report button as random chat. A report ends the chat, which closes the room.
    - Reports from private chats are high priority and tagged "private chat" in the admin console.
    - A browser reported in the last 24h can't open private chats (random chat still works).
    - Limits per browser: 3 rooms an hour, 10 a day, 10 wrong PINs an hour (right PINs and reconnects never count).
    - Every private chat screen says the same rules apply and illegal activity is reported. The Terms and Guidelines say so too.
    - Not done, on purpose: reading or storing private messages. That would break "messages are never stored" and is not required by law. See #64 for the legal duties.
  - No random chat starts after a private one ("Leave" and "Home" instead of "Skip" and "New").
  - Opening the link in an open tab works too, and the waiting screen (with the PIN) survives a phone reloading the tab.
  - Metric: `chat_rooms_total{event="created"|"chat"|"bad_pin"|"locked"}`. Covered by unit and e2e tests.
  - ✅ Bugs found testing on a phone (2026-12-10):
    - Safe mode was ignored in private chats (it was only sent with a random search). It is now sent with the room, and also when switched mid-chat.
    - After a reload or a dropped connection, a private chat turned into a "stranger" chat (wrong header, and Skip would start a random chat).
    - After a dropped connection, opening the link again (a new tab) said "already has two people". Now the same browser gets its seat back (a resume token); anyone else is still refused.
    - "Creating your private chat…" could hang forever (0 online) after the phone was in the background: the connection was dead but looked open, so the request was lost. Now an unanswered search or room request reconnects and is sent again after 8s, and coming back to the page checks the connection (`alive`). Applies to random chat too.
    - Private-chat wording: no "stranger" or "won't be matched again" texts, and different messages for the PIN guesser and the person waiting.
- ✅ **Full review (2026-12-11), fixed:**
  - Wrong-PIN limit counted the creator's own reconnects (their waiting room broke after ~20). Only wrong PINs count now.
  - Automatic flags (blocked words, a stated age under 18) also banned the sender's IP: one troll could block a whole mobile carrier IP. Now browser only; IP bans only for reports by a person.
  - A ban left the banned person's private room open, so a friend could join a dead chat. A ban now closes it.
  - The waiting card flashed for a moment when a friend joined.
  - A server update during a private chat started a random chat. "Continued in another tab" in a private chat offered a random chat.
  - The ban screen always said "reported by other users"; an under-18 block now says the site is 18+ only. A blocked-word message said "You left the chat".
  - A tab left for 12+ hours lost its chat or waiting room on reload (expired pass); it is renewed quietly now.
  - Docs and code comments brought up to date (session and room fields).
  - Admin showed automatic reports as "Reporter: 'Automatic: …'"; they now read "Detected: …".
- ✅ **Child safety in messages:** a message where the sender says they are under 18 is not delivered, ends the chat and files a high-priority `underage` report (CLAUDE.md rule; before, only notes were checked).
- P4. **Friends** (paid to send a request; free to accept).
  - After a chat, either person can send "Add as friend". It needs both to accept, never one-sided.
  - Friends get a permanent private room, plus "online now" and a notification when the friend is waiting.
  - Unfriend or block at any time, which deletes the link.
  - Needs a durable identity: optional account (#50). Device-only friends are lost if browser data is cleared.
- P5. Topic rooms (study, music, cricket…) so the site isn't only about dating.
- P6. Trust score: did the stated gender match what partners reported? Skipping is never punished.
- P7. Admin roles + 2FA + audit log (#53, #4); super-admin dashboards (#54).
- After Phase B: payments (#51). Deferred: everything not ✅ above, especially the launch blockers (#22–24, #31) and the first Azure deploy.
