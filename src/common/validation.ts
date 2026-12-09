import { z } from 'zod';
export const currencySchema = z.enum(['NGN', 'USD']);
export const amountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const providerIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) => !value.includes('\u0000') && Buffer.from(value, 'utf8').toString('utf8') === value,
    'Use well-formed Unicode without NUL.',
  );
// Retain provider precision in identity hashes, then explicitly floor PostgreSQL's
// representation to microseconds so rounding cannot move a payment to another UTC day.
export const providerTimestampSchema = z
  .string()
  .datetime({ offset: true })
  .refine((value) => {
    const date = new Date(value);
    return (
      Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999
    );
  }, 'Use an ISO timestamp whose UTC year is in 0001–9999.');
export function canonicalProviderTimestamp(value: string): string {
  providerTimestampSchema.parse(value);
  const fraction = (value.match(/\.(\d+)/)?.[1] ?? '').replace(/0+$/, '').padEnd(3, '0');
  // Offsets have minute precision, so conversion to UTC preserves the fractional second.
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, `.${fraction}Z`);
}
export function postgresProviderTimestamp(value: string): string {
  return canonicalProviderTimestamp(value).replace(/(\.\d{6})\d+(?=Z$)/, '$1');
}
export const uuidSchema = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
export const transferSchema = z
  .object({
    fromUserId: uuidSchema,
    toUserId: uuidSchema,
    amountMinor: amountSchema,
    currency: currencySchema,
  })
  .strict();
export const topupSchema = z
  .object({
    userId: uuidSchema,
    amountMinor: amountSchema,
    currency: currencySchema,
  })
  .strict();
const eventBase = {
  eventId: providerIdentifierSchema,
  providerReference: providerIdentifierSchema,
  amountMinor: amountSchema,
  currency: currencySchema,
  occurredAt: providerTimestampSchema,
};
export const eventSchema = z.discriminatedUnion('type', [
  z.object({ ...eventBase, type: z.literal('payment.succeeded') }).strict(),
  z
    .object({
      ...eventBase,
      type: z.literal('payment.refunded'),
      refundId: providerIdentifierSchema,
    })
    .strict(),
]);
export type ProviderEvent = z.infer<typeof eventSchema>;
export type TransferInput = z.infer<typeof transferSchema>;
export type TopupInput = z.infer<typeof topupSchema>;
export type Currency = z.infer<typeof currencySchema>;
// Fixed validated field order makes property ordering and UUID casing irrelevant.
export function canonicalTransfer(v: TransferInput): string {
  return JSON.stringify([v.fromUserId, v.toUserId, v.amountMinor, v.currency]);
}
export function canonicalTopup(v: TopupInput): string {
  return JSON.stringify([v.userId, v.amountMinor, v.currency]);
}
