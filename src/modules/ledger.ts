import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Currency } from '../common/validation';
import { AppError } from '../common/errors';

export interface Wallet {
  id: string;
  user_id: string;
  currency: Currency;
  account_id: string;
  receivable_account_id: string;
}
export async function findWallet(client: PoolClient, userId: string): Promise<Wallet> {
  const user = await client.query('SELECT id FROM users WHERE id=$1', [userId]);
  if (!user.rowCount) throw new AppError(404, 'USER_NOT_FOUND', 'The user does not exist.');
  const result = await client.query<Wallet>('SELECT * FROM wallets WHERE user_id=$1', [userId]);
  if (!result.rows[0]) throw new AppError(404, 'WALLET_NOT_FOUND', 'The wallet does not exist.');
  return result.rows[0];
}
export async function lockWallets(client: PoolClient, ids: string[]): Promise<void> {
  await client.query('SELECT id FROM wallets WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [
    ids,
  ]);
}
export async function balances(client: PoolClient, wallet: Wallet) {
  // Separate from the lock statement: READ COMMITTED now sees the preceding lock holder's commit.
  const result = await client.query<{ available: string; outstanding: string }>(
    `
    SELECT COALESCE(SUM(CASE WHEN credit_account_id=$1 THEN amount_minor
      WHEN debit_account_id=$1 THEN -amount_minor ELSE 0 END),0)::text AS available,
      COALESCE(SUM(CASE WHEN debit_account_id=$2 THEN amount_minor
      WHEN credit_account_id=$2 THEN -amount_minor ELSE 0 END),0)::text AS outstanding
    FROM ledger_entries WHERE debit_account_id=ANY($3::uuid[]) OR credit_account_id=ANY($3::uuid[])`,
    [
      wallet.account_id,
      wallet.receivable_account_id,
      [wallet.account_id, wallet.receivable_account_id],
    ],
  );
  const row = result.rows[0]!;
  return { available: BigInt(row.available), outstanding: BigInt(row.outstanding) };
}
export async function post(
  client: PoolClient,
  debit: string,
  credit: string,
  amount: bigint,
  currency: Currency,
  referenceType: string,
  referenceId: string,
  movementType: string,
) {
  await client.query(
    `INSERT INTO ledger_entries
    (id,debit_account_id,credit_account_id,amount_minor,currency,reference_type,reference_id,movement_type)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      randomUUID(),
      debit,
      credit,
      amount.toString(),
      currency,
      referenceType,
      referenceId,
      movementType,
    ],
  );
}
export async function settlement(client: PoolClient, currency: Currency): Promise<string> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM accounts WHERE kind='settlement' AND currency=$1",
    [currency],
  );
  if (!result.rows[0]) throw new Error('Missing settlement account; run seed.');
  return result.rows[0].id;
}
export async function recoverDebt(
  client: PoolClient,
  wallet: Wallet,
  referenceType: string,
  referenceId: string,
) {
  const current = await balances(client, wallet);
  const recovery =
    current.available < current.outstanding ? current.available : current.outstanding;
  if (recovery > 0n)
    await post(
      client,
      wallet.account_id,
      wallet.receivable_account_id,
      recovery,
      wallet.currency,
      referenceType,
      referenceId,
      'debt_recovery',
    );
}
