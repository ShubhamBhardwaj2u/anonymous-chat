import { createServer, type Server as HttpServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapter } from '@socket.io/redis-adapter';
import { Server } from 'socket.io';
import type { Config } from './config.js';
import { ContentFilter } from './core/filter.js';
import { createLogger } from './core/logger.js';
import { createRedis } from './core/redis.js';
import { Store } from './core/store.js';
import { createApp } from './http/app.js';
import { ChatService } from './socket/chat.js';

export interface Running {
  http: HttpServer;
  io: Server;
  chat: ChatService;
  store: Store;
  filter: ContentFilter;
  port: number;
  close: () => Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.resolve(here, '..', 'public');

export async function startServer(cfg: Config, port = cfg.PORT): Promise<Running> {
  const log = createLogger(cfg);
  const redis = createRedis(cfg.REDIS_URL, log, 'main');
  const pub = createRedis(cfg.REDIS_URL, log, 'pub');
  const sub = pub.duplicate();
  const store = new Store(redis, cfg.REDIS_PREFIX);
  store.setHistoryDays(cfg.REPORT_HISTORY_DAYS);
  const filter = new ContentFilter(cfg.MAX_MESSAGE_LENGTH, cfg.BLOCKED_TERMS_FILE);

  let chat!: ChatService;
  const app = createApp({
    cfg,
    store,
    log,
    publicDir: PUBLIC_DIR,
    chat: () => chat,
    isReady: async () => {
      try {
        return (await redis.ping()) === 'PONG';
      } catch {
        return false;
      }
    },
  });

  const http = createServer(app);
  const io = new Server(http, {
    cors: { origin: cfg.NODE_ENV === 'production' ? cfg.PUBLIC_ORIGIN : true },
    maxHttpBufferSize: 16 * 1024,
    pingInterval: 20_000,
    pingTimeout: 20_000,
    connectionStateRecovery: undefined,
    adapter: createAdapter(pub, sub, { key: `${cfg.REDIS_PREFIX}sio` }),
  });

  chat = new ChatService(io, store, cfg, log, filter);
  chat.start();

  await new Promise<void>((resolve) => http.listen(port, resolve));
  const addr = http.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  log.info({ port: actualPort, node: chat.nodeId, env: cfg.NODE_ENV }, 'server listening');
  if (cfg.NODE_ENV === 'production') {
    const missing = (['OPERATOR_NAME', 'CONTACT_EMAIL', 'GRIEVANCE_OFFICER_NAME', 'GRIEVANCE_EMAIL', 'LEGAL_CITY'] as const).filter((k) => !cfg[k].trim());
    if (missing.length) log.warn({ missing }, 'legal contact details are not set: the Terms and Privacy pages show "not published yet"');
  }

  return {
    http,
    io,
    chat,
    store,
    filter,
    port: actualPort,
    close: async () => {
      await chat.drain();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await Promise.allSettled([redis.quit(), pub.quit(), sub.quit()]);
    },
  };
}
