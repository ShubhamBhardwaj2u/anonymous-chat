import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as ioClient } from 'socket.io-client';
import { Redis } from 'ioredis';
import {
  boot,
  client,
  closeClients,
  deviceId,
  emitAck,
  flush,
  getPass,
  getSession,
  nextIp,
  noEvent,
  once,
  pair,
  redisUrl,
  shutdownAll,
  sleep,
  type TestClient,
} from './helpers.js';

const ADMIN = { authorization: 'Bearer test-admin-token-0123456789abcdef0123', 'content-type': 'application/json' };

beforeEach(flush);
afterEach(async () => {
  closeClients();
  await shutdownAll();
});

describe('http', () => {
  it('serves health, readiness, config and the app', async () => {
    const { port } = await boot();
    const base = `http://127.0.0.1:${port}`;
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
    expect(await (await fetch(`${base}/api/config`)).json()).toMatchObject({ maxMessageLength: 1000 });
    const home = await fetch(`${base}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect(await (await fetch(`${base}/metrics`)).text()).toContain('chat_connections');
    // ...but never to anything that came through a proxy / tunnel
    expect((await fetch(`${base}/metrics`, { headers: { 'x-forwarded-for': '1.2.3.4' } })).status).toBe(404);
  });

  it('fills operator and grievance details into the legal pages, escaped', async () => {
    const { port } = await boot({ OPERATOR_NAME: 'Test <Op>', GRIEVANCE_EMAIL: 'g@example.com', LEGAL_CITY: '' });
    const base = `http://127.0.0.1:${port}`;
    const terms = await (await fetch(`${base}/terms`)).text();
    expect(terms).toContain('Test &#60;Op&#62;');
    expect(terms).not.toContain('Test <Op>');
    expect(terms).toContain('<a href="mailto:g@example.com">g@example.com</a>');
    expect(terms).toContain('not published yet'); // empty LEGAL_CITY is flagged, not hidden
    expect(terms).not.toMatch(/\{\{[A-Z_]+\}\}/);
    const privacy = await (await fetch(`${base}/privacy`)).text();
    expect(privacy).toContain('Test &#60;Op&#62;');
    expect(privacy).toContain('Microsoft Azure');
    expect(privacy).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  it('versions static assets so browsers never mix old and new code', async () => {
    const { port } = await boot();
    const base = `http://127.0.0.1:${port}`;
    const home = await fetch(`${base}/`);
    expect(home.headers.get('cache-control')).toContain('no-cache');
    const html = await home.text();
    const m = html.match(/src="\/app\.js\?v=([a-f0-9]{10})"/);
    expect(m).not.toBeNull();
    const versioned = await fetch(`${base}/app.js?v=${m![1]}`);
    expect(versioned.status).toBe(200);
    expect(versioned.headers.get('cache-control')).toContain('immutable');
    const plain = await fetch(`${base}/app.js`);
    expect(plain.headers.get('cache-control')).not.toContain('immutable');
    expect((await fetch(`${base}/admin`)).status).toBe(200);
  });

  it('issues a device token once and keeps it', async () => {
    const { port } = await boot();
    const first = await getSession(port, nextIp());
    const again = await getSession(port, nextIp(), first.device);
    expect(again.device).toBe(first.device);
    // a forged token is replaced with a fresh one
    const forged = await getSession(port, nextIp(), `${'a'.repeat(32)}.bad`);
    expect(forged.device).not.toBe(first.device);
    expect(deviceId(forged.device)).toMatch(/^[a-f0-9]{32}$/);
  });

  it('requires age confirmation to get a session pass', async () => {
    const { port } = await boot();
    const res = await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ageConfirmed: false }),
    });
    expect(res.status).toBe(400);
  });

  it('accepts feedback and rate limits it', async () => {
    const { port } = await boot({ FEEDBACK_PER_DAY_PER_IP: '1' });
    const send = () =>
      fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '9.9.9.9' },
        body: JSON.stringify({ text: 'great app', kind: 'idea' }),
      });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
  });
});

describe('handshake', () => {
  it('rejects sockets without a valid pass', async () => {
    const { port } = await boot();
    const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], auth: { pass: 'forged.token' }, forceNew: true, reconnection: false });
    const err = await once<Error & { data?: { code: string } }>(s, 'connect_error');
    expect(err.data?.code).toBe('no_pass');
    s.close();
  });

  it('rejects a pass used from a different IP', async () => {
    const { port } = await boot();
    const pass = await getPass(port, '1.1.1.1');
    const s = ioClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      auth: { pass },
      extraHeaders: { 'x-forwarded-for': '2.2.2.2' },
      forceNew: true,
      reconnection: false,
    });
    const err = await once<Error & { data?: { code: string } }>(s, 'connect_error');
    expect(err.data?.code).toBe('no_pass');
    s.close();
  });

  it('limits connections per IP', async () => {
    const { port } = await boot({ MAX_CONNECTIONS_PER_IP: '2' });
    const ip = nextIp();
    await client(port, ip);
    await client(port, ip);
    await expect(client(port, ip)).rejects.toMatchObject({ data: { code: 'too_many_connections' } });
  });

  it('limits connections per device (tabs of one browser)', async () => {
    const { port } = await boot({ MAX_CONNECTIONS_PER_DEVICE: '2' });
    const first = await client(port);
    await client(port, nextIp(), first.device);
    await expect(client(port, nextIp(), first.device)).rejects.toMatchObject({ data: { code: 'too_many_connections' } });
  });
});

describe('matching and messaging', () => {
  it('matches two strangers and relays messages and typing', async () => {
    const { port } = await boot();
    const { a, b } = await pair(port);

    const got = once(b, 'message');
    const ack = await emitAck(a, 'message', '  hello there  ');
    expect(ack.ok).toBe(true);
    expect((await got).text).toBe('hello there');

    const typing = once(b, 'typing');
    a.emit('typing', true);
    expect(await typing).toBe(true);
  });

  it('never matches a browser with itself (two tabs, same device)', async () => {
    const { port } = await boot();
    const a = await client(port);
    const b = await client(port, a.ip, a.device);
    a.emit('search', {});
    await once(a, 'searching');
    b.emit('search', {});
    await once(b, 'searching');
    await noEvent(a, 'matched');
  });

  it('matches two different people behind the same IP (mobile CGNAT)', async () => {
    const { port } = await boot();
    const ip = nextIp();
    const a = await client(port, ip);
    const b = await client(port, ip);
    const m = once(a, 'matched');
    a.emit('search', {});
    await once(a, 'searching');
    b.emit('search', {});
    await m;
  });

  it('does not drop a search sent the instant the socket connects', async () => {
    const { port } = await boot();
    const connectAndSearch = async () => {
      const s = await client(port); // resolves on 'connect'; search goes out immediately
      const searching = once(s, 'searching', 3000);
      s.emit('search', {});
      return { s, searching };
    };
    for (let i = 0; i < 10; i++) {
      const { searching } = await connectAndSearch();
      await searching;
      closeClients();
    }
  });

  it('answers every refused search instead of leaving the spinner running', async () => {
    const { port } = await boot({ SEARCHES_PER_MINUTE_PER_DEVICE: '1' });
    const a = await client(port);
    a.emit('search', {});
    await once(a, 'searching');
    a.emit('leave');
    const rejected = once(a, 'search_rejected');
    a.emit('search', {});
    expect(await rejected).toMatchObject({ code: 'slow_down' });
  });

  it('shows each stranger the other one\'s note, and keeps it in a report', async () => {
    const { port } = await boot();
    const a = await client(port);
    const b = await client(port);
    const ma = once(a, 'matched');
    const mb = once(b, 'matched');
    a.emit('search', { note: '  Here to talk   cricket ' });
    await once(a, 'searching');
    b.emit('search', { note: 'Looking for female 24' });
    expect((await ma).note).toBe('Looking for female 24');
    expect((await mb).note).toBe('Here to talk cricket');
    await emitAck(a, 'report', { reason: 'harassment' });
    const [report] = await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json();
    expect(report.reportedNote).toBe('Looking for female 24');
  });

  it('shows each stranger the other one\'s gender and country, counts searches by gender, keeps them in a report', async () => {
    const { port } = await boot();
    const a = await client(port);
    const b = await client(port);
    const ma = once(a, 'matched');
    const mb = once(b, 'matched');
    a.emit('search', { profile: { gender: 'f', country: 'in' } });
    await once(a, 'searching');
    b.emit('search', { profile: { gender: 'robot', country: 'XX' } }); // invalid → "not said"
    expect(await ma).toMatchObject({ gender: '', country: '' });
    expect(await mb).toMatchObject({ gender: 'f', country: 'IN' });
    await emitAck(b, 'report', { reason: 'harassment' });
    const [report] = await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json();
    expect(report).toMatchObject({ reportedGender: 'f', reportedCountry: 'IN' });
    const { days } = await (await fetch(`http://127.0.0.1:${port}/api/admin/overview`, { headers: ADMIN })).json();
    expect(days[0].byGender).toEqual({ f: 1, m: 0, x: 0, u: 1 });
  });

  describe('gender preferences', () => {
    const P = (gender: string, want = '', only = false) => ({ profile: { gender, want, only } });
    const matchedWithin = (s: Awaited<ReturnType<typeof client>>, ms: number) =>
      Promise.race([once(s, 'matched').then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

    it('prefers the wanted gender first, then relaxes to anyone', async () => {
      const { port } = await boot({ PREF_STRICT_SECONDS: '1', PREFERENCE_NEEDS_PLUS: 'false' });
      const woman = await client(port);
      woman.emit('search', P('f'));
      await once(woman, 'searching');
      const seeker = await client(port);
      const hit = once(seeker, 'matched');
      seeker.emit('search', P('m', 'f'));
      await hit; // a woman is waiting: matched at once

      const man = await client(port);
      man.emit('search', P('m'));
      await once(man, 'searching');
      const seeker2 = await client(port);
      const early = matchedWithin(seeker2, 600);
      seeker2.emit('search', P('m', 'f'));
      expect(await early).toBe(false); // only a man is waiting: not yet
      expect(await matchedWithin(seeker2, 2000)).toBe(true); // after the strict second: anyone
    });

    it('never matches a woman who chose "only" with someone else, even after the strict window', async () => {
      const { port } = await boot({ PREF_STRICT_SECONDS: '1', PREFERENCE_NEEDS_PLUS: 'false' });
      const woman = await client(port);
      woman.emit('search', P('f', 'f', true));
      await once(woman, 'searching');
      const man = await client(port);
      const m = matchedWithin(man, 2000);
      man.emit('search', P('m'));
      expect(await m).toBe(false);
      const other = await client(port);
      const w = once(woman, 'matched');
      other.emit('search', P('f'));
      await w;
    });

    it('shields a woman after a streak of men who sought out women', async () => {
      const { port } = await boot({ PREF_STRICT_SECONDS: '2', FAIR_STREAK_CAP: '1', PREFERENCE_NEEDS_PLUS: 'false' });
      const woman = await client(port);
      const m1 = await client(port);
      m1.emit('search', P('m', 'f'));
      await once(m1, 'searching');
      const first = once(woman, 'matched');
      woman.emit('search', P('f'));
      await first; // streak 1 = cap
      woman.emit('leave');
      await once(woman, 'ended');
      const m2 = await client(port);
      m2.emit('search', P('m', 'f'));
      await once(m2, 'searching');
      const shielded = matchedWithin(woman, 700);
      woman.emit('search', P('f'));
      expect(await shielded).toBe(false); // not handed straight to the next seeker
      const anyone = await client(port);
      const fair = once(anyone, 'matched');
      anyone.emit('search', P('m')); // a man with no preference is fine
      await fair;
    });
  });

  describe('safe mode', () => {
    it('hides explicit messages from a safe-mode user and ends the chat after 3', async () => {
      const { port } = await boot();
      const woman = await client(port);
      const man = await client(port);
      woman.emit('search', { profile: { gender: 'f', safe: true } });
      await once(woman, 'searching');
      const m = once(man, 'matched');
      man.emit('search', { profile: { gender: 'm' } });
      await m;
      await once(woman, 'matched').catch(() => undefined);
      expect(await emitAck(man, 'message', 'hi there')).toMatchObject({ ok: true });
      const n = once(woman, 'notice');
      expect(await emitAck(man, 'message', 'send nudes')).toEqual({ ok: false, error: 'safe_mode' });
      expect(await n).toMatchObject({ code: 'safe_hidden' });
      await emitAck(man, 'message', 'u r sexy');
      const ended = once(woman, 'ended');
      await emitAck(man, 'message', 's3xy pic bhejo');
      expect(await ended).toMatchObject({ reason: 'safe' });
    });

    it('her own explicit message turns safe mode off for that chat; "Keep it on" brings it back for good', async () => {
      const { port } = await boot();
      const woman = await client(port);
      const man = await client(port);
      woman.emit('search', { profile: { gender: 'f', safe: true } });
      await once(woman, 'searching');
      const m = once(man, 'matched');
      man.emit('search', { profile: { gender: 'm' } });
      await m;
      // Swearing at him or saying no does not switch it off.
      expect(await emitAck(woman, 'message', 'fuck off')).toMatchObject({ ok: true });
      expect(await emitAck(woman, 'message', 'no nudes')).toMatchObject({ ok: true });
      await noEvent(woman, 'safe_off', 200);
      expect(await emitAck(man, 'message', 'send nudes')).toEqual({ ok: false, error: 'safe_mode' });
      // She writes explicitly herself: off for this chat, she is told, he is not.
      const off = once(woman, 'safe_off');
      expect(await emitAck(woman, 'message', 'i am horny')).toMatchObject({ ok: true });
      await off;
      await noEvent(man, 'safe_off', 100);
      const got = once(woman, 'message');
      expect(await emitAck(man, 'message', 'send nudes')).toMatchObject({ ok: true });
      expect((await got).text).toBe('send nudes');
      // She taps "Keep it on": hidden again, and her own messages no longer switch it off in this chat.
      woman.emit('safe', true);
      await new Promise((r) => setTimeout(r, 100));
      expect(await emitAck(woman, 'message', 'wanna sext?')).toMatchObject({ ok: true });
      await noEvent(woman, 'safe_off', 200);
      expect(await emitAck(man, 'message', 'show boobs')).toEqual({ ok: false, error: 'safe_mode' });
    });

    it('delivers the same message when safe mode is off, and puts women\'s reports first', async () => {
      const { port } = await boot();
      const a = await client(port);
      const b = await client(port);
      a.emit('search', { profile: { gender: 'f' } });
      await once(a, 'searching');
      const got = once(a, 'message');
      b.emit('search', {});
      await once(b, 'matched');
      expect(await emitAck(b, 'message', 'you are sexy')).toMatchObject({ ok: true });
      await got;
      await emitAck(a, 'report', { reason: 'harassment' });
      const [report] = await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json();
      expect(report.priority).toBe('high');
    });
  });

  describe('accounts and Plus', () => {
    const signIn = async (port: number, name: string) =>
      (await (await fetch(`http://127.0.0.1:${port}/api/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) })).json()) as { account: string; plus: boolean };

    it('lets women (and anyone wanting men) choose for free; meeting women needs Plus', async () => {
      const { port } = await boot({ AUTH_DEV_LOGIN: 'true', PLUS_FREE_WITH_ACCOUNT: 'false' });
      const woman = await client(port);
      const ok = once(woman, 'searching');
      woman.emit('search', { profile: { gender: 'f', want: 'f' } });
      await ok;
      const man = await client(port);
      const no = once(man, 'search_rejected');
      man.emit('search', { profile: { gender: 'm', want: 'f' } });
      expect(await no).toMatchObject({ code: 'plus' });
      // signed in but without Plus: still refused; anyone (no preference) is always fine
      const { account, plus } = await signIn(port, 'bob');
      expect(plus).toBe(false);
      const no2 = once(man, 'search_rejected');
      man.emit('search', { profile: { gender: 'm', want: 'f' }, account });
      expect(await no2).toMatchObject({ code: 'plus' });
      // "meet men" is free for everyone
      const men = await client(port);
      const free = once(men, 'searching');
      men.emit('search', { profile: { gender: 'm', want: 'm' } });
      await free;
      const anyone = once(man, 'matched');
      man.emit('search', { profile: { gender: 'm' }, account });
      await anyone.catch(() => undefined);
    });

    it('gives Plus to signed-in users during the free beta, and deletes the account on request', async () => {
      const { port } = await boot({ AUTH_DEV_LOGIN: 'true' });
      const { account, plus } = await signIn(port, 'carol');
      expect(plus).toBe(true);
      const man = await client(port);
      const ok = once(man, 'searching');
      man.emit('search', { profile: { gender: 'm', want: 'f' }, account });
      await ok;
      const me = `http://127.0.0.1:${port}/api/me`;
      expect((await fetch(me, { headers: { 'x-account': account } })).status).toBe(200);
      expect((await fetch(me, { method: 'DELETE', headers: { 'x-account': account } })).status).toBe(200);
      expect((await fetch(me, { headers: { 'x-account': account } })).status).toBe(401);
      expect((await fetch(me, { headers: { 'x-account': 'forged.token' } })).status).toBe(401);
    });

    it('has no dev sign-in unless switched on, and no Google sign-in without a client id', async () => {
      const { port } = await boot();
      const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await post('/api/auth/dev', { name: 'x' })).status).toBe(404);
      expect((await post('/api/auth/google', { credential: 'x' })).status).toBe(404);
    });
  });

  it('refuses a note with an under-18 age or contact details, before searching', async () => {
    const { port } = await boot();
    const a = await client(port);
    const r1 = once(a, 'search_rejected');
    a.emit('search', { note: 'girl 16 here' });
    expect(await r1).toMatchObject({ code: 'note', reason: 'minor' });
    const r2 = once(a, 'search_rejected');
    a.emit('search', { note: 'add me on insta' });
    expect(await r2).toMatchObject({ code: 'note', reason: 'contact' });
    // without a note the same user searches normally
    const ok = once(a, 'searching');
    a.emit('search', {});
    await ok;
  });

  it('prefers people with shared interests', async () => {
    const { port } = await boot();
    const music1 = await client(port);
    const random = await client(port);
    const music2 = await client(port);

    music1.emit('search', { interests: ['Music', 'cats'] });
    await once(music1, 'searching');
    random.emit('search', {});
    await once(random, 'searching');
    // music1 is waiting for interest matches only, so `random` must still be waiting.
    await noEvent(random, 'matched', 200);

    const m = once(music2, 'matched');
    music2.emit('search', { interests: ['music'] });
    expect((await m).interests).toEqual(['music']);
  });

  it('falls back to random matching after the interest timeout', async () => {
    const { port } = await boot({ INTEREST_FALLBACK_SECONDS: '1' });
    const a = await client(port);
    const b = await client(port);
    a.emit('search', { interests: ['very-rare-topic'] });
    await once(a, 'searching');
    b.emit('search', {});
    const m = await once(b, 'matched', 3000);
    expect(m.interests).toEqual([]);
  });

  it('passes delivery receipts to the sender (received, never read), and caps them', async () => {
    const { port } = await boot();
    const { a, b } = await pair(port);
    const got = once(b, 'message');
    const { ts } = await emitAck(a, 'message', 'hi');
    expect((await got).ts).toBe(ts);
    const receipt = once(a, 'delivered');
    b.emit('delivered', ts);
    expect(await receipt).toEqual({ ts });
    // Junk is ignored, and a flood is cut off.
    b.emit('delivered', 'nope');
    let n = 0;
    a.on('delivered', () => n++);
    for (let i = 0; i < 100; i++) b.emit('delivered', i);
    await sleep(500);
    expect(n).toBe(59); // 60 per 10 s, and the real receipt above was the first
  });

  it('tells the partner when someone skips or disconnects', async () => {
    // With no grace period, a dropped connection ends the chat at once (see "coming back" below).
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '0' });
    const { a, b } = await pair(port);
    const ended = once(b, 'ended');
    a.emit('leave');
    expect(await ended).toEqual({ by: 'stranger', reason: 'skip' });

    const p2 = await pair(port);
    const ended2 = once(p2.b, 'ended');
    p2.a.close();
    expect(await ended2).toEqual({ by: 'stranger', reason: 'disconnect' });
  });

  it('refuses messages when not in a chat', async () => {
    const { port } = await boot();
    const a = await client(port);
    expect(await emitAck(a, 'message', 'hi')).toEqual({ ok: false, error: 'not_connected' });
  });

  it('filters spam links early in a chat, malformed payloads and floods', async () => {
    const { port } = await boot({ MESSAGE_RATE_LIMIT: '3' });
    const { a } = await pair(port);
    expect(await emitAck(a, 'message', 'join discord.gg/abc')).toEqual({ ok: false, error: 'link' });
    expect(await emitAck(a, 'message', { evil: true })).toEqual({ ok: false, error: 'empty' });
    expect(await emitAck(a, 'message', 'x'.repeat(1001))).toEqual({ ok: false, error: 'too_long' });
    // the three rejected messages above used up the burst
    expect(await emitAck(a, 'message', 'hi')).toEqual({ ok: false, error: 'rate_limited' });
  });

  it('blocks a user repeating the same message', async () => {
    const { port } = await boot();
    const { a } = await pair(port);
    expect((await emitAck(a, 'message', 'buy now')).ok).toBe(true);
    expect((await emitAck(a, 'message', 'BUY NOW')).ok).toBe(true);
    expect(await emitAck(a, 'message', 'buy now')).toEqual({ ok: false, error: 'duplicate' });
  });

  it('works across two app instances sharing Redis (horizontal scaling)', async () => {
    const s1 = await boot();
    const s2 = await boot();
    const { a, b } = await pair(s1.port, s2.port);
    const got = once(a, 'message');
    await emitAck(b, 'message', 'hello from instance 2');
    expect((await got).text).toBe('hello from instance 2');
    const ended = once(a, 'ended');
    b.emit('leave');
    expect((await ended).by).toBe('stranger');
  });
});

describe('coming back after a dropped connection', () => {
  // Phones freeze background tabs, which drops the connection. The chat is kept for a grace period,
  // and the same tab (same device, holding its resume token) takes its seat back.
  async function dropAndPrepare(port: number) {
    const { a, b } = await pair(port);
    const token = (await a.seat).token;
    expect(token).toBeTruthy();
    return { a, b, token };
  }

  it('keeps the chat, tells the stranger, and replays what was missed', async () => {
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '2' });
    const { a, b, token } = await dropAndPrepare(port);
    const first = once(b, 'message');
    expect((await emitAck(a, 'message', 'before the drop')).ok).toBe(true);
    const since = (await first).ts as number;

    const away = once(b, 'partner_away');
    a.close();
    expect(await away).toEqual({ seconds: 2 });
    // The stranger keeps typing while a is gone: delivered on return.
    expect((await emitAck(b, 'message', 'are you there?')).ok).toBe(true);

    const back = once(b, 'partner_back');
    const a2 = await client(port, a.ip, a.device, { resume: token, since });
    const seat = await a2.seat;
    expect(seat.resumed).toBe(true);
    expect(seat.chat!.lines.map((l) => [l.mine, l.text])).toEqual([[false, 'are you there?']]);
    await back;

    // Same chat, both ways.
    const toB = once(b, 'message');
    expect((await emitAck(a2, 'message', 'back now')).ok).toBe(true);
    expect((await toB).text).toBe('back now');
    const toA = once(a2, 'message');
    b.emit('message', 'welcome back');
    expect((await toA).text).toBe('welcome back');
    // The old connection's grace timer must not end the chat later.
    await noEvent(b, 'ended', 2500);
  });

  it('answers a liveness check (a page back from the background tests its connection)', async () => {
    const { port } = await boot();
    const a = await client(port);
    expect(await new Promise((r) => a.emit('alive', r))).toEqual({ ok: true });
  });

  it('a full reload (no "since") gets the whole chat back, both sides', async () => {
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '2' });
    const { a, b, token } = await dropAndPrepare(port);
    const got = once(b, 'message');
    await emitAck(a, 'message', 'mine');
    await got;
    const got2 = once(a, 'message');
    b.emit('message', 'theirs');
    await got2;
    a.close();
    const a2 = await client(port, a.ip, a.device, { resume: token });
    const seat = await a2.seat;
    expect(seat.chat!.lines.map((l) => [l.mine, l.text])).toEqual([[true, 'mine'], [false, 'theirs']]);
  });

  it('ends the chat as a disconnect when the tab does not come back in time', async () => {
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '1' });
    const { a, b, token } = await dropAndPrepare(port);
    const ended = once(b, 'ended', 4000);
    a.close();
    expect(await ended).toEqual({ by: 'stranger', reason: 'disconnect' });
    // Too late: a fresh seat, not the old chat.
    const a2 = await client(port, a.ip, a.device, { resume: token });
    expect((await a2.seat).resumed).toBe(false);
    // And b can find someone new right away.
    const mb = once(b, 'searching');
    b.emit('search', {});
    await mb;
  });

  it('takes the seat from an old connection that still looks alive', async () => {
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '2' });
    const { a, b, token } = await dropAndPrepare(port);
    const replaced = once(a, 'replaced');
    const gone = once(a, 'disconnect');
    const a2 = await client(port, a.ip, a.device, { resume: token });
    expect((await a2.seat).resumed).toBe(true);
    await replaced;
    await gone;
    // The old connection closing is not the chat ending.
    await noEvent(b, 'ended', 500);
    const toB = once(b, 'message');
    expect((await emitAck(a2, 'message', 'still here')).ok).toBe(true);
    expect((await toB).text).toBe('still here');
  });

  it('tells the returning tab when the stranger left while it was away', async () => {
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '2' });
    const { a, b, token } = await dropAndPrepare(port);
    const away = once(b, 'partner_away');
    a.close();
    await away;
    b.emit('leave');
    await once(b, 'ended');
    const a2 = await client(port, a.ip, a.device, { resume: token });
    expect((await a2.seat).resumed).toBe(false);
    // The seat still works for a new search.
    const s = once(a2, 'searching');
    a2.emit('search', {});
    await s;
  });

  it('refuses a resume token from another device, or a forged one', async () => {
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '2' });
    const { a, token } = await dropAndPrepare(port);
    a.close();
    const other = await client(port, a.ip, undefined, { resume: token }); // same network, different browser
    expect((await other.seat).resumed).toBe(false);
    // Flip one character of the signature (not the last one: its low bits are only base64 padding).
    const i = token.lastIndexOf('.') + 5;
    const tampered = token.slice(0, i) + (token[i] === 'A' ? 'B' : 'A') + token.slice(i + 1);
    const forged = await client(port, a.ip, a.device, { resume: tampered });
    expect((await forged.seat).resumed).toBe(false);
  });

  it('works across instances: the tab can come back on another server', async () => {
    const s1 = await boot({ RECONNECT_GRACE_SECONDS: '2' });
    const s2 = await boot({ RECONNECT_GRACE_SECONDS: '2' });
    const { a, b } = await pair(s1.port, s2.port);
    const token = (await a.seat).token;
    const away = once(b, 'partner_away');
    a.close();
    await away;
    const back = once(b, 'partner_back');
    const a2 = await client(s2.port, a.ip, a.device, { resume: token });
    expect((await a2.seat).resumed).toBe(true);
    await back;
    const toA = once(a2, 'message');
    b.emit('message', 'hello across');
    expect((await toA).text).toBe('hello across');
    // s1's grace timer for the old connection must leave the chat alone.
    await noEvent(b, 'ended', 2500);
  });
});

describe('private rooms', () => {
  // A secret link for one chat with one person. Same pass, filters and reports as random chat.
  // A room is its id (in the link) plus a 6-digit PIN the creator passes on separately.
  type Room = { id: string; pin: string };
  async function createRoom(c: TestClient): Promise<Room> {
    const room = once<Room>(c, 'room');
    c.emit('room_create');
    const r = await room;
    expect(r.id).toMatch(/^[A-Za-z0-9_-]{22}$/); // 128 random bits
    expect(r.pin).toMatch(/^\d{6}$/);
    return r;
  }
  async function joinRoom(c: TestClient, room: Room) {
    const m = once(c, 'matched');
    c.emit('room_join', room);
    return m;
  }
  const wrongPin = (room: Room) => ({ id: room.id, pin: room.pin === '000000' ? '111111' : '000000' });

  it('creator waits, friend joins, they chat; the room is gone after the chat', async () => {
    const { port } = await boot();
    const a = await client(port);
    const b = await client(port);
    const id = await createRoom(a);
    const ma = once(a, 'matched');
    const mb = await joinRoom(b, id);
    expect(mb).toMatchObject({ room: true, interests: [] });
    expect(await ma).toMatchObject({ room: true });
    const got = once(b, 'message');
    expect((await emitAck(a, 'message', 'hey it is me')).ok).toBe(true);
    expect((await got).text).toBe('hey it is me');
    const ended = once(b, 'ended');
    a.emit('leave');
    expect(await ended).toEqual({ by: 'stranger', reason: 'skip' });
    // One room, one chat: the link no longer works.
    const c = await client(port);
    const err = once(c, 'room_error');
    c.emit('room_join', id);
    expect(await err).toEqual({ code: 'gone' });
  });

  it('a third person cannot get in', async () => {
    const { port } = await boot();
    const [a, b, c] = [await client(port), await client(port), await client(port)];
    const id = await createRoom(a);
    await joinRoom(b, id);
    const err = once(c, 'room_error');
    c.emit('room_join', id);
    expect(await err).toEqual({ code: 'full' });
  });

  it('survives the creator leaving to share the link: whoever comes first waits', async () => {
    const { port } = await boot();
    const a = await client(port);
    const id = await createRoom(a);
    a.close(); // switched to WhatsApp: the connection dropped
    await sleep(100);
    const b = await client(port);
    const waiting = once(b, 'room');
    b.emit('room_join', id);
    expect(await waiting).toEqual({ id: id.id }); // the friend now waits (and is not told the PIN)
    const a2 = await client(port, a.ip, a.device); // the creator comes back
    const mb = once(b, 'matched');
    await joinRoom(a2, id);
    await mb;
  });

  it('either person can cancel before the chat starts; the link then stops working', async () => {
    const { port } = await boot();
    const a = await client(port);
    const id = await createRoom(a);
    a.emit('room_cancel');
    await sleep(100);
    const b = await client(port);
    const err = once(b, 'room_error');
    b.emit('room_join', id);
    expect(await err).toEqual({ code: 'gone' });
  });

  it('the same browser in a second tab takes the waiting spot instead of chatting with itself', async () => {
    const { port } = await boot();
    const a = await client(port);
    const id = await createRoom(a);
    const tab2 = await client(port, a.ip, a.device);
    const waiting = once(tab2, 'room');
    tab2.emit('room_join', id);
    await waiting;
    await noEvent(a, 'matched', 300);
    const b = await client(port);
    const m2 = once(tab2, 'matched');
    await joinRoom(b, id);
    await m2;
  });

  it('refuses bad ids, limits room creation, and searching leaves the room', async () => {
    const { port } = await boot({ ROOMS_PER_HOUR_PER_DEVICE: '2' });
    const a = await client(port);
    for (const bad of ['short', 42, { id: 'x' }, 'A'.repeat(22), { id: 'A'.repeat(22), pin: '123456' }]) {
      const err = once(a, 'room_error');
      a.emit('room_join', bad);
      expect(await err).toEqual({ code: 'gone' });
    }
    const first = await createRoom(a);
    await createRoom(a);
    const err = once(a, 'room_error');
    a.emit('room_create');
    const refused = await err;
    expect(refused.code).toBe('slow_down');
    expect(refused.retryIn).toBeGreaterThan(0); // the screen says when the next one is possible
    expect(refused.retryIn).toBeLessThanOrEqual(3600);
    // Starting a random search: no longer waiting in a room.
    a.emit('search', {});
    await once(a, 'searching');
    const b = await client(port);
    const waiting = once(b, 'room');
    b.emit('room_join', first);
    await waiting; // b waits alone: a is not pulled into the room
    await noEvent(a, 'matched', 300);
  });

  it('a private chat cancelled before anyone joined does not count toward the limit', async () => {
    const { port } = await boot({ ROOMS_PER_HOUR_PER_DEVICE: '2' });
    const a = await client(port);
    for (let i = 0; i < 4; i++) {
      await createRoom(a);
      a.emit('room_cancel');
      await new Promise((r) => setTimeout(r, 50));
    }
    await createRoom(a); // still allowed after 4 cancelled ones
    await createRoom(a);
    const err = once(a, 'room_error');
    a.emit('room_create');
    expect((await err).code).toBe('slow_down');
    // A friend cancelling their wait on someone else's link gives the creator nothing back.
    const b = await client(port);
    const c = await client(port);
    const id = await createRoom(b);
    await new Promise((r) => setTimeout(r, 50));
    const left = once(b, 'idle').catch(() => undefined);
    b.emit('room_cancel');
    void left;
    const waiting = once(c, 'room_error');
    c.emit('room_join', { id, pin: '000000' });
    expect((await waiting).code).toBe('gone'); // cancelled = closed
  });

  it('two people kept apart after a report cannot meet through a room, and a report closes the room', async () => {
    const { port } = await boot();
    const { a, b } = await pair(port);
    expect((await emitAck(b, 'report', { reason: 'harassment' })).ok).toBe(true);
    const id = await createRoom(b);
    const err = once(a, 'room_error');
    a.emit('room_join', id);
    expect(await err).toEqual({ code: 'blocked' });
    // Someone reported in the last day cannot open private chats (random chat still works).
    const notNow = once(a, 'room_error');
    a.emit('room_create');
    expect(await notNow).toEqual({ code: 'not_now' });

    // A report inside a room ends the chat and deletes the room.
    const c = await client(port);
    const d = await client(port);
    const id2 = await createRoom(c);
    await joinRoom(d, id2);
    expect((await emitAck(d, 'report', { reason: 'spam' })).ok).toBe(true);
    // Moderators see it came from a private chat, and look at it first.
    const reports = (await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json()) as Array<{ reason: string; privateChat?: boolean; priority: string }>;
    expect(reports.find((r) => r.reason === 'spam')).toMatchObject({ privateChat: true, priority: 'high' });
    expect(reports.find((r) => r.reason === 'harassment')?.privateChat).toBeUndefined();
    const e = await client(port);
    const gone = once(e, 'room_error');
    e.emit('room_join', id2);
    expect(await gone).toEqual({ code: 'gone' });
  });

  it('safe mode protects private chats too, and can be switched on mid-chat', async () => {
    const { port } = await boot();
    const a = await client(port);
    const room = once<Room>(a, 'room');
    a.emit('room_create', { safe: true });
    const r = await room;
    const b = await client(port);
    await joinRoom(b, r);
    expect(await emitAck(b, 'message', 'chut kesi hai')).toEqual({ ok: false, error: 'safe_mode' });
    // The other way round: b has it off, then turns it on.
    expect(await emitAck(a, 'message', 'u r sexy')).toMatchObject({ ok: true });
    b.emit('safe', true);
    await sleep(100);
    expect(await emitAck(a, 'message', 'u r sexy')).toEqual({ ok: false, error: 'safe_mode' });
  });

  it('a private chat is still private after the phone reloads', async () => {
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '2' });
    const a = await client(port);
    const r = await createRoom(a);
    const b = await client(port);
    await joinRoom(b, r);
    const { token } = await a.seat;
    a.close();
    const a2 = await client(port, a.ip, a.device, { resume: token });
    expect((await a2.seat).chat).toMatchObject({ room: true });
  });

  it('one of the two, back in a new tab after a drop, gets their seat back (a third person does not)', async () => {
    const { port } = await boot({ RECONNECT_GRACE_SECONDS: '5' });
    const a = await client(port);
    const r = await createRoom(a);
    const b = await client(port);
    await joinRoom(b, r);
    const away = once(a, 'partner_away');
    b.close(); // the phone dropped the connection
    await away;
    // A new tab of the same browser opens the link again.
    const tab = await client(port, b.ip, b.device);
    const err = once<{ code: string; token: string }>(tab, 'room_error');
    tab.emit('room_join', r);
    const { code, token } = await err;
    expect(code).toBe('rejoin');
    const back = once(a, 'partner_back');
    const b2 = await client(port, b.ip, b.device, { resume: token });
    expect((await b2.seat)).toMatchObject({ resumed: true, chat: { room: true } });
    await back;
    const got = once(a, 'message');
    await emitAck(b2, 'message', 'back again');
    expect((await got).text).toBe('back again');
    // Someone else with the link and PIN is still turned away.
    const c = await client(port);
    const full = once(c, 'room_error');
    c.emit('room_join', r);
    expect(await full).toEqual({ code: 'full' });
  });

  it('the link alone is not enough: a wrong PIN is refused, and too many close the room', async () => {
    const { port } = await boot({ ROOM_PIN_TRIES: '4' });
    const a = await client(port);
    const room = await createRoom(a);
    const b = await client(port);
    for (const left of [3, 2]) {
      const err = once(b, 'room_error');
      b.emit('room_join', wrongPin(room));
      expect(await err).toEqual({ code: 'bad_pin', triesLeft: left });
    }
    const err = once(b, 'room_error');
    b.emit('room_join', { id: room.id }); // no PIN at all counts as wrong
    expect(await err).toEqual({ code: 'bad_pin', triesLeft: 1 });
    // The last wrong try closes the room, and the creator is told.
    const told = once(a, 'room_error');
    const locked = once(b, 'room_error');
    b.emit('room_join', wrongPin(room));
    expect(await locked).toEqual({ code: 'too_many' });
    expect(await told).toEqual({ code: 'locked' });
    // Even the right PIN no longer works.
    const c = await client(port);
    const gone = once(c, 'room_error');
    c.emit('room_join', room);
    expect(await gone).toEqual({ code: 'gone' });
  });

  it('the PIN is not kept in Redis in plain text', async () => {
    const { port } = await boot();
    const a = await client(port);
    const room = await createRoom(a);
    const r = new Redis(redisUrl());
    const stored = await r.hgetall(`test:room:${room.id}`);
    await r.quit();
    expect(stored.pin).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain(room.pin);
  });

  it('limits how many rooms one browser makes in a day, and how many wrong PINs it tries', async () => {
    const { port } = await boot({ ROOMS_PER_DAY_PER_DEVICE: '1', ROOM_BAD_PINS_PER_HOUR_PER_DEVICE: '2' });
    const a = await client(port);
    const room = await createRoom(a);
    const err = once(a, 'room_error');
    a.emit('room_create');
    const day = await err;
    expect(day.code).toBe('slow_down');
    expect(day.retryIn).toBeLessThanOrEqual(86400); // the day limit: the wait is up to a day
    const b = await client(port);
    for (let i = 0; i < 2; i++) {
      const e = once(b, 'room_error');
      b.emit('room_join', wrongPin(room));
      expect((await e).code).toBe('bad_pin');
    }
    const slow = once(b, 'room_error');
    b.emit('room_join', room);
    const pinSlow = await slow;
    expect(pinSlow.code).toBe('pin_slow'); // its own message: "too many wrong PINs"
    expect(pinSlow.retryIn).toBeLessThanOrEqual(3600);
  });

  it('the creator coming back many times (phone reconnects) never hits a limit', async () => {
    const { port } = await boot({ ROOM_BAD_PINS_PER_HOUR_PER_DEVICE: '2' });
    const a = await client(port);
    const room = await createRoom(a);
    for (let i = 0; i < 25; i++) {
      const back = once(a, 'room');
      a.emit('room_join', room);
      expect(await back).toEqual({ id: room.id });
    }
    const b = await client(port);
    const m = once(a, 'matched');
    await joinRoom(b, room);
    await m;
  });

  it('a friend joining goes straight into the chat (no waiting screen first)', async () => {
    const { port } = await boot();
    const a = await client(port);
    const room = await createRoom(a);
    const b = await client(port);
    let sawRoom = false;
    b.on('room', () => { sawRoom = true; });
    await joinRoom(b, room);
    await sleep(100);
    expect(sawRoom).toBe(false);
  });

  it('a ban closes the private chat link the banned person was waiting on', async () => {
    const { port } = await boot();
    const a = await client(port);
    const room = await createRoom(a);
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/bans`, {
      method: 'POST',
      headers: { ...ADMIN, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'device', id: deviceId(a.device), minutes: 60, reason: 'test' }),
    });
    expect(res.ok).toBe(true);
    await sleep(100);
    const b = await client(port);
    const gone = once(b, 'room_error');
    b.emit('room_join', room);
    expect(await gone).toEqual({ code: 'gone' });
  });
});

describe('safety', () => {
  it('a message saying the sender is under 18 is not delivered, ends the chat and is reported', async () => {
    const { port } = await boot();
    const { a, b } = await pair(port);
    await emitAck(a, 'message', 'hi');
    const ended = once(b, 'ended');
    expect(await emitAck(a, 'message', 'i am 15 btw')).toEqual({ ok: false, error: 'minor' });
    await noEvent(b, 'message', 100).catch(() => undefined);
    expect(await ended).toEqual({ by: 'stranger', reason: 'skip' });
    const reports = (await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json()) as Array<{ reason: string; priority: string; source: string }>;
    expect(reports[0]).toMatchObject({ reason: 'underage', priority: 'high', source: 'filter' });
  });

  it('a report ends the chat, stores evidence, and blocks re-matching the pair', async () => {
    const { port } = await boot();
    const { a, b } = await pair(port);
    await emitAck(a, 'message', 'something nasty');
    const endedForA = once(a, 'ended');
    expect(await emitAck(b, 'report', { reason: 'harassment' })).toEqual({ ok: true });
    // the reported user is not told they were reported
    expect(await endedForA).toEqual({ by: 'stranger', reason: 'skip' });
    expect(await emitAck(b, 'report', { reason: 'harassment' })).toMatchObject({ ok: false });

    const reports = await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      reason: 'harassment',
      distinctReporters24h: 1,
      autoAction: 'pair blocked 24h',
      reportedDevice: deviceId(a.device),
    });
    expect(reports[0].transcript).toEqual([expect.objectContaining({ by: 'reported', text: 'something nasty' })]);

    // the same two people are never matched again
    a.emit('search', {});
    await once(a, 'searching');
    b.emit('search', {});
    await once(b, 'searching');
    await noEvent(a, 'matched');
  });

  it('can report the previous chat after the stranger left', async () => {
    const { port } = await boot();
    const { a, b } = await pair(port);
    const ended = once(b, 'ended');
    a.emit('leave');
    await ended;
    expect(await emitAck(b, 'report', { reason: 'spam', target: 'previous' })).toEqual({ ok: true });
  });

  it('escalates to a device cooldown when several different people report the same user', async () => {
    const { port } = await boot();
    const offenderIp = nextIp();
    let offenderDevice: string | undefined;
    let offenderBanned: Promise<unknown> | undefined;
    for (let i = 0; i < 2; i++) {
      const offender = await client(port, offenderIp, offenderDevice);
      offenderDevice = offender.device;
      const victim = await client(port);
      const m = once(offender, 'matched');
      offender.emit('search', {});
      await once(offender, 'searching');
      victim.emit('search', {});
      await m;
      if (i === 1) offenderBanned = once(offender, 'banned');
      expect(await emitAck(victim, 'report', { reason: 'spam' })).toEqual({ ok: true });
    }
    expect(await offenderBanned).toMatchObject({ reason: 'Reported (spam)' });
    // that browser gets no new session while the cooldown runs...
    await expect(getSession(port, offenderIp, offenderDevice)).rejects.toMatchObject({ status: 403 });
    // ...but other people on the same (shared) IP are not punished for a non-severe report
    expect((await getSession(port, offenderIp)).pass).toBeTruthy();
  });

  it('severe reports from a person also put a short ban on the IP', async () => {
    const s = await boot();
    const { a, b } = await pair(s.port);
    expect((await emitAck(b, 'report', { reason: 'illegal' })).ok).toBe(true);
    await sleep(150);
    const bans = await (await fetch(`http://127.0.0.1:${s.port}/api/admin/bans`, { headers: ADMIN })).json();
    expect(bans.map((x: { kind: string }) => x.kind).sort()).toEqual(['device', 'ip']);
    await expect(getSession(s.port, a.ip)).rejects.toMatchObject({ status: 403 });
  });

  it('automatic flags ban only the browser, never the shared IP (no one can get a carrier IP blocked)', async () => {
    const s = await boot();
    s.filter.setBlockedTerms(['!forbiddenword']);
    const { a } = await pair(s.port);
    await emitAck(a, 'message', 'forbiddenword');
    const p2 = await pair(s.port);
    await emitAck(p2.a, 'message', 'i am 15');
    await sleep(150);
    const bans = await (await fetch(`http://127.0.0.1:${s.port}/api/admin/bans`, { headers: ADMIN })).json();
    expect(bans.map((x: { kind: string }) => x.kind)).toEqual(['device', 'device']);
  });

  it('does not close a chat while one side is only reading', async () => {
    const { port } = await boot({ CHAT_IDLE_TIMEOUT_SECONDS: '1', SWEEP_INTERVAL_MS: '100' });
    const { a, b } = await pair(port);
    const endedEarly = noEvent(b, 'ended', 1800);
    for (let i = 0; i < 6; i++) {
      await emitAck(a, 'message', `line ${i}`);
      await sleep(300);
    }
    await endedEarly;
    // once both go quiet, the chat is closed
    expect(await once(b, 'ended', 3000)).toMatchObject({ reason: 'idle' });
  });

  it('auto-flags blocked terms and ends the chat', async () => {
    const s = await boot();
    s.filter.setBlockedTerms(['!forbiddenword', 'spammy\\.site']);
    const { a, b } = await pair(s.port);
    const ended = once(b, 'ended');
    expect(await emitAck(a, 'message', 'this has a ForbiddenWord in it')).toEqual({ ok: false, error: 'blocked_term' });
    await ended;
    await sleep(100);
    const reports = await (await fetch(`http://127.0.0.1:${s.port}/api/admin/reports`, { headers: ADMIN })).json();
    expect(reports[0]).toMatchObject({ source: 'filter', priority: 'high', reason: 'illegal', autoAction: 'device cooldown 60m' /* no IP ban for automatic flags */ });

    // non-severe terms are filed as spam without a cooldown
    const p2 = await pair(s.port);
    expect(await emitAck(p2.a, 'message', 'visit spammy.site')).toMatchObject({ ok: false, error: 'blocked_term' });
    await sleep(150);
    const all = await (await fetch(`http://127.0.0.1:${s.port}/api/admin/reports`, { headers: ADMIN })).json();
    expect(all.find((r: { reason: string }) => r.reason === 'spam')).toMatchObject({ autoAction: 'pair blocked 24h' });
  });
});

describe('admin api', () => {
  it('requires the token', async () => {
    const { port } = await boot();
    expect((await fetch(`http://127.0.0.1:${port}/api/admin/overview`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/api/admin/overview`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const ok = await fetch(`http://127.0.0.1:${port}/api/admin/overview`, { headers: ADMIN });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ days: expect.any(Array) });
  });

  it('locks out an IP after too many wrong tokens', async () => {
    const { port } = await boot();
    const url = `http://127.0.0.1:${port}/api/admin/overview`;
    for (let i = 0; i < 20; i++) {
      expect((await fetch(url, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    }
    // even the right token is refused now
    expect((await fetch(url, { headers: ADMIN })).status).toBe(429);
  });

  it('refuses a short admin token from anywhere but this machine', async () => {
    const { port } = await boot({ ADMIN_TOKEN: 'short-token' });
    const url = `http://127.0.0.1:${port}/api/admin/overview`;
    const auth = { authorization: 'Bearer short-token' };
    expect((await fetch(url, { headers: auth })).status).toBe(200);
    expect((await fetch(url, { headers: { ...auth, 'x-forwarded-for': '1.2.3.4' } })).status).toBe(403);
  });

  it('is disabled entirely without ADMIN_TOKEN', async () => {
    const { port } = await boot({ ADMIN_TOKEN: '' });
    expect((await fetch(`http://127.0.0.1:${port}/api/admin/overview`, { headers: ADMIN })).status).toBe(404);
  });

  it('bans from a report kick the user out live, and can be lifted', async () => {
    const { port } = await boot();
    const { a, b } = await pair(port);
    await emitAck(b, 'report', { reason: 'hate' });
    const [report] = await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json();

    const banned = once(a, 'banned');
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/reports/${report.id}/resolve`, {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ action: 'ban', minutes: 60 }),
    });
    expect((await res.json()).status).toBe('actioned');
    await banned;

    const bans = await (await fetch(`http://127.0.0.1:${port}/api/admin/bans`, { headers: ADMIN })).json();
    expect(bans).toEqual([expect.objectContaining({ kind: 'device', id: deviceId(a.device) })]);
    await fetch(`http://127.0.0.1:${port}/api/admin/bans/device/${bans[0].id}`, { method: 'DELETE', headers: ADMIN });
    expect(await (await fetch(`http://127.0.0.1:${port}/api/admin/bans`, { headers: ADMIN })).json()).toHaveLength(0);
    expect(await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json()).toHaveLength(0);
  });

  it('links bans to their report, and can unblock a pair', async () => {
    const { port } = await boot();
    const base = `http://127.0.0.1:${port}/api/admin`;
    const { a, b } = await pair(port);
    await emitAck(b, 'report', { reason: 'underage' });
    const [report] = await (await fetch(`${base}/reports`, { headers: ADMIN })).json();
    expect(report.pairBlocked).toBe(true);
    const bans = await (await fetch(`${base}/bans`, { headers: ADMIN })).json();
    expect(bans).toHaveLength(2);
    for (const ban of bans) expect(ban.reportId).toBe(report.id);
    const overview = await (await fetch(`${base}/overview`, { headers: ADMIN })).json();
    expect(overview).toMatchObject({ activeBans: 2, openAppeals: 0 });

    expect(await (await fetch(`${base}/reports/${report.id}/unblock-pair`, { method: 'POST', headers: ADMIN })).json()).toEqual({ removed: true });
    expect((await (await fetch(`${base}/reports/${report.id}`, { headers: ADMIN })).json()).pairBlocked).toBe(false);
    void a;
  });
});

describe('appeals', () => {
  const appeal = (port: number, ip: string, device: string, text = 'I did nothing wrong') =>
    fetch(`http://127.0.0.1:${port}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, 'x-device-token': device },
      body: JSON.stringify({ text, kind: 'appeal' }),
    });

  it('are linked to the ban and report automatically, once per ban', async () => {
    const { port } = await boot();
    const base = `http://127.0.0.1:${port}/api/admin`;
    const { a, b } = await pair(port);
    await emitAck(a, 'message', 'bad words');
    await emitAck(b, 'report', { reason: 'underage', details: 'says 15' });

    const res = await appeal(port, a.ip, a.device);
    expect(await res.json()).toEqual({ ok: true, appeal: true });
    expect((await appeal(port, a.ip, a.device, 'again')).status).toBe(409);

    const appeals = await (await fetch(`${base}/appeals`, { headers: ADMIN })).json();
    expect(appeals).toHaveLength(1);
    expect(appeals[0]).toMatchObject({
      text: 'I did nothing wrong',
      banActive: true,
      ban: { kind: 'device', id: deviceId(a.device) },
      report: { reason: 'underage', details: 'says 15', transcript: [expect.objectContaining({ text: 'bad words' })] },
    });
    // ...and the report shows the appeal
    const [report] = await (await fetch(`${base}/reports`, { headers: ADMIN })).json();
    expect(report.appeals).toEqual([expect.objectContaining({ text: 'I did nothing wrong' })]);
    // not mixed into general feedback
    expect(await (await fetch(`${base}/feedback`, { headers: ADMIN })).json()).toHaveLength(0);
  });

  it('accepting lifts the bans and closes the report, but keeps the pair block and the history', async () => {
    const { port } = await boot();
    const base = `http://127.0.0.1:${port}/api/admin`;
    const { a, b } = await pair(port);
    await emitAck(b, 'report', { reason: 'illegal' });
    await appeal(port, a.ip, a.device);
    const [ap] = await (await fetch(`${base}/appeals`, { headers: ADMIN })).json();
    const done = await (await fetch(`${base}/appeals/${ap.id}/resolve`, { method: 'POST', headers: ADMIN, body: JSON.stringify({ action: 'accept' }) })).json();
    expect(done.status).toBe('accepted');
    expect(await (await fetch(`${base}/bans`, { headers: ADMIN })).json()).toHaveLength(0);
    expect(await (await fetch(`${base}/reports`, { headers: ADMIN })).json()).toHaveLength(0);
    expect(await (await fetch(`${base}/appeals`, { headers: ADMIN })).json()).toHaveLength(0);
    // the reporter is still never matched with that person (24h)
    a.emit('search', {});
    await once(a, 'searching');
    b.emit('search', {});
    await once(b, 'searching');
    await noEvent(a, 'matched');
    // ...and a later report against the same device shows this one, with its outcome.
    // (b stops searching first: a and b can share a queue timestamp, so c could otherwise get b.)
    b.emit('cancel');
    await once(b, 'idle').catch(() => undefined);
    const c = await client(port);
    const m = once(a, 'matched');
    c.emit('search', {});
    await m;
    await emitAck(c, 'report', { reason: 'spam' });
    const [later] = await (await fetch(`${base}/reports`, { headers: ADMIN })).json();
    expect(later.history).toEqual([expect.objectContaining({ reason: 'illegal', status: 'dismissed', resolution: expect.stringContaining('appeal accepted') })]);
  });

  it('rejecting keeps the ban; banning from the report closes open appeals', async () => {
    const { port } = await boot();
    const base = `http://127.0.0.1:${port}/api/admin`;
    const { a, b } = await pair(port);
    await emitAck(b, 'report', { reason: 'underage' });
    await appeal(port, a.ip, a.device);
    const [report] = await (await fetch(`${base}/reports`, { headers: ADMIN })).json();
    await fetch(`${base}/reports/${report.id}/resolve`, { method: 'POST', headers: ADMIN, body: JSON.stringify({ action: 'ban', minutes: 60 }) });
    expect(await (await fetch(`${base}/appeals`, { headers: ADMIN })).json()).toHaveLength(0);
    await expect(getSession(port, a.ip, a.device)).rejects.toMatchObject({ status: 403 });
  });

  it('closing the case answers the appeal and keeps the automatic ban', async () => {
    const { port } = await boot();
    const base = `http://127.0.0.1:${port}/api/admin`;
    const { a, b } = await pair(port);
    await emitAck(b, 'report', { reason: 'underage' });
    await appeal(port, a.ip, a.device);
    const [report] = await (await fetch(`${base}/reports`, { headers: ADMIN })).json();
    await fetch(`${base}/reports/${report.id}/resolve`, { method: 'POST', headers: ADMIN, body: JSON.stringify({ action: 'dismiss' }) });
    expect(await (await fetch(`${base}/appeals`, { headers: ADMIN })).json()).toHaveLength(0);
    const closed = await (await fetch(`${base}/reports/${report.id}`, { headers: ADMIN })).json();
    expect(closed.appeals[0]).toMatchObject({ status: 'rejected' });
    await expect(getSession(port, a.ip, a.device)).rejects.toMatchObject({ status: 403 });
  });

  it('a banned user can appeal even after using up the feedback limit', async () => {
    const { port } = await boot({ FEEDBACK_PER_DAY_PER_DEVICE: '1' });
    const { a, b } = await pair(port);
    const fb = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': a.ip, 'x-device-token': a.device },
      body: JSON.stringify({ text: 'nice app', kind: 'idea' }),
    });
    expect(fb.status).toBe(200);
    await emitAck(b, 'report', { reason: 'underage' });
    expect(await (await appeal(port, a.ip, a.device)).json()).toEqual({ ok: true, appeal: true });
  });

  it('an appeal from someone who is not banned is plain feedback', async () => {
    const { port } = await boot();
    const s = await getSession(port, '7.7.7.7');
    expect(await (await appeal(port, '7.7.7.7', s.device)).json()).toEqual({ ok: true });
    expect(await (await fetch(`http://127.0.0.1:${port}/api/admin/feedback`, { headers: ADMIN })).json()).toHaveLength(1);
  });
});

describe('case history', () => {
  it('shows earlier reports against the same device', async () => {
    const { port } = await boot();
    const ip = nextIp();
    let device: string | undefined;
    for (let i = 0; i < 2; i++) {
      const offender = await client(port, ip, device);
      device = offender.device;
      const victim = await client(port);
      const m = once(offender, 'matched');
      offender.emit('search', {});
      await once(offender, 'searching');
      victim.emit('search', {});
      await m;
      await emitAck(victim, 'report', { reason: i ? 'harassment' : 'spam' });
      closeClients();
    }
    const reports = await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json();
    const latest = reports.find((r: { reason: string }) => r.reason === 'harassment');
    expect(latest.history).toEqual([expect.objectContaining({ reason: 'spam', status: 'open' })]);
  });
});

describe('escalation', () => {
  it('a dismissed report no longer counts toward a cooldown', async () => {
    const { port } = await boot();
    const base = `http://127.0.0.1:${port}/api/admin`;
    const offenderIp = nextIp();
    let device: string | undefined;
    for (let i = 0; i < 2; i++) {
      const offender = await client(port, offenderIp, device);
      device = offender.device;
      const victim = await client(port);
      const m = once(offender, 'matched');
      offender.emit('search', {});
      await once(offender, 'searching');
      victim.emit('search', {});
      await m;
      const banned = once(offender, 'banned', 500).then(() => true, () => false);
      await emitAck(victim, 'report', { reason: 'spam' });
      expect(await banned).toBe(false);
      if (i === 0) {
        const [r] = await (await fetch(`${base}/reports`, { headers: ADMIN })).json();
        await fetch(`${base}/reports/${r.id}/resolve`, { method: 'POST', headers: ADMIN, body: JSON.stringify({ action: 'dismiss' }) });
      }
    }
  });
});

