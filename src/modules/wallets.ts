import type { Pool } from 'pg';
import { transaction } from '../database/transaction';
import type { Currency } from '../common/validation';
import { balances, findWallet } from './ledger';

interface LedgerEntry {
  id: string;
  debitAccountId: string;
  creditAccountId: string;
  amountMinor: string;
  currency: Currency;
  referenceType: string;
  referenceId: string;
  movementType: string;
  createdAt: Date;
}

export function readWallet(pool: Pool, userId: string) {
  return transaction(pool, async (client) => {
    const wallet = await findWallet(client, userId);
    const value = await balances(client, wallet);
    return {
      userId,
      walletId: wallet.id,
      currency: wallet.currency,
      balanceMinor: value.available.toString(),
      outstandingReceivableMinor: value.outstanding.toString(),
    };
  });
}
export function readWalletLedger(pool: Pool, userId: string, limit: number, offset: number) {
  return transaction(pool, async (client) => {
    const wallet = await findWallet(client, userId);
    const result = await client.query<LedgerEntry>(
      `SELECT id,debit_account_id AS "debitAccountId",credit_account_id AS "creditAccountId",
      amount_minor::text AS "amountMinor",currency,reference_type AS "referenceType",reference_id AS "referenceId",
      movement_type AS "movementType",created_at AS "createdAt" FROM ledger_entries
      WHERE debit_account_id=ANY($1::uuid[]) OR credit_account_id=ANY($1::uuid[])
      ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,
      [[wallet.account_id, wallet.receivable_account_id], limit, offset],
    );
    return { entries: result.rows, limit, offset };
  });
}
