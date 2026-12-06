import { loadConfig } from './config.js';
import { startServer } from './server.js';

const cfg = loadConfig();
const running = await startServer(cfg);

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(JSON.stringify({ level: 30, msg: `received ${signal}, draining` }));
  // Hard stop if draining hangs, so the orchestrator is never blocked.
  setTimeout(() => process.exit(1), 10_000).unref();
  await running.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error(JSON.stringify({ level: 50, msg: 'unhandledRejection', err: String(err) }));
});
