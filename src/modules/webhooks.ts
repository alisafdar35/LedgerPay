import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { AppError } from '../common/errors';
import { logger } from '../common/logger';
import { canonicalProviderTimestamp, eventSchema, type ProviderEvent } from '../common/validation';

// Canonical payload detects contract conflicts without treating JSON field order as a different event.
export function eventHash(event: ProviderEvent) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        event.eventId,
        event.type,
        event.providerReference,
        event.amountMinor,
        event.currency,
        canonicalProviderTimestamp(event.occurredAt),
        event.type === 'payment.refunded' ? event.refundId : null,
      ]),
    )
    .digest('hex');
}
export async function acceptEvent(pool: Pool, event: ProviderEvent) {
  const hash = eventHash(event);
  // A single autocommitted INSERT is durable before this promise resolves.
  const result = await pool.query(
    `INSERT INTO webhook_events(event_id,provider_reference,payload,payload_hash)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING event_id`,
    [event.eventId, event.providerReference, event, hash],
  );
  if (!result.rowCount) {
    const existing = await pool.query<{ payload: unknown }>(
      'SELECT payload FROM webhook_events WHERE event_id=$1',
      [event.eventId],
    );
    // Old accepted events used millisecond hashes. Compare their retained payload at
    // full supported precision rather than rejecting genuine retries after an upgrade.
    // Even a matching old hash can hide a changed submillisecond timestamp.
    const original = eventSchema.safeParse(existing.rows[0]?.payload);
    if (!original.success || eventHash(original.data) !== hash) {
      logger.warn(
        { eventId: event.eventId, code: 'EVENT_ID_CONFLICT' },
        'Provider event identity conflict',
      );
      throw new AppError(
        409,
        'EVENT_ID_CONFLICT',
        'The event ID was reused with a different payload.',
      );
    }
  }
  logger.info({ eventId: event.eventId, duplicate: !result.rowCount }, 'Webhook durably accepted');
  return { accepted: true, duplicate: !result.rowCount };
}
