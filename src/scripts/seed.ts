import { createPool } from '../database/pool';
import { seed, USERS } from '../database/seed';
async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  if (process.env.NODE_ENV === 'production')
    throw new Error('Development seed is disabled in production');
  const pool = createPool(process.env.DATABASE_URL);
  try {
    await seed(pool);
    console.log(JSON.stringify({ users: USERS, initialAmountMinor: '100000' }, null, 2));
  } finally {
    await pool.end();
  }
}
void main().catch(() => {
  console.error('Development seed failed.');
  process.exitCode = 1;
});
