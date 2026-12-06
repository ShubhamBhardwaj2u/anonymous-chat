import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as ioClient } from 'socket.io-client';
import {
  boot,
  client,
  closeClients,
  emitAck,
  flush,
  getPass,
  nextIp,
  noEvent,
  once,
  pair,
  shutdownAll,
  sleep,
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

  it('never matches someone with themselves / the same IP', async () => {
    const { port } = await boot();
    const ip = nextIp();
    const a = await client(port, ip);
    const b = await client(port, ip);
    a.emit('search', {});
    await once(a, 'searching');
    b.emit('search', {});
    await once(b, 'searching');
    await noEvent(a, 'matched');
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

  it('tells the partner when someone skips or disconnects', async () => {
    const { port } = await boot();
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

describe('safety', () => {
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
    expect(reports[0]).toMatchObject({ reason: 'harassment', distinctReporters24h: 1, autoAction: 'pair blocked 24h' });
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

  it('escalates to a cooldown when several different people report the same user', async () => {
    const { port } = await boot();
    const offenderIp = nextIp();
    let offenderBanned: Promise<unknown> | undefined;
    for (let i = 0; i < 2; i++) {
      const offender = await client(port, offenderIp);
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
    // new sessions are refused while the cooldown runs
    const res = await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': offenderIp },
      body: JSON.stringify({ ageConfirmed: true }),
    });
    expect(res.status).toBe(403);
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
    expect(reports[0]).toMatchObject({ source: 'filter', priority: 'high', reason: 'illegal', autoAction: 'cooldown 60m' });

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
    expect(bans).toHaveLength(1);
    await fetch(`http://127.0.0.1:${port}/api/admin/bans/${bans[0].ip}`, { method: 'DELETE', headers: ADMIN });
    expect(await (await fetch(`http://127.0.0.1:${port}/api/admin/bans`, { headers: ADMIN })).json()).toHaveLength(0);
    expect(await (await fetch(`http://127.0.0.1:${port}/api/admin/reports`, { headers: ADMIN })).json()).toHaveLength(0);
  });
});
