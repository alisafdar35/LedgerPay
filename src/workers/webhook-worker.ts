import type { Pool, PoolClient } from 'pg';
import { logger } from '../common/logger';
import { sqlCode } from '../common/errors';
import {
  eventSchema,
  postgresProviderTimestamp,
  type Currency,
  type ProviderEvent,
} from '../common/validation';
import { transaction } from '../database/transaction';
import {
  balances,
  lockWallets,
  post,
  recoverDebt,
  settlement,
  type Wallet,
} from '../modules/ledger';

interface InboxEvent {
  event_id: string;
  provider_reference: string;
  payload: unknown;
  attempts: number;
}
interface Topup {
  id: string;
  wallet_id: string;
  amount_minor: string;
  currency: Currency;
  status: string;
  refunded_minor: string;
  succeeded_at: Date | null;
}
class InvalidEvent extends Error {}

async function mark(client: PoolClient, id: string, status: string, error: string | null = null) {
  await client.query(
    `UPDATE webhook_events SET status=$2,last_error=$3,
    attempts=attempts+1,processed_at=CASE WHEN $2 IN ('PROCESSED','INVALID','DEAD') THEN clock_timestamp() ELSE NULL END,
    next_retry_at=clock_timestamp()+interval '30 seconds' WHERE event_id=$1`,
    [id, status, error],
  );
  if (status === 'DEFERRED') logger.info({ eventId: id }, 'Webhook deferred awaiting success');
  if (status === 'INVALID') logger.warn({ eventId: id, code: error }, 'Invalid provider event');
}
async function validatedPayload(client: PoolClient, inbox: InboxEvent) {
  const parsed = eventSchema.safeParse(inbox.payload);
  if (!parsed.success) {
    await mark(client, inbox.event_id, 'INVALID', 'INVALID_STORED_PAYLOAD');
    return undefined;
  }
  if (
    parsed.data.eventId !== inbox.event_id ||
    parsed.data.providerReference !== inbox.provider_reference
  ) {
    await mark(client, inbox.event_id, 'INVALID', 'INBOX_IDENTITY_MISMATCH');
    return undefined;
  }
  return parsed.data;
}
async function applyRefund(
  client: PoolClient,
  topup: Topup,
  wallet: Wallet,
  event: Extract<ProviderEvent, { type: 'payment.refunded' }>,
) {
  const previous = await client.query<{ amount_minor: string }>(
    'SELECT amount_minor FROM refunds WHERE topup_id=$1 AND refund_id=$2',
    [topup.id, event.refundId],
  );
  if (previous.rows[0]) {
    if (BigInt(previous.rows[0].amount_minor) !== BigInt(event.amountMinor))
      throw new InvalidEvent('REFUND_ID_CONFLICT');
    return;
  }
  const amount = BigInt(event.amountMinor);
  if (BigInt(topup.refunded_minor) + amount > BigInt(topup.amount_minor))
    throw new InvalidEvent('EXCESSIVE_REFUND');
  const available = (await balances(client, wallet)).available;
  const recovered = available < amount ? available : amount;
  const providerAccount = await settlement(client, topup.currency);
  // JSON tuple encoding prevents ambiguous composite business references.
  const reference = JSON.stringify([topup.id, event.refundId]);
  if (recovered > 0n)
    await post(
      client,
      wallet.account_id,
      providerAccount,
      recovered,
      topup.currency,
      'refund',
      reference,
      'wallet_recovery',
    );
  if (amount > recovered)
    await post(
      client,
      wallet.receivable_account_id,
      providerAccount,
      amount - recovered,
      topup.currency,
      'refund',
      reference,
      'receivable',
    );
  await client.query(
    'INSERT INTO refunds(topup_id,refund_id,amount_minor,event_id) VALUES($1,$2,$3,$4)',
    [topup.id, event.refundId, amount.toString(), event.eventId],
  );
  topup.refunded_minor = (BigInt(topup.refunded_minor) + amount).toString();
  topup.status = topup.refunded_minor === topup.amount_minor ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
  await client.query('UPDATE topups SET refunded_minor=$2,status=$3 WHERE id=$1', [
    topup.id,
    topup.refunded_minor,
    topup.status,
  ]);
}
async function refundEvent(client: PoolClient, topup: Topup, wallet: Wallet, event: ProviderEvent) {
  if (event.type !== 'payment.refunded') return;
  // Validation failures precede mutations in applyRefund.
  try {
    if (event.currency !== topup.currency) throw new InvalidEvent('CURRENCY_MISMATCH');
    await applyRefund(client, topup, wallet, event);
    await mark(client, event.eventId, 'PROCESSED');
  } catch (error) {
    if (!(error instanceof InvalidEvent)) throw error;
    await mark(client, event.eventId, 'INVALID', error.message);
  }
}

export class WebhookWorker {
  constructor(private readonly pool: Pool) {}
  async processNext(): Promise<boolean> {
    const candidates = await this.pool.query<InboxEvent>(`SELECT event_id,provider_reference FROM (
        SELECT DISTINCT ON (provider_reference) event_id,provider_reference,next_retry_at,received_at
        FROM webhook_events WHERE status IN ('PENDING','DEFERRED') AND next_retry_at<=clock_timestamp()
        ORDER BY provider_reference,next_retry_at,received_at,event_id
      ) due_payments ORDER BY next_retry_at,received_at,event_id LIMIT 20`);
    for (const candidate of candidates.rows) {
      try {
        const processed = await transaction(this.pool, async (client) => {
          // Serialize all events for this provider payment before locking inbox rows.
          // Hash collisions only serialize unrelated payments; they cannot weaken correctness.
          const lock = await client.query<{ locked: boolean }>(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',
            [candidate.provider_reference],
          );
          if (!lock.rows[0]!.locked) return false;
          const selected = await client.query<InboxEvent>(
            `SELECT * FROM webhook_events
            WHERE event_id=$1 AND status IN ('PENDING','DEFERRED') AND next_retry_at<=clock_timestamp()
            FOR UPDATE SKIP LOCKED`,
            [candidate.event_id],
          );
          const inbox = selected.rows[0];
          if (!inbox) return false;
          const event = await validatedPayload(client, inbox);
          if (!event) return true;
          const result = await client.query<Topup>(
            'SELECT * FROM topups WHERE provider_reference=$1 FOR UPDATE',
            [event.providerReference],
          );
          const topup = result.rows[0];
          if (!topup) {
            await mark(client, event.eventId, 'INVALID', 'UNKNOWN_PROVIDER_REFERENCE');
            return true;
          }
          if (
            topup.currency !== event.currency ||
            (event.type === 'payment.succeeded' &&
              BigInt(topup.amount_minor) !== BigInt(event.amountMinor))
          ) {
            await mark(client, event.eventId, 'INVALID', 'PROVIDER_PAYMENT_MISMATCH');
            return true;
          }
          if (event.type === 'payment.refunded' && !topup.succeeded_at) {
            // Reject impossible individual refunds now, retain legitimate ones until success.
            if (BigInt(event.amountMinor) > BigInt(topup.amount_minor))
              await mark(client, event.eventId, 'INVALID', 'EXCESSIVE_REFUND');
            else await mark(client, event.eventId, 'DEFERRED');
            return true;
          }
          await lockWallets(client, [topup.wallet_id]);
          const wallet = (
            await client.query<Wallet>('SELECT * FROM wallets WHERE id=$1', [topup.wallet_id])
          ).rows[0]!;
          if (event.type === 'payment.refunded') {
            await refundEvent(client, topup, wallet, event);
            return true;
          }
          if (!topup.succeeded_at) {
            await post(
              client,
              await settlement(client, topup.currency),
              wallet.account_id,
              BigInt(topup.amount_minor),
              topup.currency,
              'topup',
              topup.id,
              'credit',
            );
            await client.query("UPDATE topups SET succeeded_at=$2,status='SUCCEEDED' WHERE id=$1", [
              topup.id,
              postgresProviderTimestamp(event.occurredAt),
            ]);
            topup.succeeded_at = new Date(event.occurredAt);
            topup.status = 'SUCCEEDED';
            // Do not recover prior debt until already-known refunds have reduced this credit.
            const refunds = await client.query<InboxEvent>(
              `SELECT * FROM webhook_events
              WHERE provider_reference=$1 AND status IN ('PENDING','DEFERRED') AND payload->>'type'='payment.refunded'
              ORDER BY received_at,event_id FOR UPDATE`,
              [event.providerReference],
            );
            for (const refund of refunds.rows) {
              const payload = await validatedPayload(client, refund);
              if (payload) await refundEvent(client, topup, wallet, payload);
            }
            await recoverDebt(client, wallet, 'topup', topup.id);
          }
          await mark(client, event.eventId, 'PROCESSED');
          return true;
        });
        if (processed) {
          logger.info({ eventId: candidate.event_id }, 'Webhook processing committed');
          return true;
        }
      } catch (error) {
        // The financial transaction rolled back. Record safe retry metadata separately.
        // Recheck terminal state: COMMIT may have succeeded despite a transport failure.
        const code = sqlCode(error);
        const retryable =
          !code ||
          /^(08|53|57|58)/.test(code) ||
          ['40001', '40P01', '55P03', '57014'].includes(code);
        const failure = await this.pool.query<{ status: string; failure_count: number }>(
          `UPDATE webhook_events SET attempts=attempts+1,failure_count=failure_count+1,
          status=CASE WHEN NOT $3::boolean OR failure_count+1>=8 THEN 'DEAD' ELSE 'PENDING' END,
          last_error=$2,next_retry_at=clock_timestamp()+LEAST(300,power(2,LEAST(failure_count+1,8))) * interval '1 second'
          WHERE event_id=$1 AND status IN ('PENDING','DEFERRED') RETURNING status,failure_count`,
          [
            candidate.event_id,
            retryable ? 'TRANSIENT_PROCESSING_FAILURE' : 'PERMANENT_PROCESSING_FAILURE',
            retryable,
          ],
        );
        logger.error(
          {
            eventId: candidate.event_id,
            code,
            retryable,
            status: failure.rows[0]?.status ?? 'ALREADY_TERMINAL',
            failureCount: failure.rows[0]?.failure_count,
          },
          'Webhook processing failed; permanent errors or retry exhaustion require review',
        );
        return true;
      }
    }
    return false;
  }
  async drain(limit = 100, shouldStop: () => boolean = () => false): Promise<number> {
    let count = 0;
    while (count < limit && !shouldStop() && (await this.processNext())) count++;
    return count;
  }
}
