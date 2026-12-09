import { createApp } from './app';
import { loadConfig } from './config';
import { createPool } from './database/pool';
import { logger } from './common/logger';
const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const server = createApp(pool, config.WEBHOOK_SECRET).listen(config.PORT, () =>
  logger.info({ port: config.PORT }, 'API listening'),
);
server.requestTimeout = 30000;
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;
let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  logger.info('API shutting down');
  const deadline = setTimeout(() => {
    server.closeAllConnections();
    process.exitCode = 1;
  }, 25000);
  deadline.unref();
  server.close(() => {
    void pool
      .end()
      .then(() => clearTimeout(deadline))
      .catch(() => {
        process.exitCode = 1;
      });
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
