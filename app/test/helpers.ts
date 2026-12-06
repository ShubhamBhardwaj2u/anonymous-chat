import { Redis } from 'ioredis';
import { io as ioClient, type Socket } from 'socket.io-client';
import { loadConfig, type Config } from '../src/config.js';
import { startServer, type Running } from '../src/server.js';

export const redisUrl = () => process.env.TEST_REDIS_URL!;

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    REDIS_URL: redisUrl(),
    REDIS_PREFIX: 'test:',
    TRUST_PROXY_HOPS: '1',
    ALLOW_SAME_IP_MATCH: 'false',
    ADMIN_TOKEN: 'test-admin-token-0123456789abcdef0123',
    INTEREST_FALLBACK_SECONDS: '10',
    LINK_BLOCK_SECONDS: '30',
    MESSAGE_RATE_LIMIT: '20',
    ...overrides,
  });
}

export async function flush(): Promise<void> {
  const r = new Redis(redisUrl());
  await r.flushall();
  await r.quit();
}

export const servers: Running[] = [];
export async function boot(overrides: Record<string, string> = {}): Promise<Running> {
  const s = await startServer(testConfig(overrides), 0);
  servers.push(s);
  return s;
}
export async function shutdownAll(): Promise<void> {
  await Promise.all(servers.splice(0).map((s) => s.close()));
}

let ipCounter = 1;
/** Every client gets its own fake IP via X-Forwarded-For (TRUST_PROXY_HOPS=1). */
export function nextIp(): string {
  ipCounter++;
  return `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

export async function getPass(port: number, ip: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ ageConfirmed: true }),
  });
  if (!res.ok) throw new Error(`session ${res.status}`);
  return ((await res.json()) as { pass: string }).pass;
}

export const clients: Socket[] = [];
export async function client(port: number, ip = nextIp()): Promise<Socket & { ip: string }> {
  const pass = await getPass(port, ip);
  const s = ioClient(`http://127.0.0.1:${port}`, {
    transports: ['websocket'],
    auth: { pass },
    extraHeaders: { 'x-forwarded-for': ip },
    forceNew: true,
    reconnection: false,
  });
  clients.push(s);
  await new Promise<void>((resolve, reject) => {
    s.once('connect', () => resolve());
    s.once('connect_error', reject);
  });
  return Object.assign(s, { ip });
}
export function closeClients(): void {
  for (const c of clients.splice(0)) c.close();
}

export function once<T = any>(s: Socket, event: string, ms = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    s.once(event, (v: T) => {
      clearTimeout(t);
      resolve(v);
    });
  });
}

export function noEvent(s: Socket, event: string, ms = 400): Promise<void> {
  return new Promise((resolve, reject) => {
    const fn = () => reject(new Error(`unexpected ${event}`));
    s.once(event, fn);
    setTimeout(() => {
      s.off(event, fn);
      resolve();
    }, ms);
  });
}

export function emitAck<T = any>(s: Socket, event: string, ...args: unknown[]): Promise<T> {
  return s.timeout(3000).emitWithAck(event, ...args) as Promise<T>;
}

export async function pair(port: number, port2 = port) {
  const a = await client(port);
  const b = await client(port2);
  const ma = once(a, 'matched');
  const mb = once(b, 'matched');
  a.emit('search', {});
  await once(a, 'searching');
  b.emit('search', {});
  await Promise.all([ma, mb]);
  return { a, b };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
