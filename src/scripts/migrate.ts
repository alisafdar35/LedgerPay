import { createPool } from '../database/pool';
import { migrate } from '../database/migrate';
async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  const pool = createPool(process.env.DATABASE_URL);
  try {
    await migrate(pool);
    console.log('Migrations complete');
  } finally {
    await pool.end();
  }
}
void main().catch(() => {
  console.error('Migration failed; check database access and migration checksums.');
  process.exitCode = 1;
});
