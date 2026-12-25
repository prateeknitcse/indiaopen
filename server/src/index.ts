import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { errorFields, log, setLogLevel } from './log.js';

const config = loadConfig();
setLogLevel(config.LOG_LEVEL);

const app = await createApp(config);
app.server.listen(config.PORT, config.HOST, () => {
  log.info('krikbuzz live listening', { port: config.PORT, env: config.NODE_ENV, instance: app.ctx.instanceId });
});

// Optional self-ping for hosts that sleep idle services (the demo match must stay live).
if (config.KEEPALIVE_URL) {
  const ping = () => fetch(config.KEEPALIVE_URL!, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  setInterval(ping, 10 * 60_000).unref();
}

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  try {
    await app.close();
  } catch (err) {
    log.error('error during shutdown', errorFields(err));
  }
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (err) => log.error('unhandled rejection', errorFields(err)));
