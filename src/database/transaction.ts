import type { Pool, PoolClient } from 'pg';
import { sqlCode } from '../common/errors';
import { logger } from '../common/logger';

export async function transaction<T>(
  pool: Pool,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    let committing = false;
    let broken = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const result = await run(client);
      committing = true;
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true;
      }
      // Once COMMIT has been sent its outcome may be unknown. Let the caller retry its durable key.
      if (!committing && ['40P01', '40001'].includes(sqlCode(error) ?? '') && attempt < 2) {
        logger.warn({ attempt, code: sqlCode(error) }, 'Retrying aborted transaction');
        continue;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }
}
