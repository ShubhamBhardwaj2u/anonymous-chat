import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Config } from '../config.js';
import { clientIp, hashIp } from '../core/ip.js';
import { registry } from '../core/metrics.js';
import { verifyGoogleIdToken } from '../core/google.js';
import {
  accountIdFor,
  newDeviceId,
  readAccount,
  readDevice,
  safeEqual,
  signAccount,
  signDevice,
  signPass,
  verifyTurnstile,
} from '../core/pass.js';
import { hasPlus, type Account, type Report, type Store } from '../core/store.js';
import type { ChatService } from '../socket/chat.js';
import { htmlPages } from './assets.js';

const PASS_TTL_MS = 12 * 3600 * 1000;

export interface HttpDeps {
  cfg: Config;
  store: Store;
  log: Logger;
  publicDir: string;
  chat: () => ChatService;
  isReady: () => Promise<boolean>;
}

export function createApp({ cfg, store, log, publicDir, chat, isReady }: HttpDeps): express.Express {
  const google = Boolean(cfg.GOOGLE_CLIENT_ID);
  const devLogin = cfg.AUTH_DEV_LOGIN && cfg.NODE_ENV !== 'production';
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.TRUST_PROXY_HOPS);

  const turnstile = cfg.TURNSTILE_SITE_KEY && cfg.TURNSTILE_SECRET_KEY;
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", ...(turnstile ? ['https://challenges.cloudflare.com'] : []), ...(google ? ['https://accounts.google.com/gsi/client'] : [])],
          frameSrc: [...(turnstile ? ['https://challenges.cloudflare.com'] : []), ...(google ? ['https://accounts.google.com/gsi/'] : [])].concat(turnstile || google ? [] : ["'none'"]),
          connectSrc: ["'self'", ...(turnstile ? ['https://challenges.cloudflare.com'] : []), ...(google ? ['https://accounts.google.com/gsi/'] : [])],
          imgSrc: ["'self'", 'data:'],
          styleSrc: ["'self'", "'unsafe-inline'", ...(google ? ['https://accounts.google.com/gsi/style'] : [])],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: cfg.NODE_ENV === 'production' ? [] : null,
        },
      },
      hsts: cfg.NODE_ENV === 'production' ? { maxAge: 31536000, includeSubDomains: true } : false,
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use(express.json({ limit: '16kb' }));

  const ipOf = (req: Request) => hashIp(clientIp(req.headers, req.socket.remoteAddress, cfg.TRUST_PROXY_HOPS), cfg.IP_HASH_SECRET);

  // ------------------------------------------------------------- ops endpoints
  app.get('/healthz', (_req, res) => void res.json({ status: 'ok' }));
  app.get('/readyz', async (_req, res) => {
    const ok = await isReady();
    res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'not_ready' });
  });
  // Only Prometheus on the internal network may read /metrics. Anything that came through a
  // proxy (Caddy, Cloudflare, a tunnel) carries a forwarding header and is refused, so the
  // metrics stay private even when the app is exposed without Caddy in front.
  app.get('/metrics', async (req, res) => {
    if (req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['forwarded']) {
      return void res.status(404).end();
    }
    res.type(registry.contentType).send(await registry.metrics());
  });

  // ---------------------------------------------------------------- public API
  app.get('/api/config', (_req, res) => {
    res.json({
      turnstileSiteKey: turnstile ? cfg.TURNSTILE_SITE_KEY : '',
      maxMessageLength: cfg.MAX_MESSAGE_LENGTH,
      interestFallbackSeconds: cfg.INTEREST_FALLBACK_SECONDS,
      linkBlockSeconds: cfg.LINK_BLOCK_SECONDS,
      googleClientId: cfg.GOOGLE_CLIENT_ID,
      devLogin: devLogin,
      preferenceNeedsPlus: cfg.PREFERENCE_NEEDS_PLUS,
      plusFreeWithAccount: cfg.PLUS_FREE_WITH_ACCOUNT,
    });
  });

  // ---------------------------------------------------------------- accounts
  // Signing in is only needed for Plus. The account stores no name, email or photo.
  const accountView = (a: Account) => ({ plus: hasPlus(a, cfg), plusUntil: a.plusUntil || null, created: a.created });
  const signedIn = async (req: Request) => {
    const id = readAccount(req.headers['x-account'], cfg.SESSION_SECRET);
    return id ? store.getAccount(id) : null;
  };
  const issue = async (req: Request, res: Response, provider: string, subject: string) => {
    const a = await store.ensureAccount(accountIdFor(provider, subject, cfg.SESSION_SECRET));
    res.json({ account: signAccount(a.id, cfg.SESSION_SECRET), ...accountView(a) });
  };

  app.post('/api/auth/google', async (req, res) => {
    if (!cfg.GOOGLE_CLIENT_ID) return void res.status(404).json({ error: 'not_enabled' });
    if (!(await store.hit('auth', ipOf(req), 20, 600))) return void res.status(429).json({ error: 'rate_limited' });
    const id = await verifyGoogleIdToken(req.body?.credential, cfg.GOOGLE_CLIENT_ID).catch((err: unknown) => {
      log.warn({ err }, 'google sign-in check failed');
      return null;
    });
    if (!id) return void res.status(401).json({ error: 'invalid_credential' });
    await issue(req, res, 'google', id.sub);
  });

  // Local testing without Google. Disabled unless AUTH_DEV_LOGIN=true (refused in production).
  app.post('/api/auth/dev', async (req, res) => {
    if (!devLogin) return void res.status(404).json({ error: 'not_enabled' });
    const name = z.string().trim().min(1).max(40).safeParse(req.body?.name);
    if (!name.success) return void res.status(400).json({ error: 'invalid' });
    await issue(req, res, 'dev', name.data);
  });

  app.get('/api/me', async (req, res) => {
    const a = await signedIn(req);
    if (!a) return void res.status(401).json({ error: 'signed_out' });
    res.json(accountView(a));
  });

  app.delete('/api/me', async (req, res) => {
    const a = await signedIn(req);
    if (!a) return void res.status(401).json({ error: 'signed_out' });
    await store.deleteAccount(a.id);
    res.json({ ok: true });
  });

  app.get('/api/online', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=5');
    res.json({ online: chat().onlineTotal });
  });

  /**
   * Age gate + bot check. Returns a signed pass required by the WebSocket handshake,
   * and the browser's device token (re-used if the browser already has a valid one).
   */
  app.post('/api/session', async (req, res) => {
    const body = z
      .object({ ageConfirmed: z.literal(true), turnstileToken: z.string().optional(), device: z.string().optional() })
      .safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'age_confirmation_required' });
    const ip = ipOf(req);
    if (!(await store.hit('session', ip, cfg.SESSIONS_PER_MINUTE_PER_IP, 60))) {
      return void res.status(429).json({ error: 'rate_limited' });
    }
    const dev = readDevice(body.data.device, cfg.SESSION_SECRET) ?? newDeviceId();
    const ban = await store.activeBan(dev, ip);
    if (ban) return void res.status(403).json({ error: 'banned', until: ban.until, reason: ban.reason });
    if (turnstile) {
      const rawIp = clientIp(req.headers, req.socket.remoteAddress, cfg.TRUST_PROXY_HOPS);
      if (!(await verifyTurnstile(cfg.TURNSTILE_SECRET_KEY, body.data.turnstileToken, rawIp))) {
        return void res.status(403).json({ error: 'bot_check_failed' });
      }
    }
    res.json({
      pass: signPass({ ip, dev, exp: Date.now() + PASS_TTL_MS }, cfg.SESSION_SECRET),
      device: signDevice(dev, cfg.SESSION_SECRET),
      expiresIn: PASS_TTL_MS,
    });
  });

  app.post('/api/feedback', async (req, res) => {
    const body = z
      .object({ text: z.string().trim().min(3).max(2000), kind: z.enum(['idea', 'bug', 'other', 'appeal']).default('other') })
      .safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'invalid' });
    const ip = ipOf(req);
    const dev = readDevice(req.headers['x-device-token'], cfg.SESSION_SECRET);

    if (body.data.kind === 'appeal') {
      // An appeal from someone who is banned is linked to that ban (and its report) automatically.
      // It has its own limit (it is already one per ban), so earlier feedback never blocks an appeal.
      const active = await store.activeBanTarget(dev, ip);
      if (active) {
        if (!(await store.hit('appeal:d', dev ?? ip, 10, 86400))) return void res.status(429).json({ error: 'rate_limited' });
        const appeal = await store.createAppeal({ text: body.data.text, dev, ip, ...active }, cfg.REPORT_RETENTION_DAYS);
        if (!appeal) return void res.status(409).json({ error: 'already_appealed' });
        return void res.json({ ok: true, appeal: true });
      }
    }

    const okDevice = !dev || (await store.hit('feedback:d', dev, cfg.FEEDBACK_PER_DAY_PER_DEVICE, 86400));
    const okIp = await store.hit('feedback:i', ip, cfg.FEEDBACK_PER_DAY_PER_IP, 86400);
    if (!okDevice || !okIp) return void res.status(429).json({ error: 'rate_limited' });
    await store.addFeedback(ip, dev, body.data.text, body.data.kind);
    res.json({ ok: true });
  });

  // ----------------------------------------------------------------- admin API
  const admin = express.Router();
  admin.use(async (req, res, next) => {
    if (!cfg.ADMIN_TOKEN) return void res.status(404).end();
    const ip = ipOf(req);
    if (!(await store.hit('admin', ip, 120, 60))) return void res.status(429).end();
    // Brute-force lockout: after 20 wrong tokens in an hour, even the right one is refused.
    if (await store.isLimited('admin_fail', ip, 20, 3600)) {
      return void res.status(429).json({ error: 'locked_out' });
    }
    // A short token is only acceptable when the request comes straight from this machine.
    const viaProxy = Boolean(req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']);
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
    if (cfg.ADMIN_TOKEN.length < 32 && (viaProxy || !loopback)) {
      log.warn('admin token too weak for a non-local request');
      return void res.status(403).json({ error: 'weak_admin_token' });
    }
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!token || !safeEqual(token, cfg.ADMIN_TOKEN)) {
      log.warn('admin auth failed');
      await store.hit('admin_fail', ip, 20, 3600);
      return void res.status(401).json({ error: 'unauthorized' });
    }
    next();
  });

  admin.get('/overview', async (_req, res) => {
    res.json({
      online: await store.heartbeat(chat().nodeId, chat().localConnections, 20_000),
      queue: await store.queueSizes(),
      activeBans: (await store.listBans()).length,
      openReports: await (async () => {
        const open = await store.listOpenReports(500);
        return { total: open.length, high: open.filter((r) => r.priority === 'high').length };
      })(),
      openAppeals: await store.countOpenAppeals(),
      days: await store.dailyStats(14),
    });
  });

  /** A report plus its appeals and whether the reporter/reported pair is still blocked. */
  const withContext = async (r: Report) => ({
    ...r,
    appeals: await store.getAppeals(r.appealIds ?? []),
    pairBlocked: await store.isPairBlocked(r.reporterDevice, r.reportedDevice),
    /** Other reports against the same device in the retention window. */
    history: (await store.reportsAgainst(r.reportedDevice)).filter((h) => h.id !== r.id),
  });
  admin.get('/reports', async (_req, res) => {
    res.json(await Promise.all((await store.listOpenReports(200)).map(withContext)));
  });
  admin.get('/reports/:id', async (req, res) => {
    const r = await store.getReport(String(req.params.id));
    if (!r) return void res.status(404).end();
    res.json(await withContext(r));
  });
  /** Lift the "never match these two again" block, e.g. after a false report or a test. */
  admin.post('/reports/:id/unblock-pair', async (req, res) => {
    const r = await store.getReport(String(req.params.id));
    if (!r) return void res.status(404).end();
    res.json({ removed: await store.unblockPair(r.reporterDevice, r.reportedDevice) });
  });

  /**
   * A false report is undone: its bans and its weight in escalation. Two things stay on purpose:
   * the 24h pair block (the reporter did not want to talk to that person, true or not), and the
   * report in the device's history (marked as dismissed), so a later report shows the full story.
   */
  const undoReport = async (r: Report) => {
    await store.unban({ kind: 'device', id: r.reportedDevice });
    await store.unban({ kind: 'ip', id: r.reportedIp });
    await store.forgetReportAgainst(r.reportedDevice, r.reporterDevice);
  };
  const closeAppeals = async (r: Report, status: 'accepted' | 'rejected', resolution: string) => {
    for (const a of await store.getAppeals(r.appealIds ?? [])) {
      if (a.status === 'open') await store.resolveAppeal(a.id, status, resolution);
    }
  };
  admin.post('/reports/:id/resolve', async (req, res) => {
    const body = z
      .object({
        action: z.enum(['dismiss', 'ban', 'unban_and_dismiss']),
        minutes: z.number().int().positive().nullable().optional(),
        /** Also ban the IP (capped at IP_BAN_MAX_MINUTES because IPs are shared). */
        includeIp: z.boolean().optional(),
        note: z.string().max(500).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'invalid' });
    const report = await store.getReport(String(req.params.id));
    if (!report) return void res.status(404).end();
    const { action, minutes, includeIp, note } = body.data;
    const why = `Moderator: ${report.reason}`;
    if (action === 'ban') {
      await chat().applyBan({ kind: 'device', id: report.reportedDevice }, minutes ?? null, why, 'admin', report.id);
      if (includeIp) {
        const ipMinutes = Math.min(minutes ?? cfg.IP_BAN_MAX_MINUTES, cfg.IP_BAN_MAX_MINUTES);
        await chat().applyBan({ kind: 'ip', id: report.reportedIp }, ipMinutes, why, 'admin', report.id);
      }
      await closeAppeals(report, 'rejected', 'Ban confirmed by a moderator');
    } else if (action === 'unban_and_dismiss') {
      await undoReport(report);
      await closeAppeals(report, 'accepted', 'Report dismissed as false');
    } else {
      // A dismissed report no longer counts toward escalation (any cooldown already given stays,
      // so an appeal against it is answered "ban kept").
      await store.forgetReportAgainst(report.reportedDevice, report.reporterDevice);
      await closeAppeals(report, 'rejected', 'Case closed, automatic cooldown kept');
    }
    const length = minutes ? `${minutes}m` : 'permanent';
    const resolution = `${action}${action === 'ban' ? ` device ${length}${includeIp ? ' + IP' : ''}` : ''}${note ? ` – ${note}` : ''}`;
    res.json(await store.resolveReport(report.id, action === 'ban' ? 'actioned' : 'dismissed', resolution));
  });
  admin.get('/bans', async (_req, res) => void res.json(await store.listBans()));
  const banTarget = z.object({ kind: z.enum(['device', 'ip']), id: z.string().regex(/^[a-f0-9]{32}$/) });
  admin.post('/bans', async (req, res) => {
    const body = banTarget
      .extend({ minutes: z.number().int().positive().nullable(), reason: z.string().max(200) })
      .safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'invalid' });
    const { kind, id, reason } = body.data;
    const minutes = kind === 'ip' ? Math.min(body.data.minutes ?? cfg.IP_BAN_MAX_MINUTES, cfg.IP_BAN_MAX_MINUTES) : body.data.minutes;
    res.json(await chat().applyBan({ kind, id }, minutes, reason, 'admin'));
  });
  admin.delete('/bans/:kind/:id', async (req, res) => {
    const t = banTarget.safeParse(req.params);
    if (!t.success) return void res.status(400).json({ error: 'invalid' });
    res.json({ removed: await store.unban(t.data) });
  });
  // ------------------------------------------------------------------ appeals
  admin.get('/appeals', async (_req, res) => {
    const appeals = await store.listOpenAppeals(200);
    res.json(
      await Promise.all(
        appeals.map(async (a) => {
          const r = a.reportId ? await store.getReport(a.reportId) : null;
          return { ...a, report: r ? await withContext(r) : null, banActive: Boolean(await store.getBan(a.ban)) };
        }),
      ),
    );
  });
  admin.post('/appeals/:id/resolve', async (req, res) => {
    const body = z.object({ action: z.enum(['accept', 'reject']), note: z.string().max(500).optional() }).safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'invalid' });
    const appeal = await store.getAppeal(String(req.params.id));
    if (!appeal) return void res.status(404).end();
    const { action, note } = body.data;
    const report = appeal.reportId ? await store.getReport(appeal.reportId) : null;
    if (action === 'accept') {
      // Lift the appealed ban, and if it came from a report, undo that report entirely.
      await store.unban(appeal.ban);
      if (report) {
        await undoReport(report);
        if (report.status === 'open') await store.resolveReport(report.id, 'dismissed', `appeal accepted${note ? ` – ${note}` : ''}`);
      }
    } else if (report && report.status === 'open') {
      await store.resolveReport(report.id, 'actioned', `appeal rejected, ban kept${note ? ` – ${note}` : ''}`);
    }
    const resolution = `${action === 'accept' ? 'accepted: ban lifted' : 'rejected: ban kept'}${note ? ` – ${note}` : ''}`;
    res.json(await store.resolveAppeal(appeal.id, action === 'accept' ? 'accepted' : 'rejected', resolution));
  });

  admin.get('/feedback', async (_req, res) => void res.json(await store.listFeedback()));

  app.use('/api/admin', admin);

  // ------------------------------------------------------------- static site
  const legal = {
    OPERATOR_NAME: cfg.OPERATOR_NAME,
    CONTACT_EMAIL: cfg.CONTACT_EMAIL,
    GRIEVANCE_OFFICER_NAME: cfg.GRIEVANCE_OFFICER_NAME,
    GRIEVANCE_EMAIL: cfg.GRIEVANCE_EMAIL,
    LEGAL_CITY: cfg.LEGAL_CITY,
    HOSTING_PROVIDER: cfg.HOSTING_PROVIDER,
  };
  const pages = htmlPages(publicDir, cfg.NODE_ENV !== 'production', legal);
  app.use(pages.middleware);
  app.use(
    express.static(publicDir, {
      index: false,
      setHeaders: (res, file) => {
        if (file.endsWith('.html')) return void res.setHeader('Cache-Control', 'no-cache');
        // Versioned URLs (?v=<hash>) never change content, so cache them forever.
        const versioned = typeof res.req.query.v === 'string';
        res.setHeader('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
      },
    }),
  );
  app.use(pages.notFound);

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    log.error({ err }, 'http error');
    res.status(500).json({ error: 'server_error' });
  });

  return app;
}
