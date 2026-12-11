import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * A "pass" is a small signed token issued by POST /api/session after the user
 * confirms they are 18+ and (optionally) passes the Turnstile bot check.
 * The socket handshake requires it, so the age gate and bot check cannot be
 * skipped by talking to the WebSocket directly. It is bound to the IP hash so
 * it cannot be shared by a bot farm, and carries the device id.
 *
 * A "device token" is a long-lived signed random id kept in the browser's
 * localStorage. It identifies one browser without identifying a person, so
 * bans and rate limits can target one device instead of a whole shared IP
 * (mobile carriers put thousands of users behind one IPv4 address).
 * It can be thrown away by clearing site data, which is why the IP still
 * matters for severe cases.
 */
export interface PassPayload {
  ip: string;
  dev: string;
  exp: number;
}

function sign(kind: string, body: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`${kind}.${body}`).digest();
}

function verify(kind: string, token: unknown, secret: string, maxLen: number): string | null {
  if (typeof token !== 'string' || token.length > maxLen) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = sign(kind, body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return body;
}

/** What a room keeps instead of its PIN: a keyed hash, so a Redis dump does not reveal PINs. */
export function pinHash(roomId: string, pin: string, secret: string): string {
  return sign('pin', `${roomId}.${pin}`, secret).toString('base64url');
}

export function signPass(payload: PassPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign('pass', body, secret).toString('base64url')}`;
}

/** Returns the payload if the pass is authentic, unexpired and used from the IP it was issued to. */
export function readPass(token: unknown, secret: string, ip: string): PassPayload | null {
  const body = verify('pass', token, secret, 1024);
  if (!body) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as PassPayload;
    if (p.ip !== ip || typeof p.exp !== 'number' || p.exp <= Date.now() || !isDeviceId(p.dev)) return null;
    return p;
  } catch {
    return null;
  }
}

const DEVICE_RE = /^[a-f0-9]{32}$/;
const isDeviceId = (v: unknown): v is string => typeof v === 'string' && DEVICE_RE.test(v);

export function newDeviceId(): string {
  return randomBytes(16).toString('hex');
}

export function signDevice(dev: string, secret: string): string {
  return `${dev}.${sign('dev', dev, secret).toString('base64url')}`;
}

/** Returns the device id from a device token, or null if it is missing or forged. */
export function readDevice(token: unknown, secret: string): string | null {
  const dev = verify('dev', token, secret, 128);
  return dev && isDeviceId(dev) ? dev : null;
}

/**
 * A "resume token" lets the same browser tab take its chat seat back after its connection
 * dropped (phones freeze background tabs). It names the seat and the device it belongs to;
 * the server only honours it for that device and while that chat is still going.
 */
const SEAT_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function signResume(sid: string, dev: string, secret: string): string {
  const body = `${sid}~${dev}`;
  return `${body}.${sign('resume', body, secret).toString('base64url')}`;
}

export function readResume(token: unknown, secret: string): { sid: string; dev: string } | null {
  const body = verify('resume', token, secret, 256);
  if (!body) return null;
  const [sid, dev, extra] = body.split('~');
  if (extra !== undefined || !sid || !SEAT_RE.test(sid) || !isDeviceId(dev)) return null;
  return { sid, dev };
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function verifyTurnstile(secret: string, token: unknown, ip: string): Promise<boolean> {
  if (typeof token !== 'string' || !token || token.length > 4096) return false;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}

/**
 * An "account token" proves the browser signed in. The account id is derived from the
 * sign-in provider's user id with an HMAC, so we never store the Google id, name or email.
 */
export function accountIdFor(provider: string, subject: string, secret: string): string {
  return sign('acctid', `${provider}:${subject}`, secret).subarray(0, 16).toString('hex');
}

export function signAccount(id: string, secret: string): string {
  return `${id}.${sign('acct', id, secret).toString('base64url')}`;
}

export function readAccount(token: unknown, secret: string): string | null {
  const id = verify('acct', token, secret, 128);
  return id && isDeviceId(id) ? id : null;
}
