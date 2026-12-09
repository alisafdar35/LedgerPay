import pino from 'pino';
export const logger = pino(
  {
    level: process.env.LOG_LEVEL ?? 'info',
    redact: ['password', 'secret', 'authorization', 'DATABASE_URL', 'WEBHOOK_SECRET'],
  },
  pino.destination(2),
);
