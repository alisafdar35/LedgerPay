# Verification evidence

Local verification performed on **2026-12-09 (Asia/Karachi)** with Node **22.23.2**, TypeScript **5.9.3**, npm **10.9.8** and real PostgreSQL **16.15** natively on macOS and **16.16** in Compose. The application containers run Node **22.24.0**. Results describe executed local checks; they do not claim a hosted GitHub Actions run or a production deployment.

| Check                                                                                         | Actual result                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm ci`                                                                                      | Passed; lockfile installation completed; 0 reported vulnerabilities                                                                                                                                        |
| `npm run db:migrate`                                                                          | Passed against the local development database                                                                                                                                                              |
| `node dist/scripts/migrate.js`                                                                | Passed; compiled migration assets resolve correctly                                                                                                                                                        |
| Manual journal audit                                                                          | Passed: zero currency imbalances, negative wallets/receivables, unmatched success credits, refund-total mismatches or incomplete idempotency records                                                       |
| Development seed                                                                              | Passed; repeated seed produces no extra funding; integration test asserts this                                                                                                                             |
| `npm test`                                                                                    | **78 passed, 0 failed, 0 skipped**, 5 suites                                                                                                                                                               |
| `npm run test:coverage`                                                                       | **78 passed, 0 failed**, 5 suites; measured coverage below                                                                                                                                                 |
| `npm run lint`                                                                                | Passed                                                                                                                                                                                                     |
| `npm run format:check`                                                                        | Passed                                                                                                                                                                                                     |
| `npm run typecheck`                                                                           | Passed for application and test TypeScript                                                                                                                                                                 |
| `npm run build`                                                                               | Passed; JavaScript, source maps and SQL migrations produced under `dist/`                                                                                                                                  |
| `npm audit`                                                                                   | **0 vulnerabilities**, including development dependencies                                                                                                                                                  |
| `npm audit --omit=dev`                                                                        | **0 vulnerabilities**                                                                                                                                                                                      |
| `npm exec --yes --package=@apidevtools/swagger-cli -- swagger-cli validate docs/openapi.yaml` | Passed; OpenAPI document is valid                                                                                                                                                                          |
| `docker compose config --quiet`                                                               | Passed                                                                                                                                                                                                     |
| Compiled API + independent worker HTTP smoke                                                  | Passed: liveness/readiness, Helmet and disabled X-Powered-By, pending top-up without credit, raw signed success and refund delivery, asynchronous worker effects, exact transfer replay, ledger pagination |
| Compiled process graceful shutdown                                                            | API and worker both exited **0** on SIGTERM                                                                                                                                                                |
| `npm run webhook:sign -- examples/webhook-success.json`                                       | Passed; emits a 64-character HMAC digest for the exact example file                                                                                                                                        |
| Reconciliation fixture + CLI demo                                                             | Passed: 4 internal/4 provider payments, one discrepancy in each missing/amount/currency category, expected exit **1**                                                                                      |
| Reconciliation CLI exit codes                                                                 | Tests verified **0** for match, **1** for discrepancies, **2** for invalid date/file/report                                                                                                                |
| GitHub Actions                                                                                | Workflow supplied; **not executed on GitHub**                                                                                                                                                              |
| Docker build and full Compose startup                                                         | **Passed**: images built, PostgreSQL/API healthy, migration and seed exited 0, worker running; API/worker user ID 1000. Docker HTTP payment smoke and graceful stop/restart passed.                        |

## Measured coverage

| Metric     | Coverage   |
| ---------- | ---------- |
| Statements | **97.75%** |
| Branches   | **94.83%** |
| Functions  | **97.50%** |
| Lines      | **98.48%** |

Coverage includes application, configuration, transaction, migration, seed, feature, provider and callable worker modules. It excludes CLI entrypoints, `server.ts` and `workers/main.ts`; compiled process/CLI smoke and subprocess tests exercise those entrypoints separately. Machine-readable totals and HTML/lcov evidence are generated under ignored `coverage/`. Coverage is behavioral evidence, not a security or financial certification.

## Financial and failure verification

Concurrency tests hold a real wallet row lock, start requests on independent connections and wait until PostgreSQL reports the expected overlapping lock waits before releasing the barrier. Separate Express apps share PostgreSQL for same-key retry and overdraw tests. A refund/transfer overlap verifies the common writer protocol. No PostgreSQL lock or transactional semantics are mocked.

Fault injection verifies rollback of transfer/key creation, rollback after a refund wallet debit but before receivable posting, backoff/retry, permanent failure and retry exhaustion. An additional test lets PostgreSQL actually commit, then simulates a lost acknowledgement at the client boundary: it observes one COMMIT and one transfer and recovers the original response using the same durable key.

Regression tests reject fractional JSON monetary tokens that would otherwise round to safe integers before Zod validation. Equivalent valid request ordering and normalized UUIDs still replay exactly.

## Dependencies

Initial audit findings were in development tooling's glob/minimatch dependency tree. Jest and ESLint were upgraded, and package overrides select patched `glob ^15.0.3` and `minimatch ^11.0.12`. The resulting lockfile has no reported advisories. Clean installation, lint, the complete test suite and coverage collection passed with those overrides. No audit findings are hidden or suppressed. Recheck audits over time; a clean result applies to the recorded dependency graph and audit data at verification time.

## Current local environment and reproduction

An ignored `.env` now uses the running Compose PostgreSQL database at `127.0.0.1:5432`, matching `.env.example`. The original workspace configuration remains untouched. The API is available at http://localhost:3000; the independent worker is running. Both native and container PostgreSQL integration runs passed all 78 tests.

```sh
docker compose up --build -d
# Checks use the dedicated ledgerpay_test database from .env:
npm test
npm run test:coverage
npm run lint
npm run format:check
npm run typecheck
npm run build
npm audit
```

The temporary native verification cluster at `/tmp/ledgerpay-pg` was shut down after successful container verification. It is not needed to use the current stack. If retained, it can be restarted on its separate port with:

```sh
pg_ctl -D /tmp/ledgerpay-pg -l /tmp/ledgerpay-pg.log -o '-p 55432 -h 127.0.0.1' start
```

For a clean reviewer setup, follow the README and `.env.example`; they use Compose's local port 5432. The native cluster is only local verification data, not a required deliverable.

## Container verification and remaining scope

Docker Desktop was initially stopped and was started successfully. Slow base-image downloads eventually completed. Full Compose build/startup passed; the final source was rebuilt after implementation changes. PostgreSQL and API health checks passed, migration and seed jobs exited 0, and both API and worker ran as non-root user 1000. A real HTTP smoke verified pending top-ups, signed success/refund ingestion, independent worker posting, exact transfer response replay and rejection of fractional numeric tokens. Both containers exited 0 when stopped and restarted successfully. Reproduce with:

```sh
docker compose up --build -d
docker compose ps -a
curl --fail http://localhost:3000/ready
docker compose logs migrate seed api worker
```

Native and Compose PostgreSQL integration and compiled HTTP checks passed. Hosted CI has not been executed. Production load/resilience testing, real provider integration, authentication and formal financial/security review remain unverified or outside scope as explicitly documented in the README and architecture.
