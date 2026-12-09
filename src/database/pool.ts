import { Pool } from 'pg';
import { logger } from '../common/logger';
export function createPool(connectionString: string, applicationName = 'ledgerpay') {
  const pool = new Pool({
    connectionString,
    max: 12,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 10000,
    statement_timeout: 15000,
    idle_in_transaction_session_timeout: 20000,
    application_name: applicationName,
  });
  pool.on('error', () =>
    logger.error({ code: 'DATABASE_POOL_ERROR' }, 'Idle database connection failed'),
  );
  return pool;
}
