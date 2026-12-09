import { z } from 'zod';
import type { Pool } from 'pg';
import {
  amountSchema,
  currencySchema,
  providerIdentifierSchema,
  providerTimestampSchema,
  canonicalProviderTimestamp,
} from '../common/validation';
export interface Payment {
  providerReference: string;
  amountMinor: string;
  currency: string;
  succeededAt: string;
}
const reportSchema = z
  .object({
    payments: z
      .array(
        z
          .object({
            providerReference: providerIdentifierSchema,
            amountMinor: amountSchema,
            currency: currencySchema,
            succeededAt: providerTimestampSchema,
          })
          .strict(),
      )
      .max(100000),
  })
  .strict()
  .superRefine((report, ctx) => {
    const refs = new Set<string>();
    for (const payment of report.payments) {
      if (refs.has(payment.providerReference))
        ctx.addIssue({ code: 'custom', message: 'Duplicate provider reference' });
      refs.add(payment.providerReference);
    }
  });
export function utcDay(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Date must be YYYY-MM-DD');
  const start = new Date(`${date}T00:00:00.000Z`);
  if (
    !Number.isFinite(start.getTime()) ||
    start.getUTCFullYear() < 1 ||
    start.toISOString().slice(0, 10) !== date
  )
    throw new Error('Invalid UTC date');
  return { start, end: new Date(start.getTime() + 86400000) };
}
export function parseReport(input: unknown): Payment[] {
  return reportSchema.parse(input).payments.map((p) => ({
    ...p,
    amountMinor: String(p.amountMinor),
    succeededAt: canonicalProviderTimestamp(p.succeededAt),
  }));
}
export function comparePayments(date: string, internal: Payment[], provider: Payment[]) {
  const { start, end } = utcDay(date);
  const within = (p: Payment) => new Date(p.succeededAt) >= start && new Date(p.succeededAt) < end;
  const sort = (a: Payment, b: Payment) =>
    a.providerReference < b.providerReference
      ? -1
      : a.providerReference > b.providerReference
        ? 1
        : 0;
  const left = internal.filter(within).sort(sort);
  const right = provider.filter(within).sort(sort);
  const im = new Map(left.map((v) => [v.providerReference, v]));
  const pm = new Map(right.map((v) => [v.providerReference, v]));
  if (im.size !== left.length || pm.size !== right.length)
    throw new Error('Duplicate provider reference');
  const missingInternally = right.filter((p) => !im.has(p.providerReference));
  const missingFromProvider = left.filter((p) => !pm.has(p.providerReference));
  const amountMismatches: {
    providerReference: string;
    internalAmountMinor: string;
    providerAmountMinor: string;
  }[] = [];
  const currencyMismatches: {
    providerReference: string;
    internalCurrency: string;
    providerCurrency: string;
  }[] = [];
  for (const p of left) {
    const other = pm.get(p.providerReference);
    if (!other) continue;
    if (BigInt(p.amountMinor) !== BigInt(other.amountMinor))
      amountMismatches.push({
        providerReference: p.providerReference,
        internalAmountMinor: p.amountMinor,
        providerAmountMinor: other.amountMinor,
      });
    if (p.currency !== other.currency)
      currencyMismatches.push({
        providerReference: p.providerReference,
        internalCurrency: p.currency,
        providerCurrency: other.currency,
      });
  }
  const summary = {
    missingInternally: missingInternally.length,
    missingFromProvider: missingFromProvider.length,
    amountMismatches: amountMismatches.length,
    currencyMismatches: currencyMismatches.length,
  };
  return {
    date,
    status: Object.values(summary).some((n) => n > 0) ? 'MISMATCH' : 'MATCH',
    internalPaymentCount: left.length,
    providerPaymentCount: right.length,
    missingInternally,
    missingFromProvider,
    amountMismatches,
    currencyMismatches,
    summary,
  };
}
export async function reconcile(pool: Pool, date: string, input: unknown) {
  const { start, end } = utcDay(date);
  const report = parseReport(input);
  const result = await pool.query<{
    provider_reference: string;
    amount_minor: string;
    currency: string;
    succeeded_at: string;
  }>(
    `SELECT provider_reference,amount_minor,currency,
      to_char(succeeded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS succeeded_at
      FROM topups WHERE succeeded_at >= $1 AND succeeded_at < $2`,
    [start, end],
  );
  return comparePayments(
    date,
    result.rows.map((p) => ({
      providerReference: p.provider_reference,
      amountMinor: p.amount_minor,
      currency: p.currency,
      succeededAt: canonicalProviderTimestamp(p.succeeded_at),
    })),
    report,
  );
}
