# Safety & legal checklist

> **Not legal advice.** This is an engineer's checklist so you know which questions to ask a lawyer.
> Laws differ by country and change often. Budget for one consultation before launch.

## Why this matters for this product
Anonymous stranger chat is a high-risk category. Omegle shut down in November 2023 after 14 years,
with its founder citing the cost of fighting misuse, after lawsuits over children being harmed on the
platform. Regulators now expect **safety by design**. The good news: most of what they expect is already
built here (age gate, reporting, moderation, data minimisation). The rest is process.

## Built in already
| Requirement | Where |
|---|---|
| 18+ only, with an affirmative age confirmation | Age gate modal + signed pass (`/api/session`) |
| Easy, always-visible reporting | Report button in chat and after a chat ends |
| Human moderation of reports, with evidence | `/admin` → Reports (transcript attached) |
| Fast removal of bad actors | Escalating cooldowns, live kick, permanent bans |
| Ban appeals | Appeal form on the ban screen → `/admin` → Feedback |
| Data minimisation | No accounts, hashed IPs, no message logs, transcripts auto-delete |
| Retention limits | Reports 30 days (`REPORT_RETENTION_DAYS`), transcripts 5 min, stats anonymous |
| Terms, Privacy, Community Guidelines | `app/public/*.html`. Terms and Privacy are written to match the code (12 Dec 2026). Operator, contact, grievance officer and court city come from the server `.env` (`OPERATOR_NAME`, `CONTACT_EMAIL`, `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_EMAIL`, `LEGAL_CITY`); an empty one shows "not published yet" and the server logs a warning in production |

## Before launch: decide and do
- [ ] **Legal entity.** Run it as yourself (sole proprietor) or set up a company (LLP/Pvt Ltd in India, LLC in the US)? A company limits personal liability.
- [ ] **Lawyer review** of the Terms and Privacy Policy (the text is complete; fill the `.env` values first)
- [ ] **Contact and grievance officer** published on the site (🟡 the pages and config are ready; fill `GRIEVANCE_OFFICER_NAME` and `GRIEVANCE_EMAIL` in the server `.env`) (India's IT Rules 2021 require a grievance officer and a response within set deadlines)
- [ ] **CSAM reporting route**: register with NCMEC as an ESP (if you have US users; 18 U.S.C. §2258A requires reporting apparent CSAM you become aware of); write down the Indian route (cybercrime.gov.in / NCRP) and the INHOPE hotlines for other countries
- [ ] **Evidence preservation**: how long you must keep reported material once you report it (ask your lawyer; US law requires preserving it for a set period after reporting)
- [ ] **Blocked-terms list** from vetted child-safety sources
- [ ] **Turnstile** on, to cut bot abuse

## By region (main things to know)
| Region | Law | What it means for you |
|---|---|---|
| 🇮🇳 India | IT Act + IT Rules 2021; DPDP Act 2023 | Grievance officer and redressal timelines; take down unlawful content when notified; DPDP privacy notice; children's data needs parental consent, so we stay **18+ only** |
| 🇪🇺 EU | GDPR; Digital Services Act | Lawful basis (legitimate interest), privacy notice, data subject rights; DSA: notice-and-action, statement of reasons for bans, contact point. Small platforms have lighter duties |
| 🇬🇧 UK | Online Safety Act 2023 | User-to-user services must do illegal-content and children's-access **risk assessments**; Ofcom expects "highly effective age assurance" where children may be likely to access the service. This is the strictest regime for this product. Consider **geo-blocking the UK** until you can meet it |
| 🇺🇸 US | §230 (liability shield), §2258A (CSAM reporting), COPPA (under-13s), state age-verification laws | Report CSAM; never knowingly allow under-13s; check state laws if you add adult content (don't) |
| 🌍 Others | Some countries block anonymous chat entirely | Geo-block where required |

## Age assurance roadmap
1. **Now:** self-declaration (18+ checkbox) + "appears underage" report reason with high priority.
2. **Growth:** AI classifiers on text for age signals and grooming patterns.
3. **If required (UK/EU expansion, video):** a third-party age-assurance provider (facial age estimation or ID),
   integrated into the `/api/session` step, which is already the single gate every user passes.

## Things to avoid
- ❌ Do not store chat logs "for analytics". That is a liability, and it breaks the core promise.
- ❌ Do not market to teenagers or in teen communities.
- ❌ Do not allow file/image sharing without automated scanning (e.g. PhotoDNA / hash matching).
- ❌ Do not ignore reports. An unmoderated queue is the fastest route to legal trouble.
