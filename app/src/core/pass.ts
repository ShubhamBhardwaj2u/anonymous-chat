import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * A "pass" is a small signed token issued by POST /api/session after the user
 * confirms they are 18+ and (optionally) passes the Turnstile bot check.
 * The socket handshake requires it, so the age gate and bot check cannot be
 * skipped by talking to the WebSocket directly. It is bound to the IP hash so
 * it cannot be shared by a bot farm.
 */
export interface PassPayload {
  ip: string;
  exp: number;
}

export function signPass(payload: PassPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`pass.${body}`).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyPass(token: unknown, secret: string, ip: string): boolean {
  if (typeof token !== 'string' || token.length > 512) return false;
  const [body, sig] = token.split('.');
  if (!body || !sig) return false;
  const expected = createHmac('sha256', secret).update(`pass.${body}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as PassPayload;
    return p.ip === ip && typeof p.exp === 'number' && p.exp > Date.now();
  } catch {
    return false;
  }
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
