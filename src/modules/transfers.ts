import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AppError } from '../common/errors';
import { canonicalTransfer, type TransferInput } from '../common/validation';
import { idempotent } from './idempotency';
import { balances, findWallet, lockWallets, post, recoverDebt } from './ledger';

export function transfer(pool: Pool, input: TransferInput, key: string) {
  return idempotent(pool, 'transfers', key, canonicalTransfer(input), async (client) => {
    if (input.fromUserId === input.toUserId)
      throw new AppError(400, 'SELF_TRANSFER_NOT_ALLOWED', 'Sender and recipient must differ.');
    const from = await findWallet(client, input.fromUserId);
    const to = await findWallet(client, input.toUserId);
    if (from.currency !== input.currency || to.currency !== input.currency)
      throw new AppError(
        422,
        'CURRENCY_MISMATCH',
        'Both wallets must match the requested currency.',
      );
    await lockWallets(client, [from.id, to.id]);
    const amount = BigInt(input.amountMinor);
    if ((await balances(client, from)).available < amount)
      throw new AppError(409, 'INSUFFICIENT_FUNDS', 'The wallet has insufficient available funds.');
    const id = randomUUID();
    const result = await client.query<{ created_at: Date }>(
      `INSERT INTO transfers
      (id,from_wallet_id,to_wallet_id,amount_minor,currency) VALUES($1,$2,$3,$4,$5) RETURNING created_at`,
      [id, from.id, to.id, amount.toString(), input.currency],
    );
    await post(
      client,
      from.account_id,
      to.account_id,
      amount,
      input.currency,
      'transfer',
      id,
      'transfer',
    );
    await recoverDebt(client, to, 'transfer', id);
    return {
      reference: id,
      body: {
        id,
        ...input,
        amountMinor: amount.toString(),
        createdAt: result.rows[0]!.created_at.toISOString(),
      },
    };
  });
}
