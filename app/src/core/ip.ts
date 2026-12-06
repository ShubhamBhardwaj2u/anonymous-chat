import { createHmac } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

/**
 * Resolve the client IP, trusting exactly `hops` reverse proxies.
 * Each trusted proxy appends the address it saw to X-Forwarded-For, so the
 * real client is the hops-th entry from the right. Anything further left was
 * supplied by the client and can be forged, so it is ignored.
 */
export function clientIp(
  headers: IncomingHttpHeaders,
  remoteAddress: string | undefined,
  hops: number,
): string {
  const fallback = normalise(remoteAddress ?? 'unknown');
  if (hops <= 0) return fallback;
  const raw = headers['x-forwarded-for'];
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  if (!value) return fallback;
  const parts = value.split(',').map((p) => p.trim()).filter(Boolean);
  const candidate = parts[parts.length - hops];
  return candidate ? normalise(candidate) : fallback;
}

function normalise(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

/**
 * We never store raw IP addresses. Everything (bans, rate limits, reports)
 * works on a keyed hash, which keeps a database leak from exposing user IPs.
 * IPv6 addresses are truncated to their /64, since one user usually owns a whole /64.
 */
export function hashIp(ip: string, secret: string): string {
  let key = ip;
  if (ip.includes(':')) {
    key = ip.split(':').slice(0, 4).join(':') + '::/64';
  }
  return createHmac('sha256', secret).update(key).digest('hex').slice(0, 32);
}
