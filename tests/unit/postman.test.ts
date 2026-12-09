import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

interface RequestItem {
  name: string;
  event: { listen: string; script: { exec: string[] } }[];
}
const collection = JSON.parse(
  readFileSync(
    path.join(__dirname, '../../postman/LedgerPay-Simulation.postman_collection.json'),
    'utf8',
  ),
) as { item: { item: RequestItem[] }[] };
function script(prefix: string, listen = 'prerequest') {
  const item = collection.item
    .flatMap((folder) => folder.item)
    .find((r) => r.name.startsWith(prefix));
  const event = item?.event.find((e) => e.listen === listen);
  if (!event) throw new Error(`Missing ${prefix} ${listen} script`);
  return event.script.exec.join('\n');
}

// These are collection control-flow tests, not substitutes for the real PostgreSQL
// financial/concurrency tests or the actual Newman/desktop verification.
function execute(
  source: string,
  initial: Record<string, string>,
  secret = 'local-only-unit-test-secret',
) {
  const values = new Map(Object.entries(initial));
  const tests: { name: string; passed: boolean }[] = [];
  let skipped = false;
  let next: unknown;
  let error: unknown;
  const variables: Record<string, string> = {
    aliceUserId: 'alice',
    bobUserId: 'bob',
    charlieUserId: 'charlie',
    pollTimeoutMs: '1000',
  };
  const state = {
    get: (key: string) => values.get(key),
    set: (key: string, value: string) => values.set(key, value),
    unset: (key: string) => values.delete(key),
    toObject: () => Object.fromEntries(values),
  };
  const pm = {
    collectionVariables: state,
    environment: { get: () => secret },
    variables: { get: (key: string) => variables[key], replaceIn: () => 'unit-guid' },
    info: { requestId: 'poll' },
    execution: {
      setNextRequest: (value: unknown) => {
        next = value;
      },
      skipRequest: () => {
        skipped = true;
        throw new Error('REQUEST_SKIPPED');
      },
    },
    test: (name: string, assertion: () => void) => {
      try {
        assertion();
        tests.push({ name, passed: true });
      } catch {
        tests.push({ name, passed: false });
      }
    },
    expect: (actual: unknown) => ({
      to: {
        equal: (expected: unknown) => assert.equal(actual, expected),
        match: (pattern: RegExp) => assert.ok(pattern.test(String(actual))),
      },
    }),
    response: {
      code: 200,
      json: () => ({ currency: 'NGN', balanceMinor: '0', outstandingReceivableMinor: '0' }),
    },
  };
  try {
    vm.runInNewContext(source, { pm, Date, setTimeout });
  } catch (caught) {
    error = caught;
  }
  return { values, tests, skipped, next, error };
}

test('a restart preserves financial intent even when the original HTTP acknowledgement was lost', () => {
  const initial = {
    sim_runId: 'old-run',
    sim_financialStarted: 'true',
    sim_transferBody: 'retained-body',
  };
  const result = execute(script('01.'), initial);
  expect(result.skipped).toBe(true);
  expect(result.next).toBe(null);
  expect(Object.fromEntries(result.values)).toEqual(initial);
  expect(result.tests.some((t) => !t.passed)).toBe(true);
});

test('a restart preserves legacy interrupted top-up and provider references', () => {
  const initial = {
    sim_runId: 'old-run',
    sim_topupId: 'old-topup',
    sim_providerReference: 'old-reference',
  };
  const result = execute(script('01.'), initial);
  expect(result.skipped).toBe(true);
  expect(Object.fromEntries(result.values)).toEqual(initial);
});

test('a completed simulation can start a fresh run and clear its old context', () => {
  const result = execute(script('01.'), {
    sim_runId: 'completed',
    sim_completedRunId: 'completed',
    sim_financialStarted: 'true',
    sim_topupId: 'old',
  });
  expect(result.error).toBeUndefined();
  expect(result.values.get('sim_runId')).toBe('postman-unit-guid');
  expect(result.values.has('sim_topupId')).toBe(false);
  expect(result.values.has('sim_financialStarted')).toBe(false);
});

test('a run that has not started any financial request can restart', () => {
  const result = execute(script('01.'), { sim_runId: 'setup-only' });
  expect(result.error).toBeUndefined();
  expect(result.values.get('sim_runId')).toBe('postman-unit-guid');
});

test('financial intent is recorded before the top-up request is sent', () => {
  const result = execute(script('06.'), { sim_runId: 'current-run' });
  expect(result.error).toBeUndefined();
  expect(result.values.get('sim_financialStarted')).toBe('true');
  expect(result.values.has('sim_topupId')).toBe(false);
});

test('a missing signing secret reports failure and skips initialization', () => {
  const result = execute(script('01.'), {}, '');
  expect(result.skipped).toBe(true);
  expect(result.values.has('sim_runId')).toBe(false);
  expect(result.tests.some((t) => !t.passed)).toBe(true);
});

test('a timed-out wallet poll clears its deadline so the same step can be deliberately retried', () => {
  const result = execute(script('14.', 'test'), {
    sim_runId: 'current',
    sim_aliceStart: '100000',
    sim_poll_poll: String(Date.now() - 10000),
  });
  expect(result.values.has('sim_poll_poll')).toBe(false);
  expect(result.tests.some((t) => !t.passed)).toBe(true);
  expect(result.next).toBe(null);
  expect(String(result.error)).toContain('Simulation stopped');
});
