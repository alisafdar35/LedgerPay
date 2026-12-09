import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { createPool } from '../../src/database/pool';
import { migrate } from '../../src/database/migrate';
import { seed, USERS } from '../../src/database/seed';
import { transaction } from '../../src/database/transaction';
import { balances, findWallet, lockWallets, post, settlement } from '../../src/modules/ledger';
export { USERS };
export const SECRET = 'local-only-integration-test-secret';
export function isolatedPool() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url)
    throw new Error('TEST_DATABASE_URL is required; use a dedicated database ending in _test.');
  const parsed = new URL(url);
  if (!/^\/[a-zA-Z0-9_]+_test$/.test(parsed.pathname))
    throw new Error('Refusing cleanup: database must end in _test.');
  const development = process.env.DATABASE_URL;
  if (development && new URL(development).pathname === parsed.pathname)
    throw new Error('Test and development database names must differ.');
  return createPool(url, 'ledgerpay-test-api');
}
export async function reset(pool: Pool) {
  const result = await pool.query<{ db: string }>('SELECT current_database() AS db');
  if (!result.rows[0]!.db.endsWith('_test')) throw new Error('Refusing non-test cleanup');
  // Only this explicitly isolated database is disposable. Never disable ledger protection in application code.
  await pool.query('DROP SCHEMA public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await migrate(pool);
  await seed(pool, false);
}
export async function fund(pool: Pool, userId: string, amount: bigint) {
  await transaction(pool, async (client) => {
    const wallet = await findWallet(client, userId);
    await lockWallets(client, [wallet.id]);
    await post(
      client,
      await settlement(client, wallet.currency),
      wallet.account_id,
      amount,
      wallet.currency,
      'fixture',
      randomUUID(),
      'credit',
    );
  });
}
export async function balance(pool: Pool, userId: string) {
  return transaction(pool, async (client) => balances(client, await findWallet(client, userId)));
}
export async function count(
  pool: Pool,
  table:
    'transfers' | 'ledger_entries' | 'webhook_events' | 'topups' | 'idempotency_keys' | 'refunds',
) {
  return Number(
    (await pool.query<{ count: string }>(`SELECT count(*) FROM ${table}`)).rows[0]!.count,
  );
}
export async function blockedRequests<T>(
  pool: Pool,
  userId: string,
  requests: (() => Promise<T>)[],
): Promise<T[]> {
  const blocker = await pool.connect();
  const pending: Promise<T>[] = [];
  let synchronizationError: unknown;
  try {
    await blocker.query('BEGIN');
    const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0]!.pid;
    const wallet = await findWallet(blocker, userId);
    await lockWallets(blocker, [wallet.id]);
    for (const request of requests) pending.push(request());
    const deadline = Date.now() + 10000;
    for (;;) {
      const result = await pool.query<{
        pid: number;
        blocked_by: number[];
      }>(`SELECT pid,pg_blocking_pids(pid) AS blocked_by
        FROM pg_stat_activity WHERE datname=current_database() AND application_name='ledgerpay-test-api'
          AND wait_event_type='Lock' AND state='active'`);
      const reachable = new Set([blockerPid]);
      for (let pass = 0; pass < result.rows.length; pass++) {
        for (const row of result.rows)
          if (row.blocked_by.some((pid) => reachable.has(pid))) reachable.add(row.pid);
      }
      if (reachable.size - 1 >= requests.length) break;
      if (Date.now() > deadline) {
        const diagnostics =
          await pool.query(`SELECT pid,state,wait_event_type,wait_event,left(query,160) AS query
          FROM pg_stat_activity WHERE datname=current_database() AND application_name='ledgerpay-test-api'`);
        throw new Error(
          `Requests did not overlap at database lock barrier: ${JSON.stringify(diagnostics.rows)}`,
        );
      }
      // Readiness depends on the observed lock graph; this only limits polling load.
      await delay(10);
    }
  } catch (error) {
    synchronizationError = error;
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  // Drain every started request even if synchronization fails, before the next schema reset.
  const results = await Promise.allSettled(pending);
  if (synchronizationError) throw synchronizationError;
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}
