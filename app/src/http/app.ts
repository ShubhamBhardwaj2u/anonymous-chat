import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Config } from '../config.js';
import { clientIp, hashIp } from '../core/ip.js';
import { registry } from '../core/metrics.js';
import { safeEqual, signPass, verifyTurnstile } from '../core/pass.js';
import type { Store } from '../core/store.js';
import type { ChatService } from '../socket/chat.js';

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
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.TRUST_PROXY_HOPS);

  const turnstile = cfg.TURNSTILE_SITE_KEY && cfg.TURNSTILE_SECRET_KEY;
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", ...(turnstile ? ['https://challenges.cloudflare.com'] : [])],
          frameSrc: turnstile ? ['https://challenges.cloudflare.com'] : ["'none'"],
          connectSrc: ["'self'", ...(turnstile ? ['https://challenges.cloudflare.com'] : [])],
          imgSrc: ["'self'", 'data:'],
          styleSrc: ["'self'", "'unsafe-inline'"],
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
  // /metrics is blocked at the reverse proxy; only Prometheus on the internal network reaches it.
  app.get('/metrics', async (_req, res) => {
    res.type(registry.contentType).send(await registry.metrics());
  });

  // ---------------------------------------------------------------- public API
  app.get('/api/config', (_req, res) => {
    res.json({
      turnstileSiteKey: turnstile ? cfg.TURNSTILE_SITE_KEY : '',
      maxMessageLength: cfg.MAX_MESSAGE_LENGTH,
      interestFallbackSeconds: cfg.INTEREST_FALLBACK_SECONDS,
      linkBlockSeconds: cfg.LINK_BLOCK_SECONDS,
    });
  });

  app.get('/api/online', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=5');
    res.json({ online: chat().onlineTotal });
  });

  /** Age gate + bot check. Returns a signed pass required by the WebSocket handshake. */
  app.post('/api/session', async (req, res) => {
    const body = z.object({ ageConfirmed: z.literal(true), turnstileToken: z.string().optional() }).safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'age_confirmation_required' });
    const ip = ipOf(req);
    if (!(await store.hit('session', ip, 30, 60))) return void res.status(429).json({ error: 'rate_limited' });
    const ban = await store.getBan(ip);
    if (ban) return void res.status(403).json({ error: 'banned', until: ban.until, reason: ban.reason });
    if (turnstile) {
      const rawIp = clientIp(req.headers, req.socket.remoteAddress, cfg.TRUST_PROXY_HOPS);
      if (!(await verifyTurnstile(cfg.TURNSTILE_SECRET_KEY, body.data.turnstileToken, rawIp))) {
        return void res.status(403).json({ error: 'bot_check_failed' });
      }
    }
    res.json({ pass: signPass({ ip, exp: Date.now() + PASS_TTL_MS }, cfg.IP_HASH_SECRET), expiresIn: PASS_TTL_MS });
  });

  app.post('/api/feedback', async (req, res) => {
    const body = z
      .object({ text: z.string().trim().min(3).max(2000), kind: z.enum(['idea', 'bug', 'other', 'appeal']).default('other') })
      .safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'invalid' });
    const ip = ipOf(req);
    if (!(await store.hit('feedback', ip, cfg.FEEDBACK_PER_DAY_PER_IP, 86400))) {
      return void res.status(429).json({ error: 'rate_limited' });
    }
    await store.addFeedback(ip, body.data.text, body.data.kind);
    res.json({ ok: true });
  });

  // ----------------------------------------------------------------- admin API
  const admin = express.Router();
  admin.use(async (req, res, next) => {
    if (!cfg.ADMIN_TOKEN) return void res.status(404).end();
    const ip = ipOf(req);
    if (!(await store.hit('admin', ip, 120, 60))) return void res.status(429).end();
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!token || !safeEqual(token, cfg.ADMIN_TOKEN)) {
      log.warn('admin auth failed');
      // Slow brute force down further: 20 failures / hour / IP.
      await store.hit('admin_fail', ip, 20, 3600);
      return void res.status(401).json({ error: 'unauthorized' });
    }
    next();
  });

  admin.get('/overview', async (_req, res) => {
    res.json({
      online: await store.heartbeat(chat().nodeId, chat().localConnections, 20_000),
      queue: await store.queueSizes(),
      days: await store.dailyStats(14),
    });
  });
  admin.get('/reports', async (_req, res) => void res.json(await store.listOpenReports(200)));
  admin.get('/reports/:id', async (req, res) => {
    const r = await store.getReport(String(req.params.id));
    if (!r) return void res.status(404).end();
    res.json(r);
  });
  admin.post('/reports/:id/resolve', async (req, res) => {
    const body = z
      .object({
        action: z.enum(['dismiss', 'ban', 'unban_and_dismiss']),
        minutes: z.number().int().positive().nullable().optional(),
        note: z.string().max(500).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'invalid' });
    const report = await store.getReport(String(req.params.id));
    if (!report) return void res.status(404).end();
    const { action, minutes, note } = body.data;
    if (action === 'ban') {
      await chat().applyBan(report.reportedIp, minutes ?? null, `Moderator: ${report.reason}`, 'admin');
    } else if (action === 'unban_and_dismiss') {
      await store.unban(report.reportedIp);
    }
    const resolution = `${action}${action === 'ban' ? ` ${minutes ? `${minutes}m` : 'permanent'}` : ''}${note ? ` – ${note}` : ''}`;
    res.json(await store.resolveReport(report.id, action === 'ban' ? 'actioned' : 'dismissed', resolution));
  });
  admin.get('/bans', async (_req, res) => void res.json(await store.listBans()));
  admin.post('/bans', async (req, res) => {
    const body = z
      .object({ ip: z.string().regex(/^[a-f0-9]{32}$/), minutes: z.number().int().positive().nullable(), reason: z.string().max(200) })
      .safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'invalid' });
    res.json(await chat().applyBan(body.data.ip, body.data.minutes, body.data.reason, 'admin'));
  });
  admin.delete('/bans/:ip', async (req, res) => void res.json({ removed: await store.unban(String(req.params.ip)) }));
  admin.get('/feedback', async (_req, res) => void res.json(await store.listFeedback()));

  app.use('/api/admin', admin);

  // ------------------------------------------------------------- static site
  app.use(
    express.static(publicDir, {
      extensions: ['html'],
      setHeaders: (res, file) => {
        // HTML always revalidates so deploys show up instantly; assets are cached briefly.
        res.setHeader('Cache-Control', file.endsWith('.html') ? 'no-cache' : 'public, max-age=3600');
      },
    }),
  );
  app.use((_req, res) => void res.status(404).sendFile(path.join(publicDir, '404.html')));

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    log.error({ err }, 'http error');
    res.status(500).json({ error: 'server_error' });
  });

  return app;
}
