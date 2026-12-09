import express from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import type { Pool } from 'pg';
import { z, ZodError } from 'zod';
import { monetaryJsonReviver, parseJson } from './common/json';
import { logger } from './common/logger';
import { AppError, errorBody, sqlCode } from './common/errors';
import { eventSchema, topupSchema, transferSchema, uuidSchema } from './common/validation';
import { MockPaymentProvider, validSignature } from './providers/mock';
import { acceptEvent } from './modules/webhooks';
import { transfer } from './modules/transfers';
import { createTopup } from './modules/topups';
import { type StoredResponse } from './modules/idempotency';
import { readWallet, readWalletLedger } from './modules/wallets';

function idempotencyKey(req: Request, required: boolean): string | undefined {
  const key = req.get('Idempotency-Key');
  if (key === undefined && !required) return undefined;
  if (!key) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key is required.');
  if (!/^[\x21-\x7E]{1,128}$/.test(key))
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Idempotency-Key must contain 1–128 visible ASCII characters.',
    );
  return key;
}
function send(res: Response, response: StoredResponse) {
  res.status(response.status).set(response.headers).send(response.body);
}
export function createApp(pool: Pool, secret: string) {
  const app = express();
  const provider = new MockPaymentProvider(secret);
  app.disable('x-powered-by');
  app.disable('etag');
  app.use(helmet());
  app.use((req, res, next) => {
    const requestId = randomUUID();
    res.set('X-Request-Id', requestId);
    const start = performance.now();
    res.on('finish', () =>
      logger.info(
        {
          requestId,
          method: req.method,
          path: req.route?.path ?? 'unmatched',
          status: res.statusCode,
          durationMs: Math.round(performance.now() - start),
        },
        'Request completed',
      ),
    );
    next();
  });
  app.post(
    '/webhooks/provider',
    express.raw({ type: 'application/json', limit: '32kb', inflate: false }),
    async (req, res) => {
      if (!req.is('application/json') || !Buffer.isBuffer(req.body))
        throw new AppError(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Use application/json without compression.',
        );
      if (!validSignature(req.body, req.get('X-Provider-Signature'), secret))
        throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'The webhook signature is invalid.');
      let parsed: unknown;
      try {
        if (!isUtf8(req.body)) throw new Error('Invalid UTF-8');
        parsed = parseJson(req.body.toString('utf8'));
      } catch {
        throw new AppError(400, 'VALIDATION_ERROR', 'The body must be valid JSON.');
      }
      const event = eventSchema.parse(parsed);
      res.status(200).json(await acceptEvent(pool, event));
    },
  );
  app.use(express.json({ limit: '16kb', strict: true, reviver: monetaryJsonReviver }));
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ready' });
    } catch {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'The database is unavailable.');
    }
  });
  app.get('/wallets/:userId', async (req, res) => {
    const userId = uuidSchema.parse(req.params.userId);
    res.json(await readWallet(pool, userId));
  });
  app.get('/wallets/:userId/ledger', async (req, res) => {
    const userId = uuidSchema.parse(req.params.userId);
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(25),
        offset: z.coerce.number().int().min(0).max(100000).default(0),
      })
      .strict()
      .parse(req.query);
    res.json(await readWalletLedger(pool, userId, query.limit, query.offset));
  });
  app.post('/transfers', async (req, res) => {
    const key = idempotencyKey(req, true)!;
    send(res, await transfer(pool, transferSchema.parse(req.body), key));
  });
  app.post('/topups', async (req, res) => {
    const key = idempotencyKey(req, false);
    send(res, await createTopup(pool, topupSchema.parse(req.body), provider, key));
  });
  app.use((_req, _res, next) =>
    next(new AppError(404, 'NOT_FOUND', 'The endpoint does not exist.')),
  );
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    let mapped: AppError;
    if (error instanceof AppError) mapped = error;
    else if (error instanceof ZodError) {
      const amount = error.issues.some((issue) => issue.path.includes('amountMinor'));
      mapped = new AppError(
        400,
        amount ? 'INVALID_AMOUNT' : 'VALIDATION_ERROR',
        amount
          ? 'amountMinor must be a positive safe integer.'
          : 'The request does not match the expected schema.',
      );
    } else if (
      typeof error === 'object' &&
      error !== null &&
      'type' in error &&
      [
        'entity.too.large',
        'entity.parse.failed',
        'encoding.unsupported',
        'charset.unsupported',
      ].includes(String(error.type))
    ) {
      const type = String(error.type);
      mapped = new AppError(
        type === 'entity.too.large' ? 413 : type.includes('unsupported') ? 415 : 400,
        'VALIDATION_ERROR',
        'Invalid, unsupported, or excessive request body.',
      );
    } else {
      const code = sqlCode(error);
      const unavailable =
        code === '57014' ||
        code === '55P03' ||
        /^(08|53|57|58)/.test(code ?? '') ||
        (error instanceof Error && /connect|timeout|terminated/i.test(error.message));
      mapped = new AppError(
        unavailable ? 503 : 500,
        unavailable ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_SERVER_ERROR',
        unavailable
          ? 'The operation could not be confirmed. Retry with the same idempotency key.'
          : 'An internal error occurred.',
      );
      logger.error({ code: code ?? 'UNKNOWN' }, 'Request failed');
    }
    res.status(mapped.status).json(errorBody(mapped));
  };
  app.use(errors);
  return app;
}
