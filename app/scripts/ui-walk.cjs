// Full UI walk: taps through every screen and button like a person would, saves one screenshot per
// step, and lists problems it can detect itself (console errors, sideways overflow, repeated notices).
// Look at every screenshot afterwards: that is the point.
//
//   usage (app running locally with AUTH_DEV_LOGIN=true):
//   BASE=http://127.0.0.1:3000 ADMIN_TOKEN=... node scripts/ui-walk.cjs phone|desk
//   screenshots go to ./ui-walk/<profile>/ (git-ignored)
const { chromium, devices } = require('playwright');
const fs = require('fs');
const S = (process.env.OUT || 'ui-walk') + '/';
const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const prof = process.argv[2] || 'phone';
const opts = {
  phone: { ...devices['iPhone 13'], colorScheme: 'dark', deviceScaleFactor: 1 },
  small: { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, colorScheme: 'light' },
  desk: { viewport: { width: 1280, height: 800 }, colorScheme: 'light' },
}[prof];
fs.mkdirSync(S + prof, { recursive: true });
const issues = [];
let n = 0;

(async () => {
  const b = await chromium.launch();
  const people = [];
  async function person(name) {
    const ctx = await b.newContext(opts);
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    const p = await ctx.newPage();
    p.name = name;
    p.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'tester' : undefined));
    p.on('pageerror', (e) => issues.push(`${name} pageerror: ${e.message}`));
    p.on('console', (m) => { if (m.type() === 'error' && !/status of (403|409|429)/.test(m.text())) issues.push(`${name} console: ${m.text()}`); });
    await p.goto(BASE);
    people.push(p);
    return p;
  }
  const tap = (p, sel) => (prof === 'desk' ? p.click(sel) : p.tap(sel));
  async function shot(p, label) {
    await p.waitForTimeout(350);
    const file = `${S}${prof}/${String(++n).padStart(2, '0')}-${p.name}-${label}.png`;
    await p.screenshot({ path: file });
    const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (over > 0) issues.push(`${label}: page ${over}px wider than screen`);
    // Visible notices stacking up = the bug we just fixed; flag any repeat.
    const dup = await p.evaluate(() => {
      const t = [...document.querySelectorAll('#messages .sys')].map((e) => e.firstChild?.textContent || '');
      return t.filter((x, i) => x && t.indexOf(x) !== i);
    });
    if (dup.length) issues.push(`${label}: repeated notice ${JSON.stringify(dup)}`);
  }
  async function age(p) {
    if (await p.locator('#ageModal[open]').count()) { await p.check('#ageCheck'); await tap(p, '#ageContinue'); }
  }
  const text = (p, sel) => p.locator(sel).innerText();
  const expectText = async (p, sel, re, label) => {
    try { await p.waitForFunction(([s, r]) => new RegExp(r).test(document.querySelector(s)?.innerText || ''), [sel, re.source], { timeout: 6000 }); }
    catch { issues.push(`${label}: ${sel} did not show ${re} (has: ${JSON.stringify(await text(p, sel).catch(() => '?'))})`); }
  };

  // ---------------------------------------------------------------- home
  const A = await person('A');
  await shot(A, 'home');
  await tap(A, '#genderSeg label:nth-child(1)');
  await shot(A, 'home-woman-picked');
  await tap(A, '#wantSeg label:nth-child(2)');
  await shot(A, 'want-women-plus');
  if (await A.locator('#plusModal[open]').count()) { await tap(A, '#plusModal .modal-x'); }
  await tap(A, '#wantSeg label:nth-child(1)');
  await tap(A, '#moreSummary');
  await A.fill('#interestInput', 'music'); await A.press('#interestInput', 'Enter');
  await A.selectOption('#countrySelect', { index: 5 });
  await A.fill('#noteInput', 'Just here to talk');
  await shot(A, 'home-more-filled');
  await A.fill('#noteInput', 'call me 9876543210');
  await tap(A, '#startBtn');
  await age(A);
  await shot(A, 'note-forbidden');
  await A.fill('#noteInput', 'Just here to talk');
  await tap(A, '#themeBtn'); await shot(A, 'theme-toggled'); await tap(A, '#themeBtn');

  // ---------------------------------------------------------------- age gate + search
  const B = await person('B');
  await tap(B, '#startBtn');
  await shot(B, 'age-gate');
  await B.check('#ageCheck'); await tap(B, '#ageContinue');
  await B.waitForSelector('.finding');
  await shot(B, 'searching');
  await tap(B, '#skipBtn');
  await shot(B, 'search-stopped');
  for (let i = 0; i < 3; i++) { await tap(B, '#skipBtn'); await B.waitForTimeout(250); await tap(B, '#skipBtn'); await B.waitForTimeout(250); }
  await shot(B, 'stop-new-x3');
  if ((await B.locator('.sys').count()) > 1) issues.push('stop/new x3 left more than one notice');
  // the "New chat" button inside the notice works as well
  await tap(B, '#messages .sys .btn-primary');
  await B.waitForSelector('.finding');

  // ---------------------------------------------------------------- random chat
  await tap(A, '#startBtn');
  await A.waitForSelector('#input:not([disabled])');
  await B.waitForSelector('#input:not([disabled])');
  await shot(A, 'matched');
  await shot(B, 'matched');
  await A.fill('#input', 'hel');
  await B.waitForSelector('#typing:not(.hidden)');
  await shot(B, 'stranger-typing');
  await A.fill('#input', 'hello there 👋');
  await A.press('#input', 'Enter'); // the keyboard's Enter sends, phones included
  await expectText(B, '#messages', /hello there/, 'B gets message');
  await B.fill('#input', 'hi! how are you doing today? this is a slightly longer message to see wrapping on a small screen');
  await tap(B, '#sendBtn');
  await expectText(A, '#messages', /longer message/, 'A gets message');
  await shot(A, 'conversation');
  // safe mode: A (a woman, safe on) writes explicitly herself -> off for this chat, with "Keep it on"
  await A.fill('#input', 'i am horny'); await tap(A, '#sendBtn');
  await A.waitForSelector('.sys:has-text("Safe mode is off")');
  await shot(A, 'safe-off-own-message');
  await tap(A, '.sys button:has-text("Keep it on")');
  await shot(A, 'safe-kept-on');
  await B.fill('#input', 'send nudes'); await tap(B, '#sendBtn');
  await expectText(A, '#messages', /Safe mode hid/, 'safe hides again');
  await shot(A, 'safe-hid');
  await shot(B, 'not-delivered');
  await B.fill('#input', 'fuck');
  await shot(B, 'before-send-rude');
  await tap(A, '#skipBtn');
  await shot(A, 'skip-sure');
  await tap(A, '#skipBtn');
  await A.waitForSelector('.finding');
  await shot(A, 'skipped-next-search');
  await expectText(B, '#messages', /disconnected/, 'B told stranger left');
  await shot(B, 'partner-left');
  await tap(A, '#skipBtn'); // stop

  // ---------------------------------------------------------------- report
  const C = await person('C');
  await tap(C, '#startBtn'); await age(C);
  await tap(B, '#skipBtn'); // B: New
  await C.waitForSelector('#input:not([disabled])');
  await B.waitForSelector('#input:not([disabled])');
  await C.fill('#input', 'send pics'); await tap(C, '#sendBtn');
  await expectText(B, '#messages', /send pics/, 'B gets C msg');
  await tap(B, '#reportBtn');
  await shot(B, 'report-dialog');
  await B.locator('#reportForm input[value="harassment"]').check();
  await tap(B, '#reportForm button[type="submit"]');
  await expectText(B, '#messages', /Reported/, 'report confirmation');
  await shot(B, 'reported');
  await shot(C, 'was-reported');

  // ---------------------------------------------------------------- feedback + plus
  const D = await person('D');
  await D.locator('#footer [data-kind="idea"]').scrollIntoViewIfNeeded();
  await tap(D, '#footer [data-kind="idea"]');
  await shot(D, 'feedback-dialog');
  await D.fill('#feedbackText', 'Nice app, works well on my phone.');
  await tap(D, '#feedbackSend');
  await shot(D, 'feedback-sent');
  if (await D.locator('#plusBtn:not(.hidden)').count()) {
    await tap(D, '#plusBtn');
    await shot(D, 'plus-dialog');
    if (await D.locator('#devLoginBtn:not(.hidden)').count()) { await tap(D, '#devLoginBtn'); await D.waitForTimeout(800); await shot(D, 'plus-signed-in'); }
    if (await D.locator('#plusModal[open]').count()) await tap(D, '#plusModal .modal-x');
    await shot(D, 'home-after-plus');
  }

  // ---------------------------------------------------------------- private chat
  await tap(D, '#roomBtn'); await age(D);
  await D.waitForSelector('.room-pin-code');
  await shot(D, 'room-created');
  await tap(D, '.room-card .btn-primary'); // Copy link
  await shot(D, 'room-copied');
  const link = await D.locator('.room-link').inputValue();
  const pin = (await text(D, '.room-pin-code')).replace(/\s/g, '');
  const E = await person('E');
  await E.goto(link.replace(/^https?:\/\/[^/]+/, BASE));
  await E.waitForSelector('#roomPin');
  await shot(E, 'room-invite');
  await E.fill('#roomPin', pin === '000000' ? '111111' : '000000');
  await tap(E, '#roomJoinBtn'); await age(E);
  await expectText(E, '#roomPinError', /Wrong PIN/, 'wrong pin');
  await shot(E, 'room-wrong-pin');
  await E.fill('#roomPin', pin); await tap(E, '#roomJoinBtn');
  await D.waitForSelector('#input:not([disabled])');
  await E.waitForSelector('#input:not([disabled])');
  await shot(D, 'room-chat');
  await E.fill('#input', 'it'); await D.waitForSelector('#typing:not(.hidden)');
  await shot(D, 'room-typing');
  await E.fill('#input', "it's me"); await tap(E, '#sendBtn');
  await expectText(D, '#messages', /it's me/, 'room message');
  await tap(E, '#skipBtn'); await tap(E, '#skipBtn');
  await expectText(D, '#messages', /left the private chat/, 'room partner left');
  await shot(D, 'room-ended');
  await shot(E, 'room-left');
  await tap(D, '#skipBtn'); // Home
  await shot(D, 'home-after-room');
  await tap(D, '#roomBtn');
  await D.waitForSelector('.room-pin-code');
  await tap(D, '#roomCancelBtn');
  await shot(D, 'room-cancelled');
  await E.goto(link.replace(/^https?:\/\/[^/]+/, BASE));
  await E.waitForSelector('#roomPin');
  await shot(E, 'used-link');
  await E.fill('#roomPin', pin); await tap(E, '#roomJoinBtn'); await age(E);
  await E.waitForTimeout(1200);
  await shot(E, 'used-link-joined');
  // the "Chat with a stranger" path from a finished private chat
  

  // ---------------------------------------------------------------- ban + appeal
  const M = await person('M');
  await M.goto(`${BASE}/admin`);
  await M.fill('#token', process.env.ADMIN_TOKEN || 'test-admin-token-0123456789abcdef0123');
  await M.click('#login button');
  await M.waitForSelector('#kpis .tile');
  await shot(M, 'admin-overview');
  for (const tab of await M.locator('[data-tab]').evaluateAll((e) => e.map((x) => x.dataset.tab))) {
    await M.click(`[data-tab="${tab}"]`); await shot(M, `admin-${tab}`);
  }
  await M.click('[data-tab="reports"]');
  await M.click('#reportList .case-row button.btn-primary');
  await M.waitForSelector('#reportDialog[open]');
  await shot(M, 'admin-case');
  await M.click('#reportDialog button:has-text("Ban 24h")');
  await C.waitForSelector('#banned:not(.hidden)');
  await shot(C, 'banned');
  await tap(C, '#banned [data-kind="appeal"]');
  await shot(C, 'appeal-dialog');
  await C.fill('#feedbackText', 'Sorry, I will follow the rules.');
  await tap(C, '#feedbackSend');
  await shot(C, 'appeal-sent');

  // ---------------------------------------------------------------- pages
  for (const page of ['terms', 'privacy', 'guidelines']) { await A.goto(`${BASE}/${page}`); await shot(A, page); }

  console.log(JSON.stringify(issues, null, 1));
  await b.close();
})().catch((e) => { console.log('WALK FAILED at step', n, e.message.slice(0, 1500)); console.log(JSON.stringify(issues, null, 1)); process.exit(1); });
