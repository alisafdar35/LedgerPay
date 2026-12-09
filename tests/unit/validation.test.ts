import { randomUUID } from 'node:crypto';
import { parseReport, utcDay, comparePayments } from '../../src/modules/reconciliation';
import { canonicalTransfer, transferSchema, eventSchema } from '../../src/common/validation';
import { MockPaymentProvider, validSignature } from '../../src/providers/mock';
import { environmentSchema } from '../../src/config';
const payment = {
  providerReference: 'reference',
  amountMinor: 100,
  currency: 'NGN',
  succeededAt: '2026-01-15T00:00:00Z',
};
test('canonical validation normalizes UUID case and property order', () => {
  const fromUserId = randomUUID();
  const toUserId = randomUUID();
  const first = transferSchema.parse({ fromUserId, toUserId, amountMinor: 100, currency: 'NGN' });
  const second = transferSchema.parse({
    currency: 'NGN',
    amountMinor: 100,
    toUserId,
    fromUserId: fromUserId.toUpperCase(),
  });
  expect(canonicalTransfer(first)).toBe(canonicalTransfer(second));
});
test('report duplicate references are rejected rather than overwritten', () => {
  expect(() => parseReport({ payments: [payment, payment] })).toThrow();
});
test.each(['2026-02-30', '2026-13-01', '2026-1-15', 'garbage'])(
  'invalid day %s is rejected',
  (date) => {
    expect(() => utcDay(date)).toThrow();
  },
);
test('report rejects unsafe money, invalid timestamps and additional fields', () => {
  for (const altered of [
    { ...payment, amountMinor: Number.MAX_SAFE_INTEGER + 1 },
    { ...payment, succeededAt: 'bad' },
    { ...payment, other: 1 },
  ])
    expect(() => parseReport({ payments: [altered] })).toThrow();
});
test('comparison rejects duplicate data and is deterministic', () => {
  const parsed = parseReport({ payments: [payment] });
  expect(() => comparePayments('2026-01-15', [...parsed, ...parsed], [])).toThrow();
  expect(comparePayments('2026-01-15', parsed, parsed).status).toBe('MATCH');
});
test('mock generates signed success and incremental refund events without network access', () => {
  const provider = new MockPaymentProvider('local-only-unit-test-secret');
  const reference = provider.createReference();
  const success = provider.event({
    type: 'payment.succeeded',
    providerReference: reference,
    amountMinor: 100,
    currency: 'NGN',
  });
  const refund = provider.event({
    type: 'payment.refunded',
    providerReference: reference,
    amountMinor: 50,
    currency: 'NGN',
    refundId: 'r',
  });
  expect(eventSchema.parse(success)).toEqual(success);
  expect(eventSchema.parse(refund)).toEqual(refund);
  const raw = Buffer.from(JSON.stringify(success));
  expect(validSignature(raw, provider.sign(raw), 'local-only-unit-test-secret')).toBe(true);
  expect(validSignature(Buffer.from('{}'), provider.sign(raw), 'local-only-unit-test-secret')).toBe(
    false,
  );
});
test('environment rejects missing secrets and invalid database URLs', () => {
  expect(environmentSchema.safeParse({}).success).toBe(false);
  expect(
    environmentSchema.safeParse({
      DATABASE_URL: 'https://example.com',
      WEBHOOK_SECRET: 'x'.repeat(30),
    }).success,
  ).toBe(false);
  expect(
    environmentSchema.safeParse({
      DATABASE_URL: 'postgresql://localhost/ledgerpay',
      WEBHOOK_SECRET: 'x'.repeat(30),
    }).success,
  ).toBe(true);
});

test('report JSON parsing preserves the ability to reject fractional amounts that round to integers', async () => {
  const { parseJson } = await import('../../src/common/json');
  const raw = JSON.stringify({ payments: [payment] }).replace(
    '"amountMinor":100',
    '"amountMinor":9007199254740990.5',
  );
  expect(() => parseReport(parseJson(raw))).toThrow();
});
