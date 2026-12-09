import { z } from 'zod';

export const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z
    .string()
    .url()
    .refine((s) => /^postgres(ql)?:/.test(s)),
  WEBHOOK_SECRET: z.string().min(24),
  LOG_LEVEL: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug']).default('info'),
  WORKER_POLL_MS: z.coerce.number().int().min(100).max(60000).default(1000),
});
export function loadConfig() {
  return environmentSchema.parse(process.env);
}
