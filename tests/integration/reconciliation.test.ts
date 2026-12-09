import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import request from 'supertest';
import { createApp } from '../../src/app';
import { reconcile } from '../../src/modules/reconciliation';
import { acceptEvent } from '../../src/modules/webhooks';
import { MockPaymentProvider } from '../../src/providers/mock';
import { WebhookWorker } from '../../src/workers/webhook-worker';
import { isolatedPool, reset, USERS, SECRET } from '../helpers/database';
const pool = isolatedPool();
const app = createApp(pool, SECRET);
beforeEach(async () => reset(pool));
afterAll(async () => pool.end());
async function payment(amountMinor: number, occurredAt: string) {
  const topup = await request(app)
    .post('/topups')
    .send({ userId: USERS.alice, amountMinor, currency: 'NGN' });
  const reference = topup.body.providerReference as string;
  const success = new MockPaymentProvider(SECRET).event({
    type: 'payment.succeeded',
    providerReference: reference,
    amountMinor,
    currency: 'NGN',
  });
  await acceptEvent(pool, { ...success, occurredAt });
  await new WebhookWorker(pool).drain();
  return reference;
}
test('fixture identifies exact missing, amount and currency discrepancies and CLI exits 1', async () => {
  const execution = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/scripts/seed-reconciliation.ts'],
    {
      env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
      encoding: 'utf8',
    },
  );
  expect(execution.status).toBe(0);
  const report = JSON.parse(await readFile('examples/provider-report.json', 'utf8')) as unknown;
  const result = await reconcile(pool, '2026-01-15', report);
  expect(result.status).toBe('MISMATCH');
  expect(result.internalPaymentCount).toBe(4);
  expect(result.providerPaymentCount).toBe(4);
  expect(result.missingInternally).toEqual([
    {
      providerReference: 'demo-provider-only',
      amountMinor: '3000',
      currency: 'NGN',
      succeededAt: '2026-01-15T13:00:00.000Z',
    },
  ]);
  expect(result.missingFromProvider).toEqual([
    {
      providerReference: 'demo-internal-only',
      amountMinor: '7000',
      currency: 'NGN',
      succeededAt: '2026-01-15T12:00:00.000Z',
    },
  ]);
  expect(result.amountMismatches).toEqual([
    { providerReference: 'demo-amount', internalAmountMinor: '5000', providerAmountMinor: '6000' },
  ]);
  expect(result.currencyMismatches).toEqual([
    { providerReference: 'demo-currency', internalCurrency: 'NGN', providerCurrency: 'USD' },
  ]);
  const cli = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/scripts/reconcile.ts',
      '--date',
      '2026-01-15',
      '--file',
      'examples/provider-report.json',
    ],
    {
      env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
      encoding: 'utf8',
    },
  );
  expect(cli.status).toBe(1);
  expect(JSON.parse(cli.stdout)).toEqual(result);
});
test('UTC boundaries use half-open interval and include subsequently refunded gross payments', async () => {
  await payment(100, '2026-01-14T23:59:59.999Z');
  const start = await payment(200, '2026-01-15T00:00:00.000Z');
  const end = await payment(300, '2026-01-15T23:59:59.999Z');
  await payment(400, '2026-01-16T00:00:00.000Z');
  await acceptEvent(
    pool,
    new MockPaymentProvider(SECRET).event({
      type: 'payment.refunded',
      providerReference: start,
      amountMinor: 200,
      currency: 'NGN',
      refundId: 'full',
    }),
  );
  await new WebhookWorker(pool).drain();
  const result = await reconcile(pool, '2026-01-15', {
    payments: [
      {
        providerReference: start,
        amountMinor: 200,
        currency: 'NGN',
        succeededAt: '2026-01-15T00:00:00.000Z',
      },
      {
        providerReference: end,
        amountMinor: 300,
        currency: 'NGN',
        succeededAt: '2026-01-15T23:59:59.999Z',
      },
    ],
  });
  expect(result.status).toBe('MATCH');
  expect(result.internalPaymentCount).toBe(2);
});
test('CLI exits 0 for match, 2 for invalid input or missing file', async () => {
  for (const [date, file, expected] of [
    ['2026-01-16', 'examples/provider-report.json', 0],
    ['2026-02-30', 'examples/provider-report.json', 2],
    ['2026-01-15', 'does-not-exist.json', 2],
    ['2026-01-15', 'tests/fixtures/invalid-report.json', 2],
  ] as const) {
    const cli = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/scripts/reconcile.ts', '--date', date, '--file', file],
      {
        env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
        encoding: 'utf8',
      },
    );
    expect(cli.status).toBe(expected);
    if (expected === 2) expect(JSON.parse(cli.stderr).error.code).toBe('RECONCILIATION_FAILED');
  }
});

test('CLI rejects invalid UTF-8 instead of changing provider identity through replacement decoding', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ledgerpay-invalid-report-'));
  try {
    const file = path.join(directory, 'report.json');
    await writeFile(
      file,
      Buffer.concat([
        Buffer.from('{"payments":[{"providerReference":"invalid'),
        Buffer.from([0xc3, 0x28]),
        Buffer.from('","amountMinor":100,"currency":"NGN","succeededAt":"2026-01-15T12:00:00Z"}]}'),
      ]),
    );
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/scripts/reconcile.ts', '--date', '2026-01-15', '--file', file],
      {
        env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).error.message).toContain('UTF-8');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
