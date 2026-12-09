import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../config';
import { logger } from '../common/logger';
import { createPool } from '../database/pool';
import { WebhookWorker } from './webhook-worker';
const config = loadConfig();
const pool = createPool(config.DATABASE_URL, 'ledgerpay-worker');
const worker = new WebhookWorker(pool);
let stopping = false;
const controller = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    stopping = true;
    controller.abort();
  });
async function main() {
  try {
    while (!stopping) {
      try {
        await worker.drain(50, () => stopping);
      } catch {
        logger.error({ code: 'WORKER_DATABASE_FAILURE' }, 'Worker iteration failed');
      }
      if (!stopping)
        await delay(config.WORKER_POLL_MS, undefined, { signal: controller.signal }).catch(
          () => undefined,
        );
    }
  } finally {
    await pool.end();
    logger.info('Worker stopped');
  }
}
void main().catch(() => {
  process.exitCode = 1;
});
