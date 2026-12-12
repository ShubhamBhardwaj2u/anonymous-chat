/**
 * Real-browser tests: the user and moderator journeys, clicked through in Chromium.
 * They catch what the API tests cannot: a button that does nothing, an error hidden
 * behind a dialog, a JavaScript exception. Every test fails on any console error.
 *
 * Needs Playwright with Chromium (`npm run test:e2e`). Skipped when it is not installed.
 */
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { boot, flush, shutdownAll } from '../helpers.js';

/*
 * Playwright is loaded at run time (a project dependency, or one installed globally), so the
 * type checker does not need it: these tests only use a small part of its API.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Page = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PW = any;
async function loadPlaywright(): Promise<PW | null> {
  try {
    const name = 'playwright';
    return (await import(name)) as PW;
  } catch {
    try {
      return createRequire(import.meta.url)('playwright') as PW;
    } catch {
      return null;
    }
  }
}
const pw = await loadPlaywright();
if (!pw && process.env.E2E_REQUIRED) throw new Error('playwright is not installed (E2E_REQUIRED is set)');
const ADMIN_TOKEN = 'test-admin-token-0123456789abcdef0123';

describe.skipIf(!pw)('in a real browser', () => {
  let browser: PW;
  let base = '';
  let errors: string[] = [];

  beforeAll(async () => {
    browser = await pw!.chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    await flush();
    errors = [];
  });
  afterEach(async () => {
    for (const ctx of browser.contexts()) await ctx.close();
    await shutdownAll();
    expect(errors, 'browser console errors').toEqual([]);
  });

  async function start(overrides: Record<string, string> = {}) {
    // No proxy in front of the browser, so the app must read the socket address.
    const s = await boot({ TRUST_PROXY_HOPS: '0', ...overrides });
    base = `http://127.0.0.1:${s.port}`;
    return s;
  }

  /** A stranger: a fresh browser profile (its own device) that has passed the age gate. */
  async function stranger(contextOptions: Record<string, unknown> = {}) {
    const ctx = await browser.newContext(contextOptions);
    const page = await ctx.newPage();
    page.on('pageerror', (e: Error) => errors.push(e.message));
    page.on('console', (m: { type(): string; text(): string }) => {
      // Chrome logs every non-2xx response. These are expected answers the app handles
      // (banned, already appealed, rate limited), not bugs: everything else fails the test.
      const expected = /Failed to load resource: .*status of (403|409|429)\b/.test(m.text());
      if (m.type() === 'error' && !expected) errors.push(m.text());
    });
    await page.goto(base);
    return page;
  }
  async function startChat(page: Page) {
    await page.click('#startBtn');
    if (await page.locator('#ageModal[open]').count()) {
      await page.check('#ageCheck');
      await page.click('#ageContinue');
    }
  }
  async function pairUp(aOptions: Record<string, unknown> = {}) {
    const a = await stranger(aOptions);
    const b = await stranger();
    await startChat(a);
    await startChat(b);
    await a.waitForSelector('#input:not([disabled])');
    await b.waitForSelector('#input:not([disabled])');
    return { a, b };
  }
  async function say(page: Page, text: string) {
    await page.fill('#input', text);
    await page.press('#input', 'Enter');
  }
  async function admin() {
    const page = await stranger();
    await page.goto(`${base}/admin`);
    await page.fill('#token', ADMIN_TOKEN);
    await page.click('#login button');
    await page.waitForSelector('#kpis .tile');
    return page;
  }

  it('two strangers chat, skip, and are offered to report the previous chat', async () => {
    await start();
    const { a, b } = await pairUp();
    // The TEST badge only appears on test servers (dev sign-in on), never on a real one.
    expect(await a.locator('#testBadge').isVisible()).toBe(false);
    await say(a, 'hello from a');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('hello from a');
    // ✓✓ once b's browser has it
    await expect.poll(() => a.locator('.msg.me', { hasText: 'hello from a' }).getAttribute('data-tick')).toBe('delivered');
    await b.click('#skipBtn');
    await b.click('#skipBtn').catch(() => {});
    await expect.poll(() => b.locator('#messages').innerText()).toContain('Report them');
  });

  it('searching shows a pulse with a hint and a tip, which go away on a match or Stop', async () => {
    await start();
    const a = await stranger();
    await startChat(a);
    await a.waitForSelector('.finding .pulse');
    expect(await a.locator('.finding-title').innerText()).toMatch(/Looking for/);
    expect(await a.locator('.finding-hint').innerText()).toBe('This usually takes a few seconds');
    await expect.poll(() => a.locator('.finding-tip').innerText()).toMatch(/^💡 /);
    // Stop removes it.
    await a.click('#skipBtn');
    await expect.poll(() => a.locator('.finding').count()).toBe(0);
    // A match replaces it with the chat.
    await a.click('#skipBtn');
    await a.waitForSelector('.finding');
    const b = await stranger();
    await startChat(b);
    await a.waitForSelector('#input:not([disabled])');
    expect(await a.locator('.finding').count()).toBe(0);
    expect(await b.locator('.finding').count()).toBe(0);
    expect(await a.locator('.intro').count()).toBe(1);
  });

  it('report → moderator bans → user appeals → moderator accepts → user can chat again', async () => {
    await start();
    const { a, b } = await pairUp();
    await say(a, 'something rude');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('something rude');
    await b.click('#reportBtn');
    await b.locator('#reportForm input[value="harassment"]').check();
    await b.click('#reportForm button[type="submit"]');

    // Moderator bans from the case (device only, so other test browsers on 127.0.0.1 are unaffected).
    const mod = await admin();
    await mod.click('[data-tab="reports"]');
    await mod.click('#reportList .case-row button.btn-primary');
    await mod.waitForSelector('#reportDialog[open]');
    await expect.poll(() => mod.locator('#reportDialog').innerText()).toContain('something rude');
    await mod.click('#reportDialog button:has-text("Ban 24h")');
    await a.waitForSelector('#banned:not(.hidden)');

    // The banned user appeals: the dialog closes and confirms.
    await a.click('#banned [data-kind="appeal"]');
    await a.fill('#feedbackText', 'I was joking, sorry');
    await a.click('#feedbackForm button[type="submit"]');
    await a.waitForSelector('#feedbackModal', { state: 'hidden' });
    await expect.poll(() => a.locator('#toasts').innerText()).toContain('Appeal sent');

    // A second appeal for the same ban is refused, with the reason shown inside the dialog.
    await a.click('#banned [data-kind="appeal"]');
    await a.fill('#feedbackText', 'please');
    await a.click('#feedbackForm button[type="submit"]');
    await expect.poll(() => a.locator('#feedbackError').innerText()).toContain('already appealed');
    expect(await a.locator('#feedbackModal[open]').count()).toBe(1);
    await a.click('#feedbackModal [data-close]');

    // The moderator finds it in Appeals, opens the case and accepts.
    await mod.click('#reportDialog .dialog-close button').catch(() => {});
    await mod.click('[data-tab="appeals"]');
    await mod.waitForSelector('#appealList .appeal-row');
    await expect.poll(() => mod.locator('#appealList').innerText()).toContain('I was joking, sorry');
    await mod.click('#appealList button:has-text("Open case")');
    await mod.click('#reportDialog button:has-text("Accept appeal")');
    await expect.poll(() => mod.locator('#appealCount').innerText()).toBe('');

    // The user can chat again (with someone new: the reporter stays blocked from them for 24h).
    await a.reload();
    const c = await stranger();
    await startChat(a);
    await startChat(c);
    await a.waitForSelector('#input:not([disabled])');
  });

  it('on a phone, typing does not zoom the page and the keyboard does not push the chat off-screen', async () => {
    await start();
    // A touch-screen iPhone-sized window (Safari zooms into text boxes smaller than 16px).
    const phone = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 };
    const { a, b } = await pairUp(phone);
    expect(await a.$eval('#input', (e: Element) => getComputedStyle(e).fontSize)).toBe('16px');
    expect(await b.$eval('#input', (e: Element) => getComputedStyle(e).fontSize)).not.toBe('16px'); // desktop keeps the compact size
    expect(await a.locator('.sys.small').first().innerText()).not.toContain('Esc'); // no keyboard shortcuts on a phone
    for (let i = 1; i <= 12; i++) {
      await say(b, `line ${i}`);
      await expect.poll(() => a.locator('#messages').innerText()).toContain(`line ${i}`);
    }
    // The keyboard opens: the visible area shrinks to 400px.
    await a.click('#input');
    await a.setViewportSize({ width: 390, height: 400 });
    await a.waitForTimeout(200);
    const r = await a.evaluate(() => {
      const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      const last = [...document.querySelectorAll('#messages .msg')].at(-1)!.getBoundingClientRect();
      return { h: innerHeight, docH: document.documentElement.scrollHeight, docW: document.documentElement.scrollWidth,
        header: box('.topbar').top, composer: box('.composer').bottom, last: last.bottom, list: box('#messages').bottom };
    });
    expect(r.header).toBe(0); // the header is still on screen
    expect(r.composer).toBeLessThanOrEqual(r.h); // the text box sits right above the keyboard
    expect(r.docH).toBe(r.h); // nothing to scroll the page with
    expect(r.docW).toBe(390); // no sideways overflow
    expect(r.last).toBeLessThanOrEqual(r.list + 1); // the newest message is still visible
  });

  it('a dropped connection keeps the chat: the stranger waits, missed messages arrive', async () => {
    const server = await start({ RECONNECT_GRACE_SECONDS: '20' });
    const { a, b } = await pairUp();
    await say(a, 'before');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('before');
    // Cut a's connection at the network level (like a phone freezing the tab). The browser reconnects by itself.
    const dev = JSON.parse(await a.evaluate(() => localStorage.getItem('device'))).split('.')[0];
    for (const sock of server.io.sockets.sockets.values()) if ((sock.data as { dev?: string }).dev === dev) sock.conn.close();
    await expect.poll(() => b.locator('#messages').innerText()).toContain("Stranger's connection dropped");
    await say(b, 'sent while you were away');
    // The sender sees one tick (sent), not two (delivered)...
    const waiting = b.locator('.msg.me', { hasText: 'sent while you were away' });
    await expect.poll(() => waiting.getAttribute('data-tick')).toBe('sent');
    await expect.poll(() => a.locator('#messages').innerText(), { timeout: 10000 }).toContain('sent while you were away');
    await expect.poll(() => a.locator('#messages').innerText()).toContain('Reconnected.');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('Stranger is back.');
    // ...and two once they came back and received it.
    await expect.poll(() => waiting.getAttribute('data-tick')).toBe('delivered');
    expect(await a.locator('#messages').innerText()).not.toContain('Chat ended');
    // Same chat, still working both ways, and nothing shown twice.
    await say(a, 'after');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('after');
    expect(await a.locator('.msg.them', { hasText: 'sent while you were away' }).count()).toBe(1);
  });

  it('the keyboard\'s Enter key sends, on a phone too; Shift+Enter makes a new line on a computer', async () => {
    await start();
    const phone = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true };
    const { a, b } = await pairUp(phone);
    expect(await a.locator('#input').getAttribute('enterkeyhint')).toBe('send'); // the key reads "Send"
    await a.fill('#input', 'sent with enter');
    await a.press('#input', 'Enter');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('sent with enter');
    expect(await a.locator('#input').inputValue()).toBe(''); // no stray new line left behind
    // Android keyboards with word suggestions ask for a line break instead of pressing Enter.
    await a.fill('#input', 'sent by gboard');
    await a.evaluate(() => {
      const ev = new InputEvent('beforeinput', { inputType: 'insertLineBreak', cancelable: true, bubbles: true });
      document.getElementById('input')!.dispatchEvent(ev);
    });
    await expect.poll(() => b.locator('#messages').innerText()).toContain('sent by gboard');
    expect(await a.locator('.msg.me', { hasText: 'sent by gboard' }).count()).toBe(1); // sent once
    // Computer: Shift+Enter is a new line, Enter sends both lines as one message.
    await b.fill('#input', 'line one');
    await b.press('#input', 'Shift+Enter');
    await b.type('#input', 'line two');
    expect(await b.locator('#input').inputValue()).toBe('line one\nline two');
    await b.press('#input', 'Enter');
    await expect.poll(() => a.locator('#messages').innerText()).toContain('line two');
    expect(await a.locator('.msg.them', { hasText: 'line one' }).innerText()).toContain('line one\nline two');
  });

  it('a phone reloading the tab mid-chat gets the chat back', async () => {
    await start({ RECONNECT_GRACE_SECONDS: '20' });
    const phone = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true };
    const { a, b } = await pairUp(phone);
    // The send button works too (Enter is tested in its own test).
    const tapSend = async (text: string) => { await a.fill('#input', text); await a.tap('#sendBtn'); };
    await tapSend('from the phone');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('from the phone');
    await say(b, 'from the stranger');
    await expect.poll(() => a.locator('#messages').innerText()).toContain('from the stranger');
    await a.reload();
    await expect.poll(() => a.locator('#messages').innerText(), { timeout: 10000 }).toContain('Chat restored.');
    const shown = await a.locator('#messages').innerText();
    expect(shown).toContain('from the phone');
    expect(shown).toContain('from the stranger');
    expect(await a.locator('#chat').isVisible()).toBe(true);
    await tapSend('still here');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('still here');
  });

  it('messages waiting for a stranger who never comes back are marked not delivered', async () => {
    await start({ RECONNECT_GRACE_SECONDS: '1' });
    // a is a phone whose tab is killed while frozen: no goodbye is sent.
    const { a, b } = await pairUp({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });
    await a.close();
    await expect.poll(() => b.locator('#messages').innerText()).toContain("Stranger's connection dropped");
    await say(b, 'hello?');
    const msg = b.locator('.msg.me', { hasText: 'hello?' });
    await expect.poll(() => msg.getAttribute('data-tick')).toBe('sent');
    await expect.poll(() => b.locator('#messages').innerText(), { timeout: 5000 }).toContain('Stranger has disconnected.');
    expect(await msg.getAttribute('data-tick')).toBe('undelivered');
  });

  it('on a computer, closing the tab ends the chat at once', async () => {
    await start({ RECONNECT_GRACE_SECONDS: '20' });
    const { a, b } = await pairUp();
    await a.close({ runBeforeUnload: true });
    await expect.poll(() => b.locator('#messages').innerText(), { timeout: 5000 }).toContain('Stranger has disconnected.');
  });

  it('admin on a phone: nothing but the login before signing in, no sideways overflow after', async () => {
    await start(); // the test config already sets ADMIN_TOKEN
    const page = await stranger({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await page.goto(`${base}/admin`);
    expect(await page.locator('#tabs').isVisible()).toBe(false);
    expect(await page.locator('#logout').isVisible()).toBe(false);
    await page.fill('#token', ADMIN_TOKEN);
    await page.click('#login button');
    await page.waitForSelector('#kpis .tile');
    expect(await page.locator('#tabs').isVisible()).toBe(true);
    expect(await page.locator('#logout').isVisible()).toBe(true);
    for (const tab of ['overview', 'reports', 'appeals', 'bans', 'feedback']) {
      await page.click(`[data-tab="${tab}"]`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), tab).toBe(390);
    }
    await page.click('#logout');
    expect(await page.locator('#tabs').isVisible()).toBe(false);
    expect(await page.locator('#login').isVisible()).toBe(true);
  });

  async function passAgeGate(page: Page) {
    if (await page.locator('#ageModal[open]').count()) {
      await page.check('#ageCheck');
      await page.click('#ageContinue');
    }
  }
  /** Makes a private chat; returns its link and PIN as the creator sees them. */
  async function createRoom(page: Page): Promise<{ link: string; pin: string }> {
    await page.click('#roomBtn');
    await passAgeGate(page);
    await page.waitForSelector('.room-link');
    const pin = (await page.locator('.room-pin-code').innerText()).replace(/\s/g, '');
    expect(pin).toMatch(/^\d{6}$/);
    return { link: (await page.locator('.room-link').inputValue()).replace(/^https?:\/\/[^/]+/, base), pin };
  }
  /** Opens the link, types the PIN and joins. */
  async function joinRoom(page: Page, link: string, pin: string) {
    await page.goto(link);
    await page.waitForSelector('#roomJoinBtn');
    expect(await page.locator('#roomJoinBtn').isDisabled()).toBe(true); // no PIN yet
    await page.fill('#roomPin', pin);
    await page.click('#roomJoinBtn');
    await passAgeGate(page);
  }

  it('private chat: share a link, the friend joins, they chat, the link then stops working', async () => {
    await start();
    const host = await stranger();
    const { link, pin } = await createRoom(host);
    expect(link).toMatch(/\/#room=[A-Za-z0-9_-]{22}$/);
    expect(link).not.toContain(pin); // the PIN travels separately
    expect(await host.locator('.room-card h2').innerText()).toBe('Your private chat');
    expect(await host.locator('.chat-status').isVisible()).toBe(false); // the card says it all

    const friend = await stranger();
    // The link alone is not enough: a wrong PIN is refused and the friend can try again.
    await joinRoom(friend, link, pin === '000000' ? '111111' : '000000');
    expect(friend.url()).not.toContain('room='); // the secret is taken out of the address bar
    await expect.poll(() => friend.locator('#roomPinError').innerText()).toBe('Wrong PIN. 4 tries left.');
    await friend.fill('#roomPin', pin);
    await friend.click('#roomJoinBtn');
    await host.waitForSelector('#input:not([disabled])');
    await friend.waitForSelector('#input:not([disabled])');
    expect(await host.locator('.intro-kicker').innerText()).toMatch(/private chat with/i);
    expect(await host.locator('#skipBtn').innerText()).toMatch(/^Leave/);
    await say(friend, 'it is me');
    await expect.poll(() => host.locator('#messages').innerText()).toContain('it is me');

    // Leaving a private chat ends it: no random search starts.
    await friend.click('#skipBtn');
    await friend.click('#skipBtn');
    await expect.poll(() => host.locator('#messages').innerText()).toContain('The other person left the private chat.');
    await expect.poll(() => friend.locator('#statusText').innerText()).toBe('Chat ended');
    expect(await host.locator('button', { hasText: 'Back to home' }).count()).toBe(1);
    expect(await host.locator('#skipBtn').innerText()).toMatch(/^Home/); // no random chat after a private one

    // A fresh tab that loads the link directly (not a hash change in an open tab).
    const late = await (await stranger()).context().newPage();
    late.on('pageerror', (e: Error) => errors.push(e.message));
    await joinRoom(late, link, pin);
    await expect.poll(() => late.locator('#messages').innerText()).toContain('has ended or expired');
  });

  it('searching: no second status line, Stop/New never piles up notices, "Chat ended" only after a chat', async () => {
    await start();
    const a = await stranger();
    await startChat(a);
    await a.waitForSelector('.finding');
    expect(await a.locator('.chat-status').isVisible()).toBe(false);
    for (let i = 0; i < 3; i++) {
      await a.click('#skipBtn'); // Stop
      await a.waitForSelector('.sys:has-text("Search stopped.")');
      await a.click('#skipBtn'); // New
      await a.waitForSelector('.finding');
    }
    await a.click('#skipBtn');
    await a.waitForSelector('.sys:has-text("Search stopped.")');
    expect(await a.locator('.sys').count()).toBe(1);
    expect(await a.locator('.chat-status').isVisible()).toBe(false); // no chat happened, so no "Chat ended"
    // "New" stays a filled green pill even with the pointer still on it (hover must not wipe its colour).
    await a.hover('#skipBtn');
    const look = await a.locator('#skipBtn').evaluate((b: Element) => { const c = getComputedStyle(b); return { bg: c.backgroundColor, fg: c.color }; });
    expect(look.bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(look.fg).toBe('rgb(255, 255, 255)');
    // You are online yourself: the count is never 0 while connected.
    await expect.poll(() => a.locator('#onlineCount').innerText()).toBe('1');
    // After a real chat the line is back.
    await a.click('#messages .sys .btn-primary');
    const b = await stranger();
    await startChat(b);
    await a.waitForSelector('#input:not([disabled])');
    expect(await a.locator('#statusText').innerText()).toBe('Connected to a stranger');
    await b.click('#skipBtn');
    await b.click('#skipBtn');
    await expect.poll(() => a.locator('#statusText').innerText()).toBe('Chat ended');
  });

  it('connection lost while searching: says "Connecting…", taps do not pile up notices, and it searches again once back', async () => {
    await start();
    const a = await stranger();
    let block = false;
    const live: { close(): Promise<void> }[] = [];
    await a.routeWebSocket(/socket\.io/, (ws: { close(): Promise<void>; connectToServer(): unknown }) => {
      if (block) void ws.close();
      else { ws.connectToServer(); live.push(ws); }
    });
    await a.reload();
    await startChat(a);
    await a.waitForSelector('.finding');
    await expect.poll(() => a.locator('.finding-title').innerText()).toMatch(/Looking for/);
    block = true;
    for (const ws of live) await ws.close();
    await expect.poll(() => a.locator('.finding-title').innerText()).toBe('Connecting…');
    expect(await a.locator('#onlineCount').innerText()).toBe('–'); // no stale count while offline
    for (let i = 0; i < 3; i++) {
      await a.click('#skipBtn');
      await a.click('#skipBtn');
    }
    expect(await a.locator('#messages .sys').count()).toBe(0);
    expect(await a.locator('.finding').count()).toBe(1);
    block = false;
    await expect.poll(() => a.locator('.finding-title').innerText(), { timeout: 20_000 }).toMatch(/Looking for/);
    const b = await stranger();
    await startChat(b);
    await a.waitForSelector('#input:not([disabled])', { timeout: 20_000 }); // the search really went out
  });

  it('safe mode: her own explicit message turns it off for this chat, with "Keep it on" and a 🛡️ switch on top', async () => {
    await start();
    const her = await stranger();
    await her.click('#genderSeg label:nth-child(1)'); // Woman: safe mode is on by default
    const him = await stranger();
    await startChat(her);
    await startChat(him);
    await her.waitForSelector('#input:not([disabled])');
    await him.waitForSelector('#input:not([disabled])');
    expect(await her.locator('#safeBtn').innerText()).toBe('🛡️ Safe on');
    expect(await him.locator('#safeBtn').isVisible()).toBe(false); // only for women
    // Swearing at him does not switch it off.
    await say(her, 'fuck off');
    await expect.poll(() => him.locator('#messages').innerText()).toContain('fuck off');
    expect(await her.locator('.sys', { hasText: 'Safe mode is off' }).count()).toBe(0);
    // She writes explicitly herself: off for this chat, and she is told. He is not.
    await say(her, 'i am horny');
    await her.waitForSelector('.sys:has-text("Safe mode is off for this chat")');
    expect(await her.locator('#safeBtn').innerText()).toBe('🛡️ Safe off');
    await expect.poll(() => him.locator('#messages').innerText()).toContain('i am horny');
    expect(await him.locator('#messages').innerText()).not.toContain('Safe mode');
    await say(him, 'send nudes');
    await expect.poll(() => her.locator('#messages').innerText()).toContain('send nudes');
    // "Keep it on": hidden again.
    await her.click('.sys button:has-text("Keep it on")');
    await expect.poll(() => her.locator('#safeBtn').innerText()).toBe('🛡️ Safe on');
    await her.waitForTimeout(200);
    await say(him, 'show boobs');
    await expect.poll(() => her.locator('#messages').innerText()).toContain('Safe mode hid an explicit message');
    expect(await her.locator('#messages').innerText()).not.toContain('show boobs');
    // The switch on top works both ways, and her home setting is untouched for the next chat.
    await her.click('#safeBtn');
    expect(await her.locator('#safeBtn').innerText()).toBe('🛡️ Safe off');
    await her.waitForTimeout(200);
    await say(him, 'u r sexy');
    await expect.poll(() => her.locator('#messages').innerText()).toContain('u r sexy');
    expect(await her.evaluate(() => JSON.parse(localStorage.getItem('profile') || '{}').safe)).not.toBe(false);
  });

  it('private chat limit: cancelled ones do not count, and the message says when to try again', async () => {
    await start({ ROOMS_PER_HOUR_PER_DEVICE: '1' });
    const host = await stranger();
    for (let i = 0; i < 3; i++) {
      await createRoom(host);
      await host.click('#roomCancelBtn'); // cancelled before anyone joined: gives its slot back
      await host.waitForSelector('#home:not(.hidden)');
    }
    await createRoom(host); // this one stays open, so it counts
    // Another tab of the same browser asks for one more.
    const tab = await host.context().newPage();
    await tab.goto(base);
    await tab.click('#roomBtn');
    await tab.waitForSelector('.sys:has-text("most private chats")');
    const text = await tab.locator('#messages').innerText();
    expect(text).toMatch(/You can make a new one in (about \d+ min|a minute)/);
    expect(text).toContain("Cancelled ones don't count");
    expect(await tab.locator('.chat-status').isVisible()).toBe(false); // no "Chat ended": there was no chat
  });

  it('private chat: the waiting card pulses, and typing says "Typing…" (not "Stranger")', async () => {
    await start();
    const host = await stranger();
    const { link, pin } = await createRoom(host);
    expect(await host.locator('.room-wait .pulse.small').count()).toBe(1);
    expect(await host.locator('.finding').count()).toBe(0); // the search screen is for random chats
    const friend = await stranger();
    await joinRoom(friend, link, pin);
    await host.waitForSelector('#input:not([disabled])');
    await friend.fill('#input', 'hel');
    await expect.poll(() => host.locator('#typingText').innerText()).toBe('Typing…');
  });

  it('private chat: too many wrong PINs close it, and each side is told what happened', async () => {
    await start({ ROOM_PIN_TRIES: '2' });
    const host = await stranger();
    const { link, pin } = await createRoom(host);
    const wrong = pin === '000000' ? '111111' : '000000';
    const guesser = await stranger();
    await joinRoom(guesser, link, wrong);
    await expect.poll(() => guesser.locator('#roomPinError').innerText()).toBe('Wrong PIN. 1 try left.');
    await guesser.fill('#roomPin', wrong);
    await guesser.click('#roomJoinBtn');
    await expect.poll(() => guesser.locator('#messages').innerText()).toContain('Too many wrong PINs');
    await expect.poll(() => host.locator('#messages').innerText()).toContain('Someone tried the wrong PIN too many times');
    // Nothing here leads into a random chat by surprise.
    for (const p of [host, guesser]) expect(await p.locator('#skipBtn').innerText()).toMatch(/^Home/);
  });

  it('private chat: a report there says the private chat is closed (not "matched again")', async () => {
    await start();
    const host = await stranger();
    const { link, pin } = await createRoom(host);
    const friend = await stranger();
    await joinRoom(friend, link, pin);
    await host.waitForSelector('#input:not([disabled])');
    await host.click('#reportBtn');
    await host.locator('#reportForm input[value="spam"]').check();
    await host.click('#reportForm button[type="submit"]');
    await expect.poll(() => host.locator('#messages').innerText()).toContain('This private chat is closed');
    expect(await host.locator('#messages').innerText()).not.toContain('matched again');
  });

  it('private chat: safe mode hides explicit messages, and a reload keeps the chat private', async () => {
    await start({ RECONNECT_GRACE_SECONDS: '30' });
    const host = await stranger({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true });
    await host.click('#genderSeg label:nth-child(1)'); // a woman: safe mode is on by default
    const { link, pin } = await createRoom(host);
    const friend = await stranger();
    await joinRoom(friend, link, pin);
    await host.waitForSelector('#input:not([disabled])');
    await say(friend, 'chut kesi hai');
    await expect.poll(() => host.locator('#messages').innerText()).toContain('Safe mode hid an explicit message');
    expect(await host.locator('#messages').innerText()).not.toContain('chut');

    await host.reload();
    await expect.poll(() => host.locator('#messages').innerText()).toContain('Chat restored.');
    expect(await host.locator('.intro-kicker').innerText()).toMatch(/private chat with/i);
    expect(await host.locator('#statusText').innerText()).toContain('Private chat');
    expect(await host.locator('#skipBtn').innerText()).toMatch(/^Leave/);
  });

  it('private chat: after a drop, opening the link again in a new tab brings the chat back', async () => {
    await start({ RECONNECT_GRACE_SECONDS: '30' });
    const host = await stranger();
    const { link, pin } = await createRoom(host);
    const friend = await stranger({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true });
    await joinRoom(friend, link, pin);
    await friend.waitForSelector('#input:not([disabled])');
    await friend.fill('#input', 'before the drop');
    await friend.click('#sendBtn');
    await expect.poll(() => host.locator('#messages').innerText()).toContain('before the drop');
    // The phone throws the tab away; the friend taps the link again (a new tab).
    const ctx = friend.context();
    await friend.close();
    await expect.poll(() => host.locator('#messages').innerText()).toContain('connection dropped');
    const tab = await ctx.newPage();
    await joinRoom(tab, link, pin);
    await expect.poll(() => tab.locator('#messages').innerText()).toContain('Chat restored.');
    expect(await tab.locator('#messages').innerText()).toContain('before the drop');
    expect(await tab.locator('#statusText').innerText()).toContain('Private chat');
    await expect.poll(() => host.locator('#messages').innerText()).toContain('They\'re back.');
    await tab.fill('#input', 'hello again');
    await tab.click('#sendBtn');
    await expect.poll(() => host.locator('#messages').innerText()).toContain('hello again');
  });

  it('a request lost on a dead connection is sent again (phone back from the background)', async () => {
    await start();
    const page = await stranger();
    // Swallow the first room request and the first search, as a frozen phone connection would.
    const dropped = new Set<string>();
    type Ws = { connectToServer(): Ws; onMessage(fn: (m: string | Buffer) => void): void; send(m: string | Buffer): void };
    await page.routeWebSocket(/socket\.io/, (ws: Ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => {
        const text = typeof m === 'string' ? m : '';
        for (const ev of ['room_create', 'search']) {
          if (text.includes(`"${ev}"`) && !dropped.has(ev)) { dropped.add(ev); return; }
        }
        server.send(m);
      });
      server.onMessage((m) => ws.send(m));
    });
    await page.reload();
    await page.click('#roomBtn');
    await passAgeGate(page);
    await page.waitForSelector('.room-pin-code', { timeout: 20_000 });
    expect(dropped.has('room_create')).toBe(true);
    await page.click('#roomCancelBtn');
    await page.click('#startBtn');
    await expect.poll(() => page.locator('.finding-title').innerText(), { timeout: 20_000 }).toMatch(/Looking for/);
    expect(dropped.has('search')).toBe(true);
  }, 60_000);

  it('private chat: a server update ends it without starting a random chat', async () => {
    const s = await start();
    const host = await stranger();
    const { link, pin } = await createRoom(host);
    const friend = await stranger();
    await joinRoom(friend, link, pin);
    await host.waitForSelector('#input:not([disabled])');
    await s.chat.drain();
    await expect.poll(() => host.locator('#messages').innerText()).toContain('this private chat ended');
    await host.waitForTimeout(500);
    expect(await host.locator('#statusText').innerText()).toBe('Chat ended');
    expect(await host.locator('#skipBtn').innerText()).toMatch(/^Home/);
  });

  it('someone saying they are under 18 is stopped, told the site is 18+, and the other side is not shown it', async () => {
    await start();
    const { a, b } = await pairUp();
    await say(a, 'i am 15');
    await a.waitForSelector('#banned:not(.hidden)');
    expect(await a.locator('#banText').innerText()).toContain('adults (18+) only');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('Stranger has disconnected');
    expect(await b.locator('#messages').innerText()).not.toContain('i am 15');
    // Moderators see it as detected automatically, not as words from a reporter.
    const mod = await admin();
    await mod.click('[data-tab="reports"]');
    await expect.poll(() => mod.locator('#reports').innerText()).toContain('Detected: stated age under 18');
    expect(await mod.locator('#reports').innerText()).not.toContain('Reporter: “Automatic');
  });

  it('a message with a blocked word ends the chat and says why (not "you left")', async () => {
    const s = await start();
    s.filter.setBlockedTerms(['spammy\\.site']);
    const { a } = await pairUp();
    await say(a, 'visit spammy.site');
    await expect.poll(() => a.locator('#messages').innerText()).toContain('Your message broke the rules, so the chat ended.');
    expect(await a.locator('#messages').innerText()).not.toContain('You left the chat');
  });

  it('private chat: a tab left for many hours (expired pass) still gets its waiting room back', async () => {
    await start();
    const host = await stranger();
    const { pin } = await createRoom(host);
    await host.evaluate(() => {
      const p = JSON.parse(sessionStorage.getItem('pass') || '{}');
      sessionStorage.setItem('pass', JSON.stringify({ ...p, exp: Date.now() - 1000 }));
    });
    await host.reload();
    await host.waitForSelector('.room-pin-code');
    expect((await host.locator('.room-pin-code').innerText()).replace(/\s/g, '')).toBe(pin);
    expect(await host.locator('#ageModal[open]').count()).toBe(0);
  });

  it('private chat: cancelling the wait turns the link off', async () => {
    await start();
    const host = await stranger();
    const { link, pin } = await createRoom(host);
    await host.click('#roomCancelBtn');
    await host.waitForSelector('#startBtn');
    const friend = await stranger();
    await joinRoom(friend, link, pin);
    await expect.poll(() => friend.locator('#messages').innerText()).toContain('has ended or expired');
  });

  it('private chat: the host\'s phone reloads while waiting, and the friend still gets in', async () => {
    await start();
    const host = await stranger({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true });
    const { link, pin } = await createRoom(host);
    expect(await host.locator('#composer').isVisible()).toBe(false); // nothing to type while waiting
    await host.reload();
    await host.waitForSelector('.room-link');
    expect(await host.locator('.room-link').inputValue()).toBe(link);
    expect((await host.locator('.room-pin-code').innerText()).replace(/\s/g, '')).toBe(pin); // still shown after the reload
    const friend = await stranger();
    await joinRoom(friend, link, pin);
    await host.waitForSelector('#input:not([disabled])');
    await friend.waitForSelector('#input:not([disabled])');
  });

  it('shows feedback errors inside the dialog instead of behind it', async () => {
    await start({ FEEDBACK_PER_DAY_PER_IP: '1' });
    const p = await stranger();
    for (const text of ['first idea', 'second idea']) {
      await p.click('footer [data-open="feedbackModal"]');
      await p.fill('#feedbackText', text);
      await p.click('#feedbackForm button[type="submit"]');
      if (text === 'first idea') await p.waitForSelector('#feedbackModal', { state: 'hidden' });
    }
    await expect.poll(() => p.locator('#feedbackError').innerText()).toContain('a lot of feedback');
    expect(await p.locator('#feedbackModal[open]').count()).toBe(1);
  });

  it('a note, gender and country are shown to the stranger; a forbidden note is explained on the home screen', async () => {
    await start();
    const a = await stranger();
    const b = await stranger();
    await a.click('#moreBox summary'); // interests, country and note sit in a collapsed section
    await a.fill('#noteInput', 'Here to talk cricket');
    await a.click('#genderSeg label:has(input[value="f"])');
    await a.selectOption('#countrySelect', 'IN');
    await startChat(a);
    await startChat(b);
    await b.waitForSelector('#input:not([disabled])');
    await expect.poll(() => b.locator('#messages').innerText()).toContain('Here to talk cricket');
    expect(await b.locator('#messages').innerText()).toContain('Woman · 🇮🇳 India');

    const c = await stranger();
    await c.click('#moreBox summary');
    await c.fill('#noteInput', 'i am 15');
    await startChat(c);
    await expect.poll(() => c.locator('#noteError').innerText()).toContain('18+');
    expect(await c.locator('#home:not(.hidden)').count()).toBe(1);
    // the note is remembered for next time
    await c.reload();
    expect(await c.inputValue('#noteInput')).toBe('i am 15');
  });

  it('every admin tab loads without errors', async () => {
    await start();
    const mod = await admin();
    for (const tab of ['reports', 'appeals', 'bans', 'feedback', 'overview']) {
      await mod.click(`[data-tab="${tab}"]`);
      await mod.waitForSelector(`#${tab}:not(.hidden)`);
    }
    await mod.click('#metricChips .chip >> nth=0');
    await mod.waitForSelector('#trendChart svg');
  });
});
