import { parseJson } from '../common/json';
import { readFile } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { parseArgs } from 'node:util';
import { ZodError } from 'zod';
import { logger } from '../common/logger';
import { createPool } from '../database/pool';
import { reconcile, utcDay, parseReport } from '../modules/reconciliation';
class InputError extends Error {}
async function main() {
  let values: { date?: string; file?: string };
  try {
    values = parseArgs({ options: { date: { type: 'string' }, file: { type: 'string' } } }).values;
  } catch {
    throw new InputError('Use --date YYYY-MM-DD --file report.json.');
  }
  if (!values.date || !values.file)
    throw new InputError('Both --date YYYY-MM-DD and --file report.json are required.');
  if (!process.env.DATABASE_URL) throw new InputError('DATABASE_URL is required.');
  try {
    utcDay(values.date);
  } catch {
    throw new InputError('The date must be a valid UTC calendar date in YYYY-MM-DD format.');
  }
  let raw: Buffer;
  try {
    raw = await readFile(values.file);
  } catch {
    throw new InputError('Cannot read the provider report file.');
  }
  if (!isUtf8(raw)) throw new InputError('The provider report is not valid UTF-8 JSON.');
  let input: unknown;
  try {
    input = parseJson(raw.toString('utf8'));
  } catch {
    throw new InputError('The provider report is not valid JSON.');
  }
  try {
    parseReport(input);
  } catch (error) {
    const detail = error instanceof ZodError ? error.issues[0]?.message : undefined;
    throw new InputError(`Malformed provider report${detail ? `: ${detail}` : '.'}`);
  }
  const pool = createPool(process.env.DATABASE_URL);
  try {
    const report = await reconcile(pool, values.date, input);
    if (report.status === 'MISMATCH')
      logger.warn({ date: values.date, summary: report.summary }, 'Reconciliation discrepancies');
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === 'MATCH' ? 0 : 1;
  } finally {
    await pool.end();
  }
}
void main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      error: {
        code: 'RECONCILIATION_FAILED',
        message:
          error instanceof InputError ? error.message : 'Reconciliation database execution failed.',
      },
    }),
  );
  process.exitCode = 2;
});
