import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/app';
import { seed } from '../../src/database/seed';
import {
  isolatedPool,
  reset,
  fund,
  balance,
  count,
  blockedRequests,
  USERS,
  SECRET,
} from '../helpers/database';

const pool = isolatedPool();
const secondPool = isolatedPool();
const app = createApp(pool, SECRET);
const otherApp = createApp(secondPool, SECRET);
const body = { fromUserId: USERS.alice, toUserId: USERS.bob, amountMinor: 5000, currency: 'NGN' };
const send = (key: string, input: object = body, target = app) =>
  request(target).post('/transfers').set('Idempotency-Key', key).send(input);
beforeEach(async () => reset(pool));
afterAll(async () => {
  await Promise.all([pool.end(), secondPool.end()]);
});

test('idempotent retry preserves exact serialized response and one financial effect', async () => {
  await fund(pool, USERS.alice, 10000n);
  const first = await send('retry');
  const again = await send('retry', {
    currency: 'NGN',
    amountMinor: 5000,
    toUserId: USERS.bob,
    fromUserId: USERS.alice.toUpperCase(),
  });
  expect(first.status).toBe(201);
  expect(again.status).toBe(first.status);
  expect(again.text).toBe(first.text);
  expect(await count(pool, 'transfers')).toBe(1);
  expect(
    (await pool.query("SELECT * FROM ledger_entries WHERE reference_type='transfer'")).rowCount,
  ).toBe(1);
  expect((await balance(pool, USERS.alice)).available).toBe(5000n);
  expect((await balance(pool, USERS.bob)).available).toBe(5000n);
});
test('overlapping same-key retries across apps wait then return the original response', async () => {
  await fund(pool, USERS.alice, 10000n);
  const results = await blockedRequests(pool, USERS.alice, [
    () => send('parallel').then((v) => v),
    () => send('parallel', body, otherApp).then((v) => v),
    () => send('parallel').then((v) => v),
  ]);
  expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
  expect(new Set(results.map((r) => r.text)).size).toBe(1);
  expect(await count(pool, 'transfers')).toBe(1);
});
test('same key with changed body is a conflict, including overlapping requests', async () => {
  await fund(pool, USERS.alice, 10000n);
  const results = await blockedRequests(pool, USERS.alice, [
    () => send('conflict').then((v) => v),
    () => send('conflict', { ...body, amountMinor: 1000 }, otherApp).then((v) => v),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(results.find((r) => r.status === 409)!.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  expect(await count(pool, 'transfers')).toBe(1);
});
test('concurrent overdraw is prevented with independent connections and separate apps', async () => {
  await fund(pool, USERS.alice, 10000n);
  const input = { ...body, amountMinor: 8000 };
  const results = await blockedRequests(pool, USERS.alice, [
    () => send('a', input).then((v) => v),
    () => send('b', input, otherApp).then((v) => v),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(results.find((r) => r.status === 409)!.body.error.code).toBe('INSUFFICIENT_FUNDS');
  expect((await balance(pool, USERS.alice)).available).toBe(2000n);
  expect((await balance(pool, USERS.bob)).available).toBe(8000n);
  expect(await count(pool, 'transfers')).toBe(1);
  expect(
    (await pool.query("SELECT * FROM ledger_entries WHERE reference_type='transfer'")).rowCount,
  ).toBe(1);
});
test('insufficient-funds response stays unchanged after later funding', async () => {
  const first = await send('insufficient');
  await fund(pool, USERS.alice, 10000n);
  const retry = await send('insufficient');
  expect(first.status).toBe(409);
  expect(retry.text).toBe(first.text);
  expect(await count(pool, 'transfers')).toBe(0);
});
test('missing key is rejected before claiming idempotency', async () => {
  const result = await request(app).post('/transfers').send(body);
  expect(result.status).toBe(400);
  expect(result.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  expect(await count(pool, 'idempotency_keys')).toBe(0);
});
test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '5000', null])(
  'invalid amount %p is rejected',
  async (amountMinor) => {
    const result = await send('bad', { ...body, amountMinor });
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_AMOUNT');
    expect(await count(pool, 'idempotency_keys')).toBe(0);
  },
);
test.each([
  [{ ...body, currency: 'EUR' }, 400, 'VALIDATION_ERROR'],
  [{ ...body, toUserId: USERS.charlie }, 422, 'CURRENCY_MISMATCH'],
  [{ ...body, toUserId: USERS.alice }, 400, 'SELF_TRANSFER_NOT_ALLOWED'],
  [{ ...body, toUserId: randomUUID() }, 404, 'USER_NOT_FOUND'],
  [{ ...body, unexpected: true }, 400, 'VALIDATION_ERROR'],
])('business/schema rejection %#', async (input, status, code) => {
  const result = await send('validation', input);
  expect(result.status).toBe(status);
  expect(result.body.error.code).toBe(code);
  expect(await count(pool, 'ledger_entries')).toBe(0);
});
test('missing wallet is distinct from missing user', async () => {
  const userId = randomUUID();
  await pool.query('INSERT INTO users(id,name) VALUES($1,$2)', [userId, 'No wallet']);
  const result = await send('no-wallet', { ...body, toUserId: userId });
  expect(result.status).toBe(404);
  expect(result.body.error.code).toBe('WALLET_NOT_FOUND');
});
test('exact balance transfer succeeds', async () => {
  await fund(pool, USERS.alice, 5000n);
  expect((await send('exact')).status).toBe(201);
  expect((await balance(pool, USERS.alice)).available).toBe(0n);
});
test('reverse direction concurrent transfers finish without deadlock or money creation', async () => {
  await fund(pool, USERS.alice, 10000n);
  await fund(pool, USERS.bob, 10000n);
  const results = await blockedRequests(pool, USERS.alice, [
    () => send('forward').then((v) => v),
    () =>
      send('reverse', { ...body, fromUserId: USERS.bob, toUserId: USERS.alice }, otherApp).then(
        (v) => v,
      ),
  ]);
  expect(results.map((r) => r.status)).toEqual([201, 201]);
  expect((await balance(pool, USERS.alice)).available).toBe(10000n);
  expect((await balance(pool, USERS.bob)).available).toBe(10000n);
});
test('failed posting rolls back transfer and key, allowing a safe retry', async () => {
  await fund(pool, USERS.alice, 10000n);
  await pool.query(`CREATE FUNCTION fail_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.reference_type='transfer' THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_transfer BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION fail_transfer()`);
  expect((await send('rollback')).status).toBe(500);
  expect(await count(pool, 'transfers')).toBe(0);
  expect(await count(pool, 'idempotency_keys')).toBe(0);
  expect((await balance(pool, USERS.alice)).available).toBe(10000n);
  await pool.query('DROP TRIGGER fail_transfer ON ledger_entries');
  expect((await send('rollback')).status).toBe(201);
});
test('ledger rejects update, delete, truncate, zero amounts and cross-currency accounts', async () => {
  await fund(pool, USERS.alice, 10000n);
  await expect(pool.query('UPDATE ledger_entries SET amount_minor=1')).rejects.toMatchObject({
    code: '23514',
  });
  await expect(pool.query('DELETE FROM ledger_entries')).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query('TRUNCATE ledger_entries')).rejects.toMatchObject({ code: '23514' });
  const accounts = await pool.query<{ account_id: string }>(
    'SELECT account_id FROM wallets WHERE user_id=ANY($1::uuid[]) ORDER BY user_id',
    [[USERS.alice, USERS.charlie]],
  );
  await expect(
    pool.query(
      `INSERT INTO ledger_entries(id,debit_account_id,credit_account_id,amount_minor,currency,reference_type,reference_id,movement_type)
    VALUES($1,$2,$3,1,'NGN','test','bad','test')`,
      [randomUUID(), accounts.rows[0]!.account_id, accounts.rows[1]!.account_id],
    ),
  ).rejects.toMatchObject({ code: '23503' });
  await expect(
    pool.query(
      `INSERT INTO ledger_entries(id,debit_account_id,credit_account_id,amount_minor,currency,reference_type,reference_id,movement_type)
    SELECT $1,debit_account_id,credit_account_id,0,currency,'test','zero','test' FROM ledger_entries LIMIT 1`,
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: '23514' });
});
test('seed is repeatable and balances and paginated ledger are derived from journal entries', async () => {
  await seed(pool);
  await seed(pool);
  expect(await count(pool, 'ledger_entries')).toBe(3);
  const wallet = await request(app).get(`/wallets/${USERS.alice}`);
  expect(wallet.status).toBe(200);
  expect(wallet.body.balanceMinor).toBe('100000');
  expect(wallet.body.outstandingReceivableMinor).toBe('0');
  const page = await request(app).get(`/wallets/${USERS.alice}/ledger?limit=1&offset=0`);
  expect(page.body.entries).toHaveLength(1);
  expect(page.body.entries[0].amountMinor).toBe('100000');
  expect((await request(app).get(`/wallets/${USERS.alice}/ledger?limit=101`)).status).toBe(400);
});
test('health, readiness, 404, malformed body and body size errors are safe', async () => {
  expect((await request(app).get('/health')).status).toBe(200);
  expect((await request(app).get('/ready')).status).toBe(200);
  expect((await request(app).get('/missing')).status).toBe(404);
  expect((await request(app).post('/transfers').type('json').send('{')).status).toBe(400);
  expect(
    (
      await request(app)
        .post('/transfers')
        .send({ large: 'x'.repeat(20000) })
    ).status,
  ).toBe(413);
  expect((await send('x'.repeat(129))).status).toBe(400);
});

test('balances above the safe integer range remain exact decimal strings', async () => {
  const amount = BigInt(Number.MAX_SAFE_INTEGER);
  await fund(pool, USERS.alice, amount);
  await fund(pool, USERS.alice, amount);
  const wallet = await request(app).get(`/wallets/${USERS.alice}`);
  expect(wallet.body.balanceMinor).toBe((amount * 2n).toString());
  const result = await send('large', { ...body, amountMinor: Number.MAX_SAFE_INTEGER });
  expect(result.status).toBe(201);
  expect(result.body.amountMinor).toBe(amount.toString());
  expect((await balance(pool, USERS.alice)).available).toBe(amount);
  expect((await balance(pool, USERS.bob)).available).toBe(amount);
});
test('movement references and distinct debit and credit are enforced by PostgreSQL', async () => {
  await fund(pool, USERS.alice, 1n);
  await expect(
    pool.query(
      `INSERT INTO ledger_entries(id,debit_account_id,credit_account_id,amount_minor,currency,reference_type,reference_id,movement_type)
    SELECT $1,debit_account_id,credit_account_id,amount_minor,currency,reference_type,reference_id,movement_type FROM ledger_entries LIMIT 1`,
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: '23505' });
  await expect(
    pool.query(
      `INSERT INTO ledger_entries(id,debit_account_id,credit_account_id,amount_minor,currency,reference_type,reference_id,movement_type)
    SELECT $1,credit_account_id,credit_account_id,1,currency,'test','identical','test' FROM ledger_entries LIMIT 1`,
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: '23514' });
});

test('lost COMMIT acknowledgement is not retried and the durable key resolves the outcome', async () => {
  await fund(pool, USERS.alice, 10000n);
  let commitCalls = 0;
  const uncertainPool = new Proxy(pool, {
    get(target, property) {
      if (property !== 'connect') return Reflect.get(target, property);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(connection, member) {
            if (member === 'query')
              return async (sql: string, values?: unknown[]) => {
                const result = await connection.query(sql, values);
                if (sql === 'COMMIT') {
                  commitCalls++;
                  throw new Error('connection terminated after COMMIT was accepted');
                }
                return result;
              };
            if (member === 'release') return connection.release.bind(connection);
            return Reflect.get(connection, member);
          },
        });
      };
    },
  });
  const uncertain = await send('lost-response', body, createApp(uncertainPool, SECRET));
  expect(uncertain.status).toBe(503);
  expect(commitCalls).toBe(1);
  const replay = await send('lost-response');
  expect(replay.status).toBe(201);
  expect(await count(pool, 'transfers')).toBe(1);
  expect((await balance(pool, USERS.alice)).available).toBe(5000n);
  const original = await pool.query<{ response_body: string }>(
    "SELECT response_body FROM idempotency_keys WHERE key='lost-response'",
  );
  expect(replay.text).toBe(original.rows[0]!.response_body);
});
test('readiness returns 503 when the database pool is unavailable', async () => {
  const closed = isolatedPool();
  await closed.end();
  const response = await request(createApp(closed, SECRET)).get('/ready');
  expect(response.status).toBe(503);
  expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
});

test.each(['9007199254740990.5', '1.0000000000000001', '1.0', '1e3'])(
  'rejects fractional/exponent monetary token %s before JSON rounding can hide it',
  async (token) => {
    const raw = JSON.stringify(body).replace('"amountMinor":5000', `"amountMinor":${token}`);
    const response = await request(app)
      .post('/transfers')
      .type('json')
      .set('Idempotency-Key', 'numeric-token')
      .send(raw);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_AMOUNT');
    expect(await count(pool, 'idempotency_keys')).toBe(0);
  },
);
