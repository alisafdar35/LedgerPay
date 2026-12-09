import type { Pool } from 'pg';
import { transaction } from './transaction';
import { findWallet, lockWallets, post, recoverDebt, settlement } from '../modules/ledger';
import type { Currency } from '../common/validation';
export const USERS = {
  alice: '11111111-1111-4111-8111-111111111111',
  bob: '22222222-2222-4222-8222-222222222222',
  charlie: '33333333-3333-4333-8333-333333333333',
};
export async function seed(pool: Pool, funded = true) {
  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(742319502)');
    for (const currency of ['NGN', 'USD'] as const)
      await client.query(
        "INSERT INTO accounts(id,currency,kind) VALUES($1,$2,'settlement') ON CONFLICT DO NOTHING",
        [
          currency === 'NGN'
            ? '00000000-0000-4000-8000-000000000001'
            : '00000000-0000-4000-8000-000000000002',
          currency,
        ],
      );
    for (const [index, [name, userId]] of Object.entries(USERS).entries()) {
      const suffix = String(index + 1).padStart(12, '0');
      const currency: Currency = name === 'charlie' ? 'USD' : 'NGN';
      await client.query('INSERT INTO users(id,name) VALUES($1,$2) ON CONFLICT DO NOTHING', [
        userId,
        name[0]!.toUpperCase() + name.slice(1),
      ]);
      for (const kind of ['wallet', 'receivable'])
        await client.query(
          'INSERT INTO accounts(id,currency,kind,owner_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [
            `${kind === 'wallet' ? '10000000' : '20000000'}-0000-4000-8000-${suffix}`,
            currency,
            kind,
            userId,
          ],
        );
      await client.query(
        `INSERT INTO wallets(id,user_id,currency,account_id,receivable_account_id)
        SELECT $1,$2,$3,a.id,r.id FROM accounts a,accounts r
        WHERE a.owner_id=$2 AND a.kind='wallet' AND r.owner_id=$2 AND r.kind='receivable' ON CONFLICT DO NOTHING`,
        [`30000000-0000-4000-8000-${suffix}`, userId, currency],
      );
    }
    if (funded) {
      const wallets = [];
      for (const userId of Object.values(USERS)) wallets.push(await findWallet(client, userId));
      await lockWallets(
        client,
        wallets.map((wallet) => wallet.id),
      );
      for (const wallet of wallets) {
        const exists = await client.query(
          "SELECT id FROM ledger_entries WHERE reference_type='seed' AND reference_id=$1",
          [wallet.user_id],
        );
        if (!exists.rowCount) {
          await post(
            client,
            await settlement(client, wallet.currency),
            wallet.account_id,
            100000n,
            wallet.currency,
            'seed',
            wallet.user_id,
            'credit',
          );
          await recoverDebt(client, wallet, 'seed', wallet.user_id);
        }
      }
    }
  });
}
