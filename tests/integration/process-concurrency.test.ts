import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isolatedPool, reset, fund, balance, count, SECRET, USERS } from '../helpers/database';
import { findWallet, lockWallets } from '../../src/modules/ledger';
import { acceptEvent } from '../../src/modules/webhooks';
import { WebhookWorker } from '../../src/workers/webhook-worker';
import { createTopup } from '../../src/modules/topups';
import { MockPaymentProvider } from '../../src/providers/mock';

const pool = isolatedPool();
interface Message {
  port?: number;
  heldBody?: string;
  status?: number;
  started?: boolean;
}
interface ProcessHandle {
  child: ChildProcess;
  name: string;
  exit: Promise<unknown[]>;
  messages: Message[];
  url: string;
}
const children: ProcessHandle[] = [];
async function until(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 10000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Audit synchronization timed out: ${description}`);
    await delay(10);
  }
}
async function start(hold = false, mode = 'api') {
  const name = `ledgerpay-audit-${randomUUID()}`;
  const child = fork(path.join(__dirname, '../helpers/audit-process.ts'), [], {
    execArgv: ['--import', 'tsx'],
    env: {
      ...process.env,
      WEBHOOK_SECRET: SECRET,
      AUDIT_APPLICATION_NAME: name,
      AUDIT_HOLD_RESPONSE: String(hold),
      AUDIT_MODE: mode,
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const messages: Message[] = [];
  child.on('message', (value: Message) => messages.push(value));
  const handle = { child, name, exit: once(child, 'exit'), messages, url: '' };
  children.push(handle);
  let stderr = '';
  child.stderr?.on('data', (value: Buffer) => {
    stderr += value.toString();
  });
  await until(async () => {
    if (child.exitCode !== null) throw new Error(`Audit child exited: ${stderr}`);
    return messages.some((m) => m.port !== undefined || m.started);
  }, 'child startup');
  handle.url = `http://127.0.0.1:${messages.find((m) => m.port)?.port}`;
  return handle;
}
async function waitForLocks(names: string[], expected: number) {
  await until(
    async () =>
      Number(
        (
          await pool.query<{ n: string }>(
            `SELECT count(DISTINCT pid) AS n FROM pg_stat_activity
    WHERE application_name=ANY($1::text[]) AND wait_event_type='Lock' AND state='active'`,
            [names],
          )
        ).rows[0]!.n,
      ) >= expected,
    'independent backend lock waits',
  );
}
async function kill(handle: ProcessHandle) {
  handle.child.kill('SIGKILL');
  await handle.exit;
}
const body = { fromUserId: USERS.alice, toUserId: USERS.bob, amountMinor: 8000, currency: 'NGN' };
function send(process: ProcessHandle, key: string) {
  return fetch(process.url + '/transfers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
}
beforeEach(async () => reset(pool));
afterEach(async () => {
  for (const handle of children.splice(0)) {
    if (handle.child.exitCode === null && handle.child.signalCode === null)
      handle.child.kill('SIGKILL');
    await handle.exit;
  }
});
afterAll(async () => pool.end());

test('two real Node API processes cannot overdraw one wallet', async () => {
  await fund(pool, USERS.alice, 10000n);
  const one = await start(),
    two = await start();
  const blocker = await pool.connect();
  let pending: Promise<Response[]>;
  try {
    await blocker.query('BEGIN');
    await lockWallets(blocker, [(await findWallet(blocker, USERS.alice)).id]);
    pending = Promise.all([send(one, 'process-one'), send(two, 'process-two')]);
    await waitForLocks([one.name, two.name], 2);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  const responses = await pending!;
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  expect((await balance(pool, USERS.alice)).available).toBe(2000n);
  expect((await balance(pool, USERS.bob)).available).toBe(8000n);
  expect(await count(pool, 'transfers')).toBe(1);
});
test('real process death before commit rolls back its key claim and unblocks the identical waiter', async () => {
  await fund(pool, USERS.alice, 10000n);
  const one = await start(),
    two = await start();
  const blocker = await pool.connect();
  let waiter: Promise<Response>;
  try {
    await blocker.query('BEGIN');
    await lockWallets(blocker, [(await findWallet(blocker, USERS.alice)).id]);
    const abandoned = send(one, 'killed-before-commit').then(
      () => undefined,
      () => undefined,
    );
    await waitForLocks([one.name], 1);
    waiter = send(two, 'killed-before-commit');
    await waitForLocks([one.name, two.name], 2);
    await kill(one);
    await abandoned;
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  const response = await waiter!;
  expect(response.status).toBe(201);
  const replay = await send(two, 'killed-before-commit');
  expect(await replay.text()).toBe(await response.text());
  expect(await count(pool, 'transfers')).toBe(1);
  expect(await count(pool, 'idempotency_keys')).toBe(1);
  expect((await balance(pool, USERS.alice)).available).toBe(2000n);
});
test('real process death after commit and before HTTP delivery replays the exact committed response', async () => {
  await fund(pool, USERS.alice, 10000n);
  const one = await start(true),
    two = await start();
  const abandoned = send(one, 'killed-after-commit').then(
    () => undefined,
    () => undefined,
  );
  await until(
    async () => one.messages.some((m) => m.heldBody !== undefined),
    'response held after service commit',
  );
  const held = one.messages.find((m) => m.heldBody !== undefined)!;
  expect(held.status).toBe(201);
  expect(await count(pool, 'transfers')).toBe(1);
  await kill(one);
  await abandoned;
  const replay = await send(two, 'killed-after-commit');
  expect(replay.status).toBe(201);
  expect(await replay.text()).toBe(held.heldBody);
  expect(await count(pool, 'transfers')).toBe(1);
});
test('killing a worker after its credit but before deferred refunds rolls back the entire journal', async () => {
  const provider = new MockPaymentProvider(SECRET);
  const created = await createTopup(
    pool,
    { userId: USERS.alice, amountMinor: 10000, currency: 'NGN' },
    provider,
  );
  const payment = JSON.parse(created.body) as { providerReference: string };
  const refund = {
    eventId: randomUUID(),
    type: 'payment.refunded' as const,
    providerReference: payment.providerReference,
    amountMinor: 3000,
    currency: 'NGN' as const,
    occurredAt: '2026-01-15T13:00:00.000Z',
    refundId: 'crash-refund',
  };
  await acceptEvent(pool, refund);
  await new WebhookWorker(pool).drain();
  await acceptEvent(pool, {
    eventId: randomUUID(),
    providerReference: payment.providerReference,
    type: 'payment.succeeded',
    amountMinor: 10000,
    currency: 'NGN',
    occurredAt: '2026-01-15T12:00:00.000Z',
  });
  await pool.query(`CREATE FUNCTION audit_pause_refund() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.reference_type='refund' THEN PERFORM pg_advisory_xact_lock(987123456); END IF; RETURN NEW; END $$;
    CREATE TRIGGER audit_pause_refund BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION audit_pause_refund()`);
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(987123456)');
    const worker = await start(false, 'worker');
    await waitForLocks([worker.name], 1);
    expect((await balance(pool, USERS.alice)).available).toBe(0n);
    expect(await count(pool, 'ledger_entries')).toBe(0);
    // A competing worker must skip the payment, not wait on a deferred refund row.
    expect(await new WebhookWorker(pool).processNext()).toBe(false);
    await kill(worker);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await pool.query('DROP TRIGGER audit_pause_refund ON ledger_entries');
  expect(await count(pool, 'ledger_entries')).toBe(0);
  expect((await pool.query('SELECT status FROM topups')).rows[0].status).toBe('PENDING');
  await new WebhookWorker(pool).drain();
  expect((await balance(pool, USERS.alice)).available).toBe(7000n);
  expect(await count(pool, 'ledger_entries')).toBe(2);
  expect(
    (await pool.query("SELECT * FROM webhook_events WHERE status<>'PROCESSED'")).rowCount,
  ).toBe(0);
});

test('simultaneous same-key requests in separate Node processes return identical committed bytes', async () => {
  await fund(pool, USERS.alice, 10000n);
  const one = await start(),
    two = await start();
  const blocker = await pool.connect();
  let pending: Promise<Response[]>;
  try {
    await blocker.query('BEGIN');
    await lockWallets(blocker, [(await findWallet(blocker, USERS.alice)).id]);
    pending = Promise.all([send(one, 'identical-processes'), send(two, 'identical-processes')]);
    await waitForLocks([one.name, two.name], 2);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  const responses = await pending!;
  expect(responses.map((r) => r.status)).toEqual([201, 201]);
  expect(await responses[0]!.text()).toBe(await responses[1]!.text());
  expect(await count(pool, 'transfers')).toBe(1);
  expect(await count(pool, 'idempotency_keys')).toBe(1);
  expect((await balance(pool, USERS.alice)).available).toBe(2000n);
});
