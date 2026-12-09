import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/app';
import { MockPaymentProvider } from '../../src/providers/mock';
import type { ProviderEvent } from '../../src/common/validation';
import { WebhookWorker } from '../../src/workers/webhook-worker';
import { isolatedPool, reset, balance, count, USERS, SECRET } from '../helpers/database';
const pool = isolatedPool();
const app = createApp(pool, SECRET);
const provider = new MockPaymentProvider(SECRET);
const worker = new WebhookWorker(pool);
beforeEach(async () => reset(pool));
afterAll(async () => pool.end());
async function topup(amountMinor = 10000) {
  const result = await request(app)
    .post('/topups')
    .send({ userId: USERS.alice, amountMinor, currency: 'NGN' });
  expect(result.status).toBe(201);
  return result.body as { id: string; providerReference: string };
}
function event(reference: string, amount = 10000, refundId?: string): ProviderEvent {
  const base = {
    eventId: randomUUID(),
    providerReference: reference,
    amountMinor: amount,
    currency: 'NGN' as const,
    occurredAt: '2026-01-15T12:00:00.000Z',
  };
  return refundId
    ? { ...base, type: 'payment.refunded', refundId }
    : { ...base, type: 'payment.succeeded' };
}
function deliver(payload: ProviderEvent) {
  const raw = JSON.stringify(payload);
  return request(app)
    .post('/webhooks/provider')
    .type('json')
    .set('X-Provider-Signature', provider.sign(Buffer.from(raw)))
    .send(raw);
}
async function status(id: string) {
  return (
    await pool.query<{ status: string; last_error: string; attempts: number }>(
      'SELECT status,last_error,attempts FROM webhook_events WHERE event_id=$1',
      [id],
    )
  ).rows[0]!;
}
async function success(reference: string, amount = 10000) {
  expect((await deliver(event(reference, amount))).status).toBe(200);
  await worker.drain();
}

test('pending topup does not credit; optional scoped idempotency returns exact original', async () => {
  const input = { userId: USERS.alice, amountMinor: 10000, currency: 'NGN' };
  const first = await request(app).post('/topups').set('Idempotency-Key', 'topup').send(input);
  const retry = await request(app).post('/topups').set('Idempotency-Key', 'topup').send(input);
  expect(first.status).toBe(201);
  expect(retry.text).toBe(first.text);
  expect(await count(pool, 'topups')).toBe(1);
  expect(await count(pool, 'ledger_entries')).toBe(0);
  expect(
    (
      await request(app)
        .post('/topups')
        .set('Idempotency-Key', 'topup')
        .send({ ...input, amountMinor: 2000 })
    ).status,
  ).toBe(409);
});
test('refund before success remains durable and settles with credit atomically', async () => {
  const payment = await topup();
  const refund = event(payment.providerReference, 3000, 'partial');
  expect((await deliver(refund)).status).toBe(200);
  expect(await worker.drain()).toBe(1);
  expect((await status(refund.eventId)).status).toBe('DEFERRED');
  expect((await balance(pool, USERS.alice)).available).toBe(0n);
  await success(payment.providerReference);
  expect((await status(refund.eventId)).status).toBe('PROCESSED');
  expect((await balance(pool, USERS.alice)).available).toBe(7000n);
  expect(await count(pool, 'ledger_entries')).toBe(2);
  expect((await pool.query('SELECT status FROM topups')).rows[0].status).toBe('PARTIALLY_REFUNDED');
});
test('full refund before success leaves zero available funds and one credit and refund', async () => {
  const payment = await topup();
  await deliver(event(payment.providerReference, 10000, 'full'));
  await worker.drain();
  await success(payment.providerReference);
  expect((await balance(pool, USERS.alice)).available).toBe(0n);
  expect(await count(pool, 'ledger_entries')).toBe(2);
  expect((await pool.query('SELECT status FROM topups')).rows[0].status).toBe('REFUNDED');
});
test('duplicate deliveries and different success event IDs credit only once', async () => {
  const payment = await topup();
  const first = event(payment.providerReference);
  expect((await deliver(first)).body.duplicate).toBe(false);
  expect((await deliver(first)).body.duplicate).toBe(true);
  await deliver(event(payment.providerReference));
  await worker.drain();
  expect(await count(pool, 'webhook_events')).toBe(2);
  expect(await count(pool, 'ledger_entries')).toBe(1);
  expect((await balance(pool, USERS.alice)).available).toBe(10000n);
});
test('duplicate refund IDs do not debit twice; conflicting refund amounts are invalid', async () => {
  const payment = await topup();
  await success(payment.providerReference);
  const refund = event(payment.providerReference, 3000, 'same-refund');
  await deliver(refund);
  await deliver({ ...refund, eventId: randomUUID() });
  const conflict = { ...refund, eventId: randomUUID(), amountMinor: 4000 };
  await deliver(conflict);
  await worker.drain();
  expect((await balance(pool, USERS.alice)).available).toBe(7000n);
  expect(await count(pool, 'refunds')).toBe(1);
  expect((await status(conflict.eventId)).last_error).toBe('REFUND_ID_CONFLICT');
});
test('multiple partial refunds respect cumulative bound and allow full refund', async () => {
  const payment = await topup();
  await success(payment.providerReference);
  await deliver(event(payment.providerReference, 3000, 'p1'));
  await deliver(event(payment.providerReference, 4000, 'p2'));
  await worker.drain();
  const excessive = event(payment.providerReference, 4000, 'too-much');
  await deliver(excessive);
  await worker.drain();
  expect((await status(excessive.eventId)).last_error).toBe('EXCESSIVE_REFUND');
  expect((await balance(pool, USERS.alice)).available).toBe(3000n);
  await deliver(event(payment.providerReference, 3000, 'p3'));
  await worker.drain();
  expect((await balance(pool, USERS.alice)).available).toBe(0n);
  expect((await pool.query('SELECT refunded_minor,status FROM topups')).rows[0]).toMatchObject({
    refunded_minor: '10000',
    status: 'REFUNDED',
  });
});
test('spent refund is fully accounted for and future topups recover debt', async () => {
  const payment = await topup();
  await success(payment.providerReference);
  const transfer = await request(app).post('/transfers').set('Idempotency-Key', 'spend').send({
    fromUserId: USERS.alice,
    toUserId: USERS.bob,
    amountMinor: 8000,
    currency: 'NGN',
  });
  expect(transfer.status).toBe(201);
  await deliver(event(payment.providerReference, 5000, 'spent'));
  await worker.drain();
  expect(await balance(pool, USERS.alice)).toEqual({ available: 0n, outstanding: 3000n });
  const wallet = await request(app).get(`/wallets/${USERS.alice}`);
  expect(wallet.body.outstandingReceivableMinor).toBe('3000');
  const refunds = await pool.query<{ total: string }>(
    "SELECT SUM(amount_minor)::text AS total FROM ledger_entries WHERE reference_type='refund'",
  );
  expect(refunds.rows[0]!.total).toBe('5000');
  const later = await topup(5000);
  await success(later.providerReference, 5000);
  expect(await balance(pool, USERS.alice)).toEqual({ available: 2000n, outstanding: 0n });
});
test('incoming transfers recover receivable partially then fully without duplicating settlement', async () => {
  const payment = await topup();
  await success(payment.providerReference);
  await request(app).post('/transfers').set('Idempotency-Key', 'spend').send({
    fromUserId: USERS.alice,
    toUserId: USERS.bob,
    amountMinor: 10000,
    currency: 'NGN',
  });
  await deliver(event(payment.providerReference, 5000, 'debt'));
  await worker.drain();
  for (const [key, amount] of [
    ['partial', 2000],
    ['full', 4000],
  ] as const) {
    const response = await request(app).post('/transfers').set('Idempotency-Key', key).send({
      fromUserId: USERS.bob,
      toUserId: USERS.alice,
      amountMinor: amount,
      currency: 'NGN',
    });
    expect(response.status).toBe(201);
    if (key === 'partial')
      expect(await balance(pool, USERS.alice)).toEqual({ available: 0n, outstanding: 3000n });
  }
  expect(await balance(pool, USERS.alice)).toEqual({ available: 1000n, outstanding: 0n });
  expect((await balance(pool, USERS.bob)).available).toBe(4000n);
});
test('already accepted refunds are settled before prior debt recovery', async () => {
  const original = await topup();
  await success(original.providerReference);
  await request(app).post('/transfers').set('Idempotency-Key', 'spend').send({
    fromUserId: USERS.alice,
    toUserId: USERS.bob,
    amountMinor: 10000,
    currency: 'NGN',
  });
  await deliver(event(original.providerReference, 5000, 'old-debt'));
  await worker.drain();
  const later = await topup();
  await deliver(event(later.providerReference, 7000, 'known-refund'));
  await worker.drain();
  await success(later.providerReference);
  expect(await balance(pool, USERS.alice)).toEqual({ available: 0n, outstanding: 2000n });
});
test.each([undefined, 'bad', 'a'.repeat(64), 'a'.repeat(63), 'gg'.repeat(32)])(
  'invalid signature %p never reaches inbox',
  async (signature) => {
    let call = request(app).post('/webhooks/provider').type('json');
    if (signature) call = call.set('X-Provider-Signature', signature);
    const result = await call.send(JSON.stringify(event('unknown')));
    expect(result.status).toBe(401);
    expect(result.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
    expect(await count(pool, 'webhook_events')).toBe(0);
    expect(await count(pool, 'ledger_entries')).toBe(0);
  },
);
test('raw-body whitespace tampering fails while exact signed whitespace is accepted', async () => {
  const raw = JSON.stringify(event('unknown'), null, 2);
  const signature = provider.sign(Buffer.from(raw));
  const altered = await request(app)
    .post('/webhooks/provider')
    .type('json')
    .set('X-Provider-Signature', signature)
    .send(raw + ' ');
  expect(altered.status).toBe(401);
  expect(
    (
      await request(app)
        .post('/webhooks/provider')
        .type('json')
        .set('X-Provider-Signature', signature)
        .send(raw)
    ).status,
  ).toBe(200);
});
test('signed invalid JSON and strict invalid payloads are rejected before inbox', async () => {
  for (const raw of [
    '{',
    JSON.stringify({ ...event('unknown'), extra: true }),
    JSON.stringify({ ...event('unknown'), amountMinor: 0 }),
  ]) {
    const response = await request(app)
      .post('/webhooks/provider')
      .type('json')
      .set('X-Provider-Signature', provider.sign(Buffer.from(raw)))
      .send(raw);
    expect(response.status).toBe(400);
  }
  expect(await count(pool, 'webhook_events')).toBe(0);
});
test('unsupported content type and oversized webhook body are rejected', async () => {
  expect((await request(app).post('/webhooks/provider').type('text').send('{}')).status).toBe(415);
  expect(
    (await request(app).post('/webhooks/provider').type('json').send('x'.repeat(40000))).status,
  ).toBe(413);
});
test('event ID reuse with altered payload returns conflict and preserves original', async () => {
  const first = event('unknown');
  expect((await deliver(first)).status).toBe(200);
  expect((await deliver({ ...first, amountMinor: 100 })).status).toBe(409);
  expect(await count(pool, 'webhook_events')).toBe(1);
});
test('unknown reference, amount and currency mismatch events are permanently invalid', async () => {
  const payment = await topup();
  const invalid = [
    event('unknown'),
    event(payment.providerReference, 9999),
    { ...event(payment.providerReference), currency: 'USD' as const },
  ];
  for (const payload of invalid) await deliver(payload);
  await worker.drain();
  for (const payload of invalid) expect((await status(payload.eventId)).status).toBe('INVALID');
  expect(await count(pool, 'ledger_entries')).toBe(0);
});
test('concurrent workers coordinate payment events and cannot duplicate postings', async () => {
  const payment = await topup();
  for (let i = 0; i < 5; i++) await deliver(event(payment.providerReference));
  await deliver(event(payment.providerReference, 3000, 'parallel-refund'));
  const second = new WebhookWorker(pool);
  await Promise.all([worker.drain(), second.drain()]);
  await worker.drain();
  expect(await count(pool, 'ledger_entries')).toBe(2);
  expect((await balance(pool, USERS.alice)).available).toBe(7000n);
  expect(
    (await pool.query("SELECT * FROM webhook_events WHERE status<>'PROCESSED'")).rowCount,
  ).toBe(0);
});
test('worker posting failure rolls back all effects and retries safely after backoff', async () => {
  const payment = await topup();
  const payload = event(payment.providerReference);
  await deliver(payload);
  await pool.query(`CREATE FUNCTION fail_credit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected transient failure' USING ERRCODE='40001'; END $$;
    CREATE TRIGGER fail_credit BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION fail_credit()`);
  expect(await worker.processNext()).toBe(true);
  expect(await count(pool, 'ledger_entries')).toBe(0);
  expect((await status(payload.eventId)).status).toBe('PENDING');
  expect((await status(payload.eventId)).attempts).toBe(1);
  expect((await pool.query('SELECT status FROM topups')).rows[0].status).toBe('PENDING');
  expect(await worker.processNext()).toBe(false);
  await pool.query('DROP TRIGGER fail_credit ON ledger_entries');
  await pool.query('UPDATE webhook_events SET next_retry_at=now()');
  await worker.drain();
  expect(await count(pool, 'ledger_entries')).toBe(1);
  expect((await status(payload.eventId)).status).toBe('PROCESSED');
});
test('transient retry exhaustion is durable and visible without partial financial effects', async () => {
  const payment = await topup();
  const payload = event(payment.providerReference);
  await deliver(payload);
  await pool.query(`CREATE FUNCTION fail_credit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected transient failure' USING ERRCODE='40001'; END $$;
    CREATE TRIGGER fail_credit BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION fail_credit()`);
  await pool.query('UPDATE webhook_events SET failure_count=7');
  await worker.processNext();
  expect((await status(payload.eventId)).status).toBe('DEAD');
  expect(await count(pool, 'ledger_entries')).toBe(0);
});
test('topup currency and nonexistent user validation do not create payments', async () => {
  expect(
    (
      await request(app)
        .post('/topups')
        .send({ userId: USERS.charlie, amountMinor: 100, currency: 'NGN' })
    ).status,
  ).toBe(422);
  expect(
    (
      await request(app)
        .post('/topups')
        .send({ userId: randomUUID(), amountMinor: 100, currency: 'NGN' })
    ).status,
  ).toBe(404);
  expect(await count(pool, 'topups')).toBe(0);
});
test('webhook acceptance failure returns a retryable error without acknowledging', async () => {
  // A connected pool whose database statement fails gives a genuine durable acceptance failure.
  await pool.query(`CREATE FUNCTION fail_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'database unavailable' USING ERRCODE='08006'; END $$;
    CREATE TRIGGER fail_inbox BEFORE INSERT ON webhook_events FOR EACH ROW EXECUTE FUNCTION fail_inbox()`);
  expect((await deliver(event('not-stored'))).status).toBe(503);
  expect(await count(pool, 'webhook_events')).toBe(0);
});

test('deferred attempts do not consume transient retry budget and stopping a drain is immediate', async () => {
  const payment = await topup();
  const refund = event(payment.providerReference, 1000, 'deferred');
  await deliver(refund);
  await worker.drain();
  await pool.query('UPDATE webhook_events SET attempts=100,next_retry_at=now()');
  expect(await worker.drain(50, () => true)).toBe(0);
  expect(await worker.processNext()).toBe(true);
  expect((await status(refund.eventId)).status).toBe('DEFERRED');
  await success(payment.providerReference);
  expect((await balance(pool, USERS.alice)).available).toBe(9000n);
});

test('a failure after partial refund posting rolls back recovery, debt and event state together', async () => {
  const payment = await topup();
  await success(payment.providerReference);
  await request(app).post('/transfers').set('Idempotency-Key', 'spend-before-refund').send({
    fromUserId: USERS.alice,
    toUserId: USERS.bob,
    amountMinor: 8000,
    currency: 'NGN',
  });
  const refund = event(payment.providerReference, 5000, 'partially-posted');
  await deliver(refund);
  await pool.query(`CREATE FUNCTION fail_debt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.movement_type='receivable' THEN RAISE EXCEPTION 'transient' USING ERRCODE='40001'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_debt BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION fail_debt()`);
  await worker.processNext();
  expect(await balance(pool, USERS.alice)).toEqual({ available: 2000n, outstanding: 0n });
  expect(await count(pool, 'refunds')).toBe(0);
  expect((await pool.query('SELECT refunded_minor FROM topups')).rows[0].refunded_minor).toBe('0');
  expect((await status(refund.eventId)).status).toBe('PENDING');
  await pool.query('DROP TRIGGER fail_debt ON ledger_entries');
  await pool.query('UPDATE webhook_events SET next_retry_at=now()');
  await worker.drain();
  expect(await balance(pool, USERS.alice)).toEqual({ available: 0n, outstanding: 3000n });
  expect(await count(pool, 'refunds')).toBe(1);
});
test('permanent database failures become DEAD without repeated financial attempts', async () => {
  const payment = await topup();
  const payload = event(payment.providerReference);
  await deliver(payload);
  await pool.query(`CREATE FUNCTION fail_permanently() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'invariant violation' USING ERRCODE='23514'; END $$;
    CREATE TRIGGER fail_permanently BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION fail_permanently()`);
  await worker.processNext();
  expect((await status(payload.eventId)).status).toBe('DEAD');
  expect((await status(payload.eventId)).last_error).toBe('PERMANENT_PROCESSING_FAILURE');
  expect(await count(pool, 'ledger_entries')).toBe(0);
});

test('refunds and transfers serialize on the same wallet across independent connections', async () => {
  const payment = await topup();
  await success(payment.providerReference);
  const refund = event(payment.providerReference, 6000, 'competing-refund');
  await deliver(refund);
  const { blockedRequests } = await import('../helpers/database');
  const results = await blockedRequests(pool, USERS.alice, [
    () =>
      request(app)
        .post('/transfers')
        .set('Idempotency-Key', 'competing-transfer')
        .send({
          fromUserId: USERS.alice,
          toUserId: USERS.bob,
          amountMinor: 8000,
          currency: 'NGN',
        })
        .then((response) => ({ status: response.status, processed: false })),
    () => worker.processNext().then((processed) => ({ status: 0, processed })),
  ]);
  expect(results[1]!.processed).toBe(true);
  const alice = await balance(pool, USERS.alice);
  const bob = await balance(pool, USERS.bob);
  if (results[0]!.status === 201) {
    expect(alice).toEqual({ available: 0n, outstanding: 4000n });
    expect(bob.available).toBe(8000n);
  } else {
    expect(results[0]!.status).toBe(409);
    expect(alice).toEqual({ available: 4000n, outstanding: 0n });
    expect(bob.available).toBe(0n);
  }
  expect((await status(refund.eventId)).status).toBe('PROCESSED');
});

test('valid HMAC cannot make a rounded fractional monetary token acceptable', async () => {
  const raw = JSON.stringify(event('precision')).replace(
    '"amountMinor":10000',
    '"amountMinor":9007199254740990.5',
  );
  const response = await request(app)
    .post('/webhooks/provider')
    .type('json')
    .set('X-Provider-Signature', provider.sign(Buffer.from(raw)))
    .send(raw);
  expect(response.status).toBe(400);
  expect(response.body.error.code).toBe('INVALID_AMOUNT');
  expect(await count(pool, 'webhook_events')).toBe(0);
});
