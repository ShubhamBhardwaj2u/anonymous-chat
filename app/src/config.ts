import { z } from 'zod';

/**
 * All runtime configuration comes from environment variables (12-factor).
 * Nothing here is provider-specific, so the same image runs on Azure, Hetzner,
 * AWS, a laptop or Kubernetes.
 */
const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  /** Public URL of the site, e.g. https://example.com. Used for CORS / origin checks. */
  PUBLIC_ORIGIN: z.string().default('http://localhost:3000'),

  REDIS_URL: z.string().default('redis://localhost:6379'),
  /** Prefix for every Redis key, so several environments can share one Redis. */
  REDIS_PREFIX: z.string().default('ac:'),

  /**
   * Number of reverse proxies in front of the app that append to X-Forwarded-For.
   * 0 = trust nothing (use the socket address). Caddy only = 1. Cloudflare + Caddy = 2.
   * Getting this wrong lets users spoof their IP and dodge bans.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),

  /** Secret used to HMAC IP addresses. We never store raw IPs. Must be long and random in production. */
  IP_HASH_SECRET: z.string().min(16).default('dev-only-insecure-ip-hash-secret'),

  /** Bearer token for /api/admin. Empty disables the admin API entirely. */
  ADMIN_TOKEN: z.string().default(''),

  /** Cloudflare Turnstile (free bot protection). Both empty = disabled. */
  TURNSTILE_SITE_KEY: z.string().default(''),
  TURNSTILE_SECRET_KEY: z.string().default(''),

  /** Allow two tabs from the same IP to be matched together (handy for local testing). */
  ALLOW_SAME_IP_MATCH: bool.default(false),

  /** Seconds an interest-tag search waits before falling back to random matching. */
  INTEREST_FALLBACK_SECONDS: z.coerce.number().int().min(0).default(10),
  /** Seconds a search may stay unmatched before it is cancelled. */
  SEARCH_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(300),
  /** Seconds of total silence in a chat before it is closed. */
  CHAT_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(600),

  MAX_MESSAGE_LENGTH: z.coerce.number().int().positive().default(1000),
  /** Burst of messages allowed per socket within MESSAGE_RATE_WINDOW_MS. */
  MESSAGE_RATE_LIMIT: z.coerce.number().int().positive().default(8),
  MESSAGE_RATE_WINDOW_MS: z.coerce.number().int().positive().default(5000),
  /** Links are refused during the first N seconds of a chat (spam bots paste links instantly). */
  LINK_BLOCK_SECONDS: z.coerce.number().int().min(0).default(30),

  MAX_CONNECTIONS_PER_IP: z.coerce.number().int().positive().default(6),
  SEARCHES_PER_MINUTE_PER_IP: z.coerce.number().int().positive().default(30),
  REPORTS_PER_HOUR_PER_IP: z.coerce.number().int().positive().default(5),
  FEEDBACK_PER_DAY_PER_IP: z.coerce.number().int().positive().default(3),

  /** How long a closed chat's transcript is kept so it can still be reported. */
  TRANSCRIPT_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  /** How long report records (incl. evidence transcript) are retained. */
  REPORT_RETENTION_DAYS: z.coerce.number().int().positive().default(30),

  /** Optional file with one blocked term/regex per line (auto-flags + ends chat). */
  BLOCKED_TERMS_FILE: z.string().default(''),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const cfg = parsed.data;
  if (cfg.NODE_ENV === 'production') {
    if (cfg.IP_HASH_SECRET.startsWith('dev-only')) {
      throw new Error('IP_HASH_SECRET must be set to a long random value in production');
    }
    if (cfg.ADMIN_TOKEN && cfg.ADMIN_TOKEN.length < 32) {
      throw new Error('ADMIN_TOKEN must be at least 32 characters in production');
    }
  }
  return cfg;
}
