import { migrate } from '../../src/database/migrate';
import { isolatedPool, reset } from '../helpers/database';
const pool = isolatedPool();
beforeEach(async () => reset(pool));
afterAll(async () => pool.end());
test('migrations are repeatable, serialized and reject changed applied checksums', async () => {
  await Promise.all([migrate(pool), migrate(pool)]);
  expect((await pool.query('SELECT * FROM schema_migrations')).rowCount).toBe(2);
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
