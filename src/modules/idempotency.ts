import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError, errorBody } from '../common/errors';
import { logger } from '../common/logger';
import { transaction } from '../database/transaction';

export interface StoredResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
}
interface StoredRow {
  request_hash: string;
  status_code: number;
  response_body: string;
  response_headers: Record<string, string>;
}
export function jsonResponse(status: number, body: unknown): StoredResponse {
  return {
    status,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json; charset=utf-8' },
  };
}
export async function idempotent(
  pool: Pool,
  scope: string,
  key: string,
  canonical: string,
  execute: (client: PoolClient) => Promise<{ body: unknown; reference: string }>,
): Promise<StoredResponse> {
  const hash = createHash('sha256').update(canonical).digest('hex');
  const result = await transaction(pool, async (client) => {
    const claim = await client.query(
      `INSERT INTO idempotency_keys(scope,key,request_hash)
      VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key`,
      [scope, key, hash],
    );
    if (!claim.rowCount) {
      const result = await client.query<StoredRow>(
        'SELECT * FROM idempotency_keys WHERE scope=$1 AND key=$2',
        [scope, key],
      );
      const original = result.rows[0]!;
      if (original.request_hash !== hash) {
        logger.warn({ scope, code: 'IDEMPOTENCY_CONFLICT' }, 'Idempotency conflict');
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'The key was used with a different request.',
        );
      }
      if (!original.response_body || !original.status_code)
        throw new Error('Incomplete idempotency record');
      logger.info({ scope }, 'Idempotency replay');
      return {
        status: original.status_code,
        body: original.response_body,
        headers: original.response_headers,
      };
    }
    let response: StoredResponse;
    let reference: string | null = null;
    try {
      const result = await execute(client);
      reference = result.reference;
      response = jsonResponse(201, result.body);
    } catch (error) {
      // Domain validation occurs before mutations. SQL/infrastructure exceptions always abort.
      if (!(error instanceof AppError)) throw error;
      response = jsonResponse(error.status, errorBody(error));
    }
    await client.query(
      `UPDATE idempotency_keys SET status_code=$3,response_body=$4,
      response_headers=$5,business_reference=$6 WHERE scope=$1 AND key=$2`,
      [scope, key, response.status, response.body, response.headers, reference],
    );
    return response;
  });
  logger.info({ scope, status: result.status }, 'Financial operation committed or replayed');
  return result;
}
