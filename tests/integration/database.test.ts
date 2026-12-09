import { migrate } from '../../src/database/migrate';
import { isolatedPool, reset } from '../helpers/database';
const pool = isolatedPool();
beforeEach(async () => reset(pool));
afterAll(async () => pool.end());
test('migrations are repeatable, serialized and reject changed applied checksums', async () => {
  await Promise.all([migrate(pool), migrate(pool)]);
  expect((await pool.query('SELECT * FROM schema_migrations')).rowCount).toBe(3);
  await pool.query("UPDATE schema_migrations SET checksum='changed' WHERE name='001_initial.sql'");
  await expect(migrate(pool)).rejects.toThrow('Migration checksum changed');
});
test('cleanup refuses development databases and aliases of the configured development database', () => {
  const saved = process.env.TEST_DATABASE_URL;
  const development = process.env.DATABASE_URL;
  try {
    delete process.env.TEST_DATABASE_URL;
    expect(() => isolatedPool()).toThrow('TEST_DATABASE_URL is required');
    process.env.TEST_DATABASE_URL = 'postgresql://localhost/ledgerpay';
    expect(() => isolatedPool()).toThrow('Refusing cleanup');
    process.env.TEST_DATABASE_URL = saved;
    process.env.DATABASE_URL = saved;
    expect(() => isolatedPool()).toThrow('must differ');
  } finally {
    process.env.TEST_DATABASE_URL = saved;
    if (development === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = development;
  }
});

test('fresh seed identities are deterministic for users, wallets, accounts and currencies', async () => {
  const wallets = await pool.query<{
    id: string;
    account_id: string;
    receivable_account_id: string;
    currency: string;
  }>('SELECT id,account_id,receivable_account_id,currency FROM wallets ORDER BY user_id');
  expect(wallets.rows[0]).toEqual({
    id: '30000000-0000-4000-8000-000000000001',
    account_id: '10000000-0000-4000-8000-000000000001',
    receivable_account_id: '20000000-0000-4000-8000-000000000001',
    currency: 'NGN',
  });
  expect(wallets.rows[2]!.currency).toBe('USD');
  expect(
    (await pool.query("SELECT id FROM accounts WHERE kind='settlement' AND currency='NGN'")).rows[0]
      .id,
  ).toBe('00000000-0000-4000-8000-000000000001');
});
