import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../common/errors';
import { canonicalTopup, type TopupInput } from '../common/validation';
import type { PaymentProvider } from '../providers/mock';
import { idempotent, jsonResponse } from './idempotency';
import { findWallet } from './ledger';
import { transaction } from '../database/transaction';

export function createTopup(
  pool: Pool,
  input: TopupInput,
  provider: PaymentProvider,
  key?: string,
) {
  const execute = async (client: PoolClient) => {
    const wallet = await findWallet(client, input.userId);
    if (wallet.currency !== input.currency)
      throw new AppError(422, 'CURRENCY_MISMATCH', 'The wallet must match the requested currency.');
    const id = randomUUID();
    const providerReference = provider.createReference();
    const result = await client.query<{ created_at: Date }>(
      `INSERT INTO topups
      (id,provider_reference,user_id,wallet_id,amount_minor,currency) VALUES($1,$2,$3,$4,$5,$6) RETURNING created_at`,
      [id, providerReference, input.userId, wallet.id, String(input.amountMinor), input.currency],
    );
    return {
      reference: id,
      body: {
        id,
        providerReference,
        ...input,
        amountMinor: String(input.amountMinor),
        status: 'PENDING',
        createdAt: result.rows[0]!.created_at.toISOString(),
        succeededAt: null,
      },
    };
  };
  return key
    ? idempotent(pool, 'topups', key, canonicalTopup(input), execute)
    : transaction(pool, async (client) => jsonResponse(201, (await execute(client)).body));
}
