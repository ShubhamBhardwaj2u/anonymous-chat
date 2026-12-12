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
  /** Signs session passes and device tokens. Separate from IP_HASH_SECRET so either can be rotated alone. */
  SESSION_SECRET: z.string().min(16).default('dev-only-insecure-session-secret'),

  /** Bearer token for /api/admin. Empty disables the admin API entirely. */
  ADMIN_TOKEN: z.string().default(''),

  /** Cloudflare Turnstile (free bot protection). Both empty = disabled. */
  TURNSTILE_SITE_KEY: z.string().default(''),
  /** Google Sign-In OAuth client id (Google Cloud console → Credentials). Empty = sign-in hidden. */
  GOOGLE_CLIENT_ID: z.string().default(''),
  /** Local testing only: a "Dev sign-in" button that skips Google. Refused in production. */
  AUTH_DEV_LOGIN: bool.default(false),
  /** "I'd like to meet" needs Plus, except for women. false = free for everyone. */
  PREFERENCE_NEEDS_PLUS: bool.default(true),
  /** Until payments exist: signing in gives Plus for free (beta). */
  PLUS_FREE_WITH_ACCOUNT: bool.default(true),
  TURNSTILE_SECRET_KEY: z.string().default(''),

  /*
   * Who runs the site, shown on the Terms and Privacy pages (India's IT Rules 2021 require a
   * published Grievance Officer). Set them in the server's .env, never in code. Empty = the page
   * says "not published yet" and the server logs a warning in production.
   */
  OPERATOR_NAME: z.string().default(''),
  CONTACT_EMAIL: z.string().default(''),
  GRIEVANCE_OFFICER_NAME: z.string().default(''),
  GRIEVANCE_EMAIL: z.string().default(''),
  /** City whose courts handle disputes, e.g. "New Delhi". */
  LEGAL_CITY: z.string().default(''),
  /** Where the servers run, as told to users on the Privacy page. */
  HOSTING_PROVIDER: z.string().default('Microsoft Azure, Central India region'),

  /** Allow the same device (two tabs of one browser) to be matched with itself. Local testing only. */
  ALLOW_SAME_DEVICE_MATCH: bool.default(false),

  /** Seconds an interest-tag search waits before falling back to random matching. */
  INTEREST_FALLBACK_SECONDS: z.coerce.number().int().min(0).default(10),
  /** How long a "prefer women/men" choice is strict before anyone is allowed (0 = always anyone). */
  PREF_STRICT_SECONDS: z.coerce.number().int().min(0).default(10),
  /** After this many chats in a row with people who sought out their gender, a user is shielded for one search window. */
  FAIR_STREAK_CAP: z.coerce.number().int().min(0).default(3),
  /** Seconds a search may stay unmatched before it is cancelled. */
  SEARCH_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(300),
  /** Seconds of total silence in a chat before it is closed. */
  CHAT_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(600),
  /**
   * Seconds a chat is kept after one side's connection drops (phones freeze background tabs),
   * so the same tab can come back to it. 0 = end the chat at once.
   */
  RECONNECT_GRACE_SECONDS: z.coerce.number().int().min(0).max(600).default(60),

  MAX_MESSAGE_LENGTH: z.coerce.number().int().positive().default(1000),
  /** Burst of messages allowed per socket within MESSAGE_RATE_WINDOW_MS. */
  MESSAGE_RATE_LIMIT: z.coerce.number().int().positive().default(8),
  MESSAGE_RATE_WINDOW_MS: z.coerce.number().int().positive().default(5000),
  /** Links are refused during the first N seconds of a chat (spam bots paste links instantly). */
  LINK_BLOCK_SECONDS: z.coerce.number().int().min(0).default(30),

  /*
   * Limits are enforced per DEVICE (one browser) and, much more loosely, per IP.
   * IP limits are high on purpose: mobile carriers put thousands of users behind
   * one IPv4 address (CGNAT), so a tight IP limit would block innocent strangers.
   */
  MAX_CONNECTIONS_PER_DEVICE: z.coerce.number().int().positive().default(6),
  MAX_CONNECTIONS_PER_IP: z.coerce.number().int().positive().default(300),
  SEARCHES_PER_MINUTE_PER_DEVICE: z.coerce.number().int().positive().default(30),
  /** Private rooms one browser may create per hour and per day (they are for friends, not for crowds). */
  ROOMS_PER_HOUR_PER_DEVICE: z.coerce.number().int().positive().default(3),
  ROOMS_PER_DAY_PER_DEVICE: z.coerce.number().int().positive().default(10),
  /** Wrong PINs that close a private room for good. */
  ROOM_PIN_TRIES: z.coerce.number().int().positive().default(5),
  /**
   * Wrong PINs one browser may enter per hour, across all private rooms. Only wrong PINs count: a creator
   * whose phone reconnects many times while waiting must not run into a limit.
   */
  ROOM_BAD_PINS_PER_HOUR_PER_DEVICE: z.coerce.number().int().positive().default(10),
  SEARCHES_PER_MINUTE_PER_IP: z.coerce.number().int().positive().default(600),
  REPORTS_PER_HOUR_PER_DEVICE: z.coerce.number().int().positive().default(5),
  REPORTS_PER_HOUR_PER_IP: z.coerce.number().int().positive().default(60),
  FEEDBACK_PER_DAY_PER_DEVICE: z.coerce.number().int().positive().default(3),
  FEEDBACK_PER_DAY_PER_IP: z.coerce.number().int().positive().default(100),
  SESSIONS_PER_MINUTE_PER_IP: z.coerce.number().int().positive().default(120),
  /**
   * Bans hit the device. The IP is also banned only for severe reports or when a
   * moderator chooses it, and never longer than this, because one shared IP can
   * be thousands of people.
   */
  IP_BAN_MAX_MINUTES: z.coerce.number().int().positive().default(60),

  /** How long a closed chat's transcript is kept so it can still be reported. */
  TRANSCRIPT_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  /** How long report records (incl. evidence transcript) are retained. */
  REPORT_RETENTION_DAYS: z.coerce.number().int().positive().default(30),

  /**
   * How long a slim record of each report (reason, date, outcome; never messages) is kept per
   * device, so moderators can see repeat offenders after the full report has expired.
   */
  REPORT_HISTORY_DAYS: z.coerce.number().int().positive().default(180),

  /** How often idle chats / stale searches are checked. */
  SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),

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
    if (cfg.IP_HASH_SECRET.startsWith('dev-only') || cfg.SESSION_SECRET.startsWith('dev-only')) {
      throw new Error('IP_HASH_SECRET and SESSION_SECRET must be set to long random values in production');
    }
    if (cfg.AUTH_DEV_LOGIN) throw new Error('AUTH_DEV_LOGIN is for local testing only and cannot be used in production');
    if (cfg.IP_HASH_SECRET === cfg.SESSION_SECRET) {
      throw new Error('IP_HASH_SECRET and SESSION_SECRET must be different');
    }
    if (cfg.ADMIN_TOKEN && cfg.ADMIN_TOKEN.length < 32) {
      throw new Error('ADMIN_TOKEN must be at least 32 characters in production');
    }
  }
  return cfg;
}
