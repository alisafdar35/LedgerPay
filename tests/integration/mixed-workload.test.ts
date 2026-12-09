import request from 'supertest';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../../src/app';
import { createPool } from '../../src/database/pool';
import { findWallet, lockWallets } from '../../src/modules/ledger';
import { MockPaymentProvider } from '../../src/providers/mock';
import { WebhookWorker } from '../../src/workers/webhook-worker';
import type { Currency, ProviderEvent } from '../../src/common/validation';
import { isolatedPool, reset, fund, balance, SECRET, USERS } from '../helpers/database';

const pool = isolatedPool();
const testUrl = process.env.TEST_DATABASE_URL!; // isolatedPool already validates the required test URL.
const app = createApp(pool, SECRET);
const provider = new MockPaymentProvider(SECRET);
beforeEach(async () => reset(pool));
afterAll(async () => pool.end());

test('mixed transfers and four independently connected workers preserve all payment and currency equations', async () => {
  for (const user of Object.values(USERS)) await fund(pool, user, 10000n);
  const payments: { id: string; providerReference: string; amount: number }[] = [];
  const events: ProviderEvent[] = [];
  const users = [USERS.alice, USERS.bob, USERS.charlie];
  for (let i = 0; i < 12; i++) {
    const amount = 1000 + i * 100;
    const currency: Currency = i % 3 === 2 ? 'USD' : 'NGN';
    const created = await request(app)
      .post('/topups')
      .set('Idempotency-Key', `mixed-topup-${i}`)
      .send({ userId: users[i % 3], amountMinor: amount, currency });
    expect(created.status).toBe(201);
    const topup = created.body as { id: string; providerReference: string };
    payments.push({ ...topup, amount });
    const base = {
      providerReference: topup.providerReference,
      currency,
      occurredAt: '2026-01-15T12:00:00.000Z',
    };
    const success: ProviderEvent = {
      ...base,
      eventId: `mixed-success-${i}`,
      type: 'payment.succeeded',
      amountMinor: amount,
    };
    const first: ProviderEvent = {
      ...base,
      eventId: `mixed-first-${i}`,
      type: 'payment.refunded',
      refundId: `first-${i}`,
      amountMinor: Math.floor(amount / 3),
    };
    const last: ProviderEvent = {
      ...base,
      eventId: `mixed-last-${i}`,
      type: 'payment.refunded',
      refundId: `last-${i}`,
      amountMinor: amount - first.amountMinor,
    };
    events.push(
      ...(i % 2 === 0 ? [first, success, last] : [last, first, success]),
      { ...success, eventId: `mixed-success-again-${i}` },
      { ...first, eventId: `mixed-first-again-${i}` },
      success,
    );
  }
  const deliver = (event: ProviderEvent) => {
    const raw = JSON.stringify(event);
    return request(app)
      .post('/webhooks/provider')
      .type('json')
      .set('X-Provider-Signature', provider.sign(Buffer.from(raw)))
      .send(raw);
  };
  // Ensure a worker has real financial work before API connections fill with transfers.
  expect((await deliver(events.find((e) => e.eventId === 'mixed-success-0')!)).status).toBe(200);
  const observer = createPool(testUrl, 'ledgerpay-mixed-observer');
  const workerPools = Array.from({ length: 4 }, (_, i) =>
    createPool(testUrl, `ledgerpay-mixed-worker-${i}`),
  );
  const blocker = await observer.connect();
  let held = false;
  let stopping = false;
  const workerErrors: unknown[] = [];
  let workers: Promise<void>[] = [];
  let operations: Promise<unknown>[] = [];
  const acceptedTransfers: string[] = [];
  try {
    await blocker.query('BEGIN');
    held = true;
    const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0]!.pid;
    const alice = await findWallet(blocker, USERS.alice),
      bob = await findWallet(blocker, USERS.bob);
    await lockWallets(blocker, [alice.id, bob.id]);
    workers = workerPools.map(async (workerPool) => {
      const worker = new WebhookWorker(workerPool);
      try {
        while (!stopping) if (!(await worker.processNext())) await delay(5);
      } catch (error) {
        workerErrors.push(error);
        stopping = true;
      }
    });
    const transfers = Array.from({ length: 40 }, async (_, i) => {
      const body = {
        fromUserId: i % 2 ? USERS.bob : USERS.alice,
        toUserId: i % 2 ? USERS.alice : USERS.bob,
        amountMinor: 500 + ((i * 7919) % 7500),
        currency: 'NGN',
      };
      const send = () =>
        request(app).post('/transfers').set('Idempotency-Key', `mixed-transfer-${i}`).send(body);
      const responses = await Promise.all(i % 4 === 0 ? [send(), send()] : [send()]);
      for (const response of responses) {
        expect([201, 409]).toContain(response.status);
        expect(response.status).toBe(responses[0]!.status);
        expect(response.text).toBe(responses[0]!.text);
        expect(response.headers['content-type']).toBe(responses[0]!.headers['content-type']);
        if (response.status === 409) expect(response.body.error.code).toBe('INSUFFICIENT_FUNDS');
      }
      if (responses[0]!.status === 201)
        acceptedTransfers.push((responses[0]!.body as { id: string }).id);
    });
    operations = [
      ...transfers,
      ...events.map(async (event) => {
        expect((await deliver(event)).status).toBe(200);
      }),
    ];
    // Attach immediately; await/drain the same promises below even if the barrier fails.
    const completed = Promise.all(operations);
    void completed.catch(() => undefined);
    const deadline = Date.now() + 10000;
    for (;;) {
      const waits = await observer.query<{
        pid: number;
        application_name: string;
        blocked: number[];
      }>(
        `SELECT pid,application_name,pg_blocking_pids(pid) AS blocked FROM pg_stat_activity
         WHERE datname=current_database() AND wait_event_type='Lock' AND state='active'`,
      );
      const reachable = new Set([blockerPid]);
      for (let pass = 0; pass < waits.rows.length; pass++)
        for (const row of waits.rows)
          if (row.blocked.some((pid) => reachable.has(pid))) reachable.add(row.pid);
      const blocked = waits.rows.filter((row) => reachable.has(row.pid));
      if (
        blocked.some((r) => r.application_name === 'ledgerpay-test-api') &&
        blocked.some((r) => r.application_name.startsWith('ledgerpay-mixed-worker-'))
      )
        break;
      if (Date.now() > deadline)
        throw new Error('API and worker did not overlap at owned wallet barrier');
      await delay(5);
    }
    await blocker.query('ROLLBACK');
    held = false;
    await completed;
    const drainDeadline = Date.now() + 10000;
    while (
      Number(
        (await pool.query("SELECT count(*) FROM webhook_events WHERE status<>'PROCESSED'")).rows[0]
          .count,
      )
    ) {
      if (workerErrors.length) throw workerErrors[0];
      if (Date.now() > drainDeadline) throw new Error('Mixed worker workload did not drain');
      await delay(10);
    }
    expect(workerErrors).toEqual([]);
    expect((await pool.query('SELECT count(*) FROM transfers')).rows[0].count).toBe(
      String(acceptedTransfers.length),
    );
    expect((await pool.query('SELECT count(*) FROM refunds')).rows[0].count).toBe('24');
    expect((await pool.query('SELECT count(*) FROM idempotency_keys')).rows[0].count).toBe('52');
    expect(
      (
        await pool.query(
          'SELECT count(*) FROM idempotency_keys WHERE status_code IS NULL OR response_body IS NULL',
        )
      ).rows[0].count,
    ).toBe('0');
    const ledger = (
      await pool.query<{
        reference_type: string;
        reference_id: string;
        movement_type: string;
        amount_minor: string;
      }>('SELECT * FROM ledger_entries')
    ).rows;
    for (const payment of payments) {
      const topup = (await pool.query('SELECT * FROM topups WHERE id=$1', [payment.id])).rows[0];
      expect(topup.status).toBe('REFUNDED');
      expect(topup.refunded_minor).toBe(String(payment.amount));
      const credits = ledger.filter(
        (e) => e.reference_type === 'topup' && e.reference_id === payment.id,
      );
      expect(credits).toHaveLength(1);
      expect(credits[0]!.amount_minor).toBe(String(payment.amount));
      const refunds = ledger.filter(
        (e) =>
          e.reference_type === 'refund' &&
          (JSON.parse(e.reference_id) as string[])[0] === payment.id,
      );
      expect(refunds.reduce((sum, e) => sum + BigInt(e.amount_minor), 0n)).toBe(
        BigInt(payment.amount),
      );
    }
    for (const id of acceptedTransfers)
      expect(
        ledger.filter(
          (e) =>
            e.reference_type === 'transfer' &&
            e.reference_id === id &&
            e.movement_type === 'transfer',
        ),
      ).toHaveLength(1);
    const totals = { NGN: { available: 0n, debt: 0n }, USD: { available: 0n, debt: 0n } };
    for (const user of Object.values(USERS)) {
      const value = await balance(pool, user);
      expect(value.available >= 0n && value.outstanding >= 0n).toBe(true);
      const currency = user === USERS.charlie ? 'USD' : 'NGN';
      totals[currency].available += value.available;
      totals[currency].debt += value.outstanding;
    }
    const settlement = await pool.query<{ currency: 'NGN' | 'USD'; amount: string }>(
      `SELECT a.currency,COALESCE(SUM(CASE WHEN l.debit_account_id=a.id THEN l.amount_minor ELSE -l.amount_minor END),0)::text AS amount
       FROM accounts a LEFT JOIN ledger_entries l ON l.debit_account_id=a.id OR l.credit_account_id=a.id
       WHERE a.kind='settlement' GROUP BY a.currency`,
    );
    for (const row of settlement.rows) {
      expect(BigInt(row.amount)).toBe(row.currency === 'NGN' ? 20000n : 10000n);
      expect(totals[row.currency].available).toBe(BigInt(row.amount) + totals[row.currency].debt);
    }
  } finally {
    if (held) await blocker.query('ROLLBACK');
    blocker.release();
    await Promise.allSettled(operations);
    stopping = true;
    await Promise.all(workers);
    await Promise.all(workerPools.map((p) => p.end()));
    await observer.end();
  }
});
