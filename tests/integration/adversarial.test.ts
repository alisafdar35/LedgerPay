import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import request from 'supertest';
import { createApp } from '../../src/app';
import { MockPaymentProvider } from '../../src/providers/mock';
import { WebhookWorker } from '../../src/workers/webhook-worker';
import { reconcile, parseReport } from '../../src/modules/reconciliation';
import {
  isolatedPool,
  reset,
  balance,
  count,
  fund,
  blockedRequests,
  USERS,
  SECRET,
} from '../helpers/database';

const pool = isolatedPool();
const app = createApp(pool, SECRET);
const provider = new MockPaymentProvider(SECRET);
beforeEach(async () => reset(pool));
afterAll(async () => pool.end());
async function topup(userId = USERS.alice) {
  const result = await request(app)
    .post('/topups')
    .send({ userId, amountMinor: 10000, currency: 'NGN' });
  expect(result.status).toBe(201);
  return result.body as { id: string; providerReference: string };
}
function success(reference: string) {
  return {
    eventId: randomUUID(),
    type: 'payment.succeeded' as const,
    providerReference: reference,
    amountMinor: 10000,
    currency: 'NGN' as const,
    occurredAt: '2026-01-15T12:00:00.000Z',
  };
}
function deliver(payload: object) {
  const raw = JSON.stringify(payload);
  return request(app)
    .post('/webhooks/provider')
    .type('json')
    .set('X-Provider-Signature', provider.sign(Buffer.from(raw)))
    .send(raw);
}

test('submicrosecond payments remain on their original UTC day without losing report precision', async () => {
  const payment = await topup();
  const occurredAt = '2026-01-15T23:59:59.9999999Z';
  const event = { ...success(payment.providerReference), occurredAt };
  expect((await deliver(event)).status).toBe(200);
  await new WebhookWorker(pool).drain();
  const report = {
    payments: [
      {
        providerReference: payment.providerReference,
        amountMinor: 10000,
        currency: 'NGN',
        succeededAt: occurredAt,
      },
    ],
  };
  expect(parseReport(report)[0]!.succeededAt).toBe(occurredAt);
  expect((await reconcile(pool, '2026-01-15', report)).status).toBe('MATCH');
  expect((await reconcile(pool, '2026-01-16', { payments: [] })).internalPaymentCount).toBe(0);
  expect((await deliver({ ...event, occurredAt: '2026-01-15T23:59:59.9999998Z' })).status).toBe(
    409,
  );
});
test('rejects a provider timestamp whose year cannot be represented by the database contract', async () => {
  const payment = await topup();
  expect(
    (
      await deliver({
        ...success(payment.providerReference),
        occurredAt: '0000-01-15T12:00:00.000Z',
      })
    ).status,
  ).toBe(400);
  expect(await count(pool, 'webhook_events')).toBe(0);
});
test('provider report timestamps retain full fractional precision', () => {
  const value = '2026-01-15T23:59:59.9999999Z';
  expect(
    parseReport({
      payments: [
        { providerReference: 'precision', amountMinor: 10000, currency: 'NGN', succeededAt: value },
      ],
    })[0]!.succeededAt,
  ).toBe(value);
});
test.each(['eventId', 'providerReference', 'refundId'])(
  'rejects a NUL in %s as invalid input rather than returning a database error',
  async (field) => {
    const payload = {
      ...success('any-reference'),
      type: 'payment.refunded',
      refundId: 'refund',
      [field]: 'invalid\u0000identifier',
    };
    expect((await deliver(payload)).status).toBe(400);
    expect(await count(pool, 'webhook_events')).toBe(0);
  },
);
test('rejects unpaired Unicode surrogate identifiers before PostgreSQL JSONB parsing', async () => {
  expect((await deliver({ ...success('any-reference'), eventId: 'invalid\ud800' })).status).toBe(
    400,
  );
});
test('wallet account attribution cannot be swapped behind an immutable funded ledger', async () => {
  await fund(pool, USERS.alice, 10000n);
  await expect(
    pool.query(
      `UPDATE wallets SET account_id=receivable_account_id,
    receivable_account_id=account_id WHERE user_id=$1`,
      [USERS.alice],
    ),
  ).rejects.toMatchObject({ code: '23514' });
  expect(await balance(pool, USERS.alice)).toEqual({ available: 10000n, outstanding: 0n });
});
test('account ownership and type cannot be rewritten after provisioning', async () => {
  const newOwner = randomUUID();
  await pool.query('INSERT INTO users(id,name) VALUES($1,$2)', [newOwner, 'New owner']);
  await expect(
    pool.query("UPDATE accounts SET owner_id=$1 WHERE owner_id=$2 AND kind='wallet'", [
      newOwner,
      USERS.alice,
    ]),
  ).rejects.toMatchObject({ code: '23514' });
});
test('new wallets reject accounts belonging to another customer or the wrong accounting role', async () => {
  const userId = randomUUID();
  await pool.query('INSERT INTO users(id,name) VALUES($1,$2)', [userId, 'Adversarial customer']);
  const alice = (
    await pool.query<{ account_id: string; receivable_account_id: string }>(
      'SELECT account_id,receivable_account_id FROM wallets WHERE user_id=$1',
      [USERS.alice],
    )
  ).rows[0]!;
  await expect(
    pool.query(
      `INSERT INTO wallets(id,user_id,currency,account_id,receivable_account_id)
    VALUES($1,$2,'NGN',$3,$4)`,
      [randomUUID(), userId, alice.receivable_account_id, alice.account_id],
    ),
  ).rejects.toMatchObject({ code: '23514' });
});
test('a blocked payment with twenty duplicate events does not hide an unrelated due payment', async () => {
  const busy = await topup();
  const independent = await topup(USERS.bob);
  for (let i = 0; i < 20; i++)
    expect((await deliver(success(busy.providerReference))).status).toBe(200);
  expect((await deliver(success(independent.providerReference))).status).toBe(200);
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      busy.providerReference,
    ]);
    expect(await new WebhookWorker(pool).processNext()).toBe(true);
    expect((await balance(pool, USERS.bob)).available).toBe(10000n);
    expect((await balance(pool, USERS.alice)).available).toBe(0n);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});
test('an overlapping same-key waiter takes over safely when the first financial transaction rolls back', async () => {
  await fund(pool, USERS.alice, 10000n);
  await pool.query(`CREATE SEQUENCE audit_fail_once;
    CREATE FUNCTION audit_fail_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.reference_type='transfer' AND nextval('audit_fail_once')=1 THEN
      RAISE EXCEPTION 'first posting fails'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER audit_fail_once BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION audit_fail_once()`);
  const send = () =>
    request(app)
      .post('/transfers')
      .set('Idempotency-Key', 'rollback-waiter')
      .send({ fromUserId: USERS.alice, toUserId: USERS.bob, amountMinor: 2500, currency: 'NGN' })
      .then((v) => v);
  const results = await blockedRequests(pool, USERS.alice, [send, send]);
  expect(results.map((v) => v.status).sort()).toEqual([201, 500]);
  const replay = await send();
  expect(replay.text).toBe(results.find((v) => v.status === 201)!.text);
  expect(await count(pool, 'transfers')).toBe(1);
  expect(await count(pool, 'idempotency_keys')).toBe(1);
  expect((await balance(pool, USERS.alice)).available).toBe(7500n);
  expect((await balance(pool, USERS.bob)).available).toBe(2500n);
});

test('legacy invalid timestamps and incoherent inbox identities are terminal without posting', async () => {
  const payment = await topup();
  for (const [rowId, payload] of [
    [
      'legacy-precision',
      {
        ...success(payment.providerReference),
        eventId: 'legacy-precision',
        occurredAt: '0000-01-15T23:59:59.999Z',
      },
    ],
    ['incoherent-row', { ...success(payment.providerReference), eventId: 'different-payload-id' }],
  ] as const) {
    await pool.query(
      `INSERT INTO webhook_events(event_id,provider_reference,payload,payload_hash)
      VALUES($1,$2,$3,'legacy-fixture')`,
      [rowId, payment.providerReference, payload],
    );
  }
  await new WebhookWorker(pool).drain();
  expect(await count(pool, 'ledger_entries')).toBe(0);
  const events = await pool.query<{ event_id: string; status: string; last_error: string }>(
    'SELECT event_id,status,last_error FROM webhook_events ORDER BY event_id',
  );
  expect(events.rows).toEqual([
    { event_id: 'incoherent-row', status: 'INVALID', last_error: 'INBOX_IDENTITY_MISMATCH' },
    { event_id: 'legacy-precision', status: 'INVALID', last_error: 'INVALID_STORED_PAYLOAD' },
  ]);
});
test('an invalid legacy deferred refund cannot poison a legitimate success transaction', async () => {
  const payment = await topup();
  const refund = {
    ...success(payment.providerReference),
    eventId: 'legacy-refund',
    type: 'payment.refunded',
    refundId: 'bad\u0000refund',
    amountMinor: 3000,
  };
  await pool.query(
    `INSERT INTO webhook_events(event_id,provider_reference,payload,payload_hash,status,next_retry_at)
    VALUES($1,$2,$3,'legacy-fixture','DEFERRED',now()+interval '1 hour')`,
    [
      refund.eventId,
      payment.providerReference,
      { ...refund, refundId: 'legacy-refund', occurredAt: '0000-01-01T00:00:00Z' },
    ],
  );
  expect((await deliver(success(payment.providerReference))).status).toBe(200);
  await new WebhookWorker(pool).drain();
  expect((await balance(pool, USERS.alice)).available).toBe(10000n);
  expect(
    (await pool.query("SELECT status FROM webhook_events WHERE event_id='legacy-refund'")).rows[0]
      .status,
  ).toBe('INVALID');
});
test('HTTP acknowledgement waits for durable insertion but does not wait for wallet locks', async () => {
  const payment = await topup();
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM wallets WHERE user_id=$1 FOR UPDATE', [USERS.alice]);
    const payload = success(payment.providerReference);
    expect((await deliver(payload)).status).toBe(200);
    expect(
      (await pool.query('SELECT status FROM webhook_events WHERE event_id=$1', [payload.eventId]))
        .rows[0].status,
    ).toBe('PENDING');
    expect(await count(pool, 'ledger_entries')).toBe(0);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await new WebhookWorker(pool).drain();
  expect((await balance(pool, USERS.alice)).available).toBe(10000n);
});
test('wallet and account deletion or truncation cannot detach existing financial history', async () => {
  await fund(pool, USERS.alice, 10000n);
  await expect(
    pool.query('DELETE FROM wallets WHERE user_id=$1', [USERS.alice]),
  ).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query('TRUNCATE wallets CASCADE')).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query('TRUNCATE accounts CASCADE')).rejects.toMatchObject({ code: '23514' });
  expect((await balance(pool, USERS.alice)).available).toBe(10000n);
});
test('equivalent timestamp offsets deduplicate without changing a UTC reconciliation boundary', async () => {
  const payment = await topup();
  const payload = {
    ...success(payment.providerReference),
    occurredAt: '2026-01-16T01:00:00+01:00',
  };
  expect((await deliver(payload)).status).toBe(200);
  expect(
    (await deliver({ ...payload, occurredAt: '2026-01-16T00:00:00.000Z' })).body.duplicate,
  ).toBe(true);
  await new WebhookWorker(pool).drain();
  expect(
    (await pool.query('SELECT succeeded_at FROM topups')).rows[0].succeeded_at.toISOString(),
  ).toBe('2026-01-16T00:00:00.000Z');
});

test('reconciliation fixture never reports readiness while a payment is held by another worker', async () => {
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['demo-match']);
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/scripts/seed-reconciliation.ts'],
      {
        env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
        encoding: 'utf8',
        timeout: 12000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('Reconciliation fixture ready');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  const retry = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/scripts/seed-reconciliation.ts'],
    {
      env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
      encoding: 'utf8',
      timeout: 12000,
    },
  );
  expect(retry.status).toBe(0);
  expect((await pool.query('SELECT id FROM topups WHERE succeeded_at IS NOT NULL')).rowCount).toBe(
    4,
  );
});

test('concurrent incoming transfers recover a receivable exactly once across locked wallets', async () => {
  const payment = await topup();
  await deliver(success(payment.providerReference));
  await new WebhookWorker(pool).drain();
  expect(
    (
      await request(app).post('/transfers').set('Idempotency-Key', 'spend-all').send({
        fromUserId: USERS.alice,
        toUserId: USERS.bob,
        amountMinor: 10000,
        currency: 'NGN',
      })
    ).status,
  ).toBe(201);
  await deliver({
    ...success(payment.providerReference),
    type: 'payment.refunded',
    refundId: 'concurrent-debt',
    amountMinor: 5000,
  });
  await new WebhookWorker(pool).drain();
  const incoming = (key: string) => () =>
    request(app)
      .post('/transfers')
      .set('Idempotency-Key', key)
      .send({
        fromUserId: USERS.bob,
        toUserId: USERS.alice,
        amountMinor: 4000,
        currency: 'NGN',
      })
      .then((response) => response);
  const responses = await blockedRequests(pool, USERS.alice, [
    incoming('recover-one'),
    incoming('recover-two'),
  ]);
  expect(responses.map((response) => response.status)).toEqual([201, 201]);
  expect(await balance(pool, USERS.alice)).toEqual({ available: 3000n, outstanding: 0n });
  expect((await balance(pool, USERS.bob)).available).toBe(2000n);
  expect(
    (
      await pool.query(
        "SELECT SUM(amount_minor)::text AS recovered FROM ledger_entries WHERE movement_type='debt_recovery'",
      )
    ).rows[0].recovered,
  ).toBe('5000');
});
test('USD payments and refunds use USD settlement while NGN balances remain isolated', async () => {
  const ngn = await topup();
  const usd = await request(app)
    .post('/topups')
    .send({ userId: USERS.charlie, amountMinor: 10000, currency: 'USD' });
  expect(usd.status).toBe(201);
  const reference = usd.body.providerReference as string;
  await deliver(success(ngn.providerReference));
  await deliver({ ...success(reference), currency: 'USD' });
  await new WebhookWorker(pool).drain();
  await deliver({
    ...success(reference),
    currency: 'USD',
    type: 'payment.refunded',
    refundId: 'usd-refund',
    amountMinor: 7000,
  });
  await new WebhookWorker(pool).drain();
  expect((await balance(pool, USERS.alice)).available).toBe(10000n);
  expect((await balance(pool, USERS.charlie)).available).toBe(3000n);
  const settlements = await pool.query<{
    currency: string;
    net: string;
  }>(`SELECT a.currency,COALESCE(SUM(
    CASE WHEN l.debit_account_id=a.id THEN l.amount_minor ELSE -l.amount_minor END),0)::text AS net
    FROM accounts a LEFT JOIN ledger_entries l ON l.debit_account_id=a.id OR l.credit_account_id=a.id
    WHERE a.kind='settlement' GROUP BY a.currency ORDER BY a.currency`);
  expect(settlements.rows).toEqual([
    { currency: 'NGN', net: '10000' },
    { currency: 'USD', net: '3000' },
  ]);
});
test('signed SQL-like identifiers stay data rather than executable statements', async () => {
  const eventId = "event');DROP/**/TABLE/**/users;--";
  expect((await deliver({ ...success('unknown'), eventId })).status).toBe(200);
  await new WebhookWorker(pool).drain();
  expect((await pool.query('SELECT count(*)::int AS users FROM users')).rows[0].users).toBe(3);
  expect(
    (await pool.query('SELECT status FROM webhook_events WHERE event_id=$1', [eventId])).rows[0]
      .status,
  ).toBe('INVALID');
  expect(await count(pool, 'ledger_entries')).toBe(0);
});
test('database exception text, SQL and pretend credentials never reach financial error responses', async () => {
  await fund(pool, USERS.alice, 10000n);
  await pool.query(`CREATE FUNCTION audit_sensitive_error() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'pretend-password SQL SELECT ledger_entries'; END $$;
    CREATE TRIGGER audit_sensitive_error BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION audit_sensitive_error()`);
  const response = await request(app)
    .post('/transfers')
    .set('Idempotency-Key', 'no-error-disclosure')
    .send({
      fromUserId: USERS.alice,
      toUserId: USERS.bob,
      amountMinor: 100,
      currency: 'NGN',
    });
  expect(response.status).toBe(500);
  expect(response.body).toEqual({
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'An internal error occurred.' },
  });
  expect(await count(pool, 'transfers')).toBe(0);
  expect(await count(pool, 'idempotency_keys')).toBe(0);
});

test('valid Unicode refund identities remain supported while submillisecond event changes conflict', async () => {
  const payment = await topup();
  const event = {
    ...success(payment.providerReference),
    eventId: '決済 α 1',
    occurredAt: '2026-01-15T23:59:59.999998Z',
  };
  expect((await deliver(event)).status).toBe(200);
  expect((await deliver({ ...event, occurredAt: '2026-01-15T23:59:59.999999Z' })).status).toBe(409);
  expect(
    (await deliver({ ...event, occurredAt: '2026-01-16T00:59:59.999998+01:00' })).body.duplicate,
  ).toBe(true);
  await new WebhookWorker(pool).drain();
  await deliver({
    ...success(payment.providerReference),
    type: 'payment.refunded',
    refundId: '返金 α #1',
    amountMinor: 3000,
  });
  await new WebhookWorker(pool).drain();
  expect((await balance(pool, USERS.alice)).available).toBe(7000n);
  expect(
    (
      await pool.query(
        "SELECT to_char(succeeded_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS precise FROM topups",
      )
    ).rows[0].precise,
  ).toBe('2026-01-15 23:59:59.999998');
});
test('signed invalid UTF-8 is rejected before replacement characters can change event identity', async () => {
  const prefix = JSON.stringify(success('unknown'));
  const raw = Buffer.concat([
    Buffer.from(prefix.slice(0, prefix.indexOf('unknown'))),
    Buffer.from([0xc3, 0x28]),
    Buffer.from(prefix.slice(prefix.indexOf('unknown') + 'unknown'.length)),
  ]);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing audit listener');
    const response = await fetch(`http://127.0.0.1:${address.port}/webhooks/provider`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Provider-Signature': provider.sign(raw),
      },
      body: raw,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(await count(pool, 'webhook_events')).toBe(0);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('legacy millisecond event hashes replay genuine microsecond payloads but reject changed facts', async () => {
  const { createHash } = await import('node:crypto');
  const payment = await topup();
  const event = {
    ...success(payment.providerReference),
    occurredAt: '2026-01-15T23:59:59.123456Z',
  };
  const legacyHash = createHash('sha256')
    .update(
      JSON.stringify([
        event.eventId,
        event.type,
        event.providerReference,
        event.amountMinor,
        event.currency,
        new Date(event.occurredAt).toISOString(),
        null,
      ]),
    )
    .digest('hex');
  await pool.query(
    `INSERT INTO webhook_events(event_id,provider_reference,payload,payload_hash)
    VALUES($1,$2,$3,$4)`,
    [event.eventId, event.providerReference, event, legacyHash],
  );
  expect((await deliver(event)).body.duplicate).toBe(true);
  expect((await deliver({ ...event, occurredAt: '2026-01-15T23:59:59.123457Z' })).status).toBe(409);
  expect((await deliver({ ...event, occurredAt: '2026-01-15T23:59:59.123000Z' })).status).toBe(409);
  await new WebhookWorker(pool).drain();
  expect((await balance(pool, USERS.alice)).available).toBe(10000n);
  expect(await count(pool, 'ledger_entries')).toBe(1);
});
