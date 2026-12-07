import { generateKeyPairSync, sign } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetGoogleKeys, verifyGoogleIdToken } from '../src/core/google.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const fakeFetch = (async () => new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'cache-control': 'max-age=60' } })) as typeof fetch;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims: Record<string, unknown>, kid = 'k1', key = privateKey): string {
  const head = `${b64({ alg: 'RS256', kid })}.${b64(claims)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
}
const good = { iss: 'https://accounts.google.com', aud: 'client-1', sub: '1234', exp: Math.floor(Date.now() / 1000) + 600 };

describe('verifyGoogleIdToken', () => {
  beforeEach(resetGoogleKeys);
  it('accepts a valid token and returns only the user id', async () => {
    expect(await verifyGoogleIdToken(jwt({ ...good, email: 'x@example.com', name: 'X' }), 'client-1', fakeFetch)).toEqual({ sub: '1234' });
  });
  it('refuses wrong audience, issuer, expiry, key or signature', async () => {
    const v = (t: string) => verifyGoogleIdToken(t, 'client-1', fakeFetch);
    expect(await v(jwt({ ...good, aud: 'other' }))).toBeNull();
    expect(await v(jwt({ ...good, iss: 'evil.com' }))).toBeNull();
    expect(await v(jwt({ ...good, exp: 1 }))).toBeNull();
    expect(await v(jwt(good, 'unknown'))).toBeNull();
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expect(await v(jwt(good, 'k1', other))).toBeNull();
    expect(await v('not.a.jwt')).toBeNull();
    expect(await v(42 as unknown as string)).toBeNull();
  });
});
