import { Redis } from 'ioredis';
import type { Logger } from 'pino';

export function createRedis(url: string, log: Logger, name: string): Redis {
  const r = new Redis(url, {
    connectionName: name,
    maxRetriesPerRequest: 3,
    enableAutoPipelining: true,
    retryStrategy: (times) => Math.min(times * 200, 5000),
  });
  r.on('error', (err) => log.error({ err: err.message, conn: name }, 'redis error'));
  r.on('ready', () => log.info({ conn: name }, 'redis ready'));
  return r;
}
