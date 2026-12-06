import { pino, type Logger } from 'pino';
import type { Config } from '../config.js';

/**
 * JSON logs on stdout. Docker / Azure / any log shipper picks them up as-is.
 * Message contents are NEVER logged: privacy is a core promise of the product.
 */
export function createLogger(cfg: Pick<Config, 'LOG_LEVEL' | 'NODE_ENV'>): Logger {
  return pino({
    level: cfg.NODE_ENV === 'test' ? 'silent' : cfg.LOG_LEVEL,
    base: { service: 'anonymous-chat' },
    redact: ['req.headers.authorization', 'ip', 'text'],
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
