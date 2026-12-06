import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

let redis: ChildProcess | undefined;

/** Use REDIS_URL from the environment (CI service), or spawn a throwaway redis-server. */
export async function setup(): Promise<void> {
  if (process.env.TEST_REDIS_URL) return;
  const port = 6390 + Math.floor(Math.random() * 500);
  redis = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  process.env.TEST_REDIS_URL = `redis://127.0.0.1:${port}`;
  await sleep(300);
}

export async function teardown(): Promise<void> {
  redis?.kill();
}
