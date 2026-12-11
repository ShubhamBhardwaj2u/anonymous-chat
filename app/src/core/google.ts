import { createPublicKey, verify as verifySig } from 'node:crypto';

type JsonWebKey = Parameters<typeof createPublicKey>[0] extends infer K ? (K extends { format: 'jwk'; key: infer J } ? J : never) : never;

/**
 * Verifies a Google Sign-In ID token (a JWT signed by Google) without extra libraries:
 * signature (RS256, Google's published keys), issuer, audience (our client id) and expiry.
 * We only use `sub` (Google's stable user id). Name, email and photo are ignored.
 */
const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
let keys: { at: number; maxAge: number; byKid: Map<string, JsonWebKey> } | null = null;

async function googleKeys(fetchImpl: typeof fetch): Promise<Map<string, JsonWebKey>> {
  if (keys && Date.now() - keys.at < keys.maxAge) return keys.byKid;
  const res = await fetchImpl(CERTS_URL);
  if (!res.ok) throw new Error(`google certs: ${res.status}`);
  const { keys: list } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 3600) * 1000;
  keys = { at: Date.now(), maxAge, byKid: new Map(list.map((k) => [k.kid, k])) };
  return keys.byKid;
}

export async function verifyGoogleIdToken(token: unknown, clientId: string, fetchImpl: typeof fetch = fetch): Promise<{ sub: string } | null> {
  if (typeof token !== 'string' || token.length > 4096 || !clientId) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const [h, p, s] = parts as [string, string, string];
    const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg?: string; kid?: string };
    if (header.alg !== 'RS256' || !header.kid) return null;
    const jwk = (await googleKeys(fetchImpl)).get(header.kid);
    if (!jwk) return null;
    const ok = verifySig('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
    if (!ok) return null;
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss?: string; aud?: string; exp?: number; sub?: string };
    if (!ISSUERS.has(claims.iss ?? '') || claims.aud !== clientId || !claims.sub) return null;
    if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now()) return null;
    return { sub: claims.sub };
  } catch {
    return null;
  }
}

/** Tests only. */
export function resetGoogleKeys(): void {
  keys = null;
}
