import { createPool } from '../database/pool';
import { seed, USERS } from '../database/seed';
import { createTopup } from '../modules/topups';
import { acceptEvent } from '../modules/webhooks';
import { MockPaymentProvider } from '../providers/mock';
import { WebhookWorker } from '../workers/webhook-worker';
import { setTimeout as delay } from 'node:timers/promises';
const fixtures = [
  ['demo-match', 10000],
  ['demo-internal-only', 7000],
  ['demo-amount', 5000],
  ['demo-currency', 8000],
] as const;
class FixtureProvider extends MockPaymentProvider {
  constructor(private readonly reference: string) {
    super('local-only-fixture-secret');
  }
  createReference() {
    return this.reference;
  }
}
async function main() {
  if (!process.env.DATABASE_URL || process.env.NODE_ENV === 'production')
    throw new Error('Development database required');
  const pool = createPool(process.env.DATABASE_URL);
  try {
    await seed(pool, false);
    for (const [reference, amount] of fixtures) {
      await createTopup(
        pool,
        { userId: USERS.alice, amountMinor: amount, currency: 'NGN' },
        new FixtureProvider(reference),
        reference,
      );
      await acceptEvent(pool, {
        eventId: `${reference}-success`,
        type: 'payment.succeeded',
        providerReference: reference,
        amountMinor: amount,
        currency: 'NGN',
        occurredAt: '2026-01-15T12:00:00.000Z',
      });
    }
    const worker = new WebhookWorker(pool);
    const deadline = Date.now() + 5000;
    for (;;) {
      await worker.drain();
      const confirmed = await pool.query(
        'SELECT id FROM topups WHERE provider_reference=ANY($1::text[]) AND succeeded_at IS NOT NULL',
        [fixtures.map(([reference]) => reference)],
      );
      if (confirmed.rowCount === fixtures.length) break;
      if (Date.now() >= deadline) throw new Error('Fixture payments are not yet confirmed');
      await delay(50);
    }
    console.log('Reconciliation fixture ready for 2026-01-15');
  } finally {
    await pool.end();
  }
}
void main().catch(() => {
  console.error('Reconciliation fixture failed.');
  process.exitCode = 1;
});
