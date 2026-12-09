import express from 'express';
import { createApp } from '../../src/app';
import { createPool } from '../../src/database/pool';
import { WebhookWorker } from '../../src/workers/webhook-worker';

const url = process.env.TEST_DATABASE_URL;
if (!url || !new URL(url).pathname.endsWith('_test'))
  throw new Error('Isolated test database required');
const pool = createPool(url, process.env.AUDIT_APPLICATION_NAME);
if (process.env.AUDIT_MODE === 'worker') {
  process.send?.({ started: true });
  void new WebhookWorker(pool)
    .processNext()
    .then(async (processed) => {
      process.send?.({ processed });
      await pool.end();
      process.disconnect();
    })
    .catch(async () => {
      await pool.end();
      process.exitCode = 1;
      process.disconnect();
    });
} else {
  const app = express();
  if (process.env.AUDIT_HOLD_RESPONSE === 'true')
    app.use((req, res, next) => {
      if (req.path === '/transfers')
        res.send = (body: unknown) => {
          process.send?.({ heldBody: body, status: res.statusCode });
          return res;
        };
      next();
    });
  app.use(createApp(pool, process.env.WEBHOOK_SECRET!));
  const server = app.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address && typeof address === 'object') process.send?.({ port: address.port });
  });
  process.on('SIGTERM', () =>
    server.close(() => {
      void pool.end().then(() => process.disconnect());
    }),
  );
}
