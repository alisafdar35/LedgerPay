import { z } from 'zod';
export const currencySchema = z.enum(['NGN', 'USD']);
export const amountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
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
  eventId: z.string().min(1).max(128),
  providerReference: z.string().min(1).max(128),
  amountMinor: amountSchema,
  currency: currencySchema,
  occurredAt: z.string().datetime({ offset: true }),
};
export const eventSchema = z.discriminatedUnion('type', [
  z.object({ ...eventBase, type: z.literal('payment.succeeded') }).strict(),
  z
    .object({
      ...eventBase,
      type: z.literal('payment.refunded'),
      refundId: z.string().min(1).max(128),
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
