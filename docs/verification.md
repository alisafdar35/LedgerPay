# Verification evidence

Latest follow-up: [actual desktop verification and financial recheck](final-recheck.md), **117 passing tests across nine suites**, plus the rendered Postman Visualization. The 109-test figures below describe the earlier independently executed audit and hosted runs.

Final independent verification: **2026-12-10 (Asia/Karachi)**. Host Node **22.23.2**, npm **10.9.8**, TypeScript **5.9.3**; final tests used real Compose PostgreSQL **16.16**. Application containers use Node **22.24.0**. The findings, original-version regression results, all 30 assessment verdicts and limitations are in [independent-audit.md](independent-audit.md). This record supersedes the earlier 78-test verification totals.

| Executed check                                                                                | Actual result                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm ci`                                                                                      | Passed, 482 packages added; lockfile installation, 0 reported vulnerabilities                                                                                                                                                  |
| `npm test`                                                                                    | **109 passed, 0 failed, 0 skipped**, 7 suites; 19.246 seconds                                                                                                                                                                  |
| `npm run test:coverage`                                                                       | **109 passed**, 7 suites; 19.154 seconds                                                                                                                                                                                       |
| `npm run lint`                                                                                | Passed                                                                                                                                                                                                                         |
| `npm run format:check`                                                                        | Passed                                                                                                                                                                                                                         |
| `npm run typecheck`                                                                           | Passed for application and tests                                                                                                                                                                                               |
| `npm run build`                                                                               | Passed; compiled JavaScript/source maps and all three SQL migrations produced                                                                                                                                                  |
| `npm audit`                                                                                   | **0 vulnerabilities**, including development dependencies                                                                                                                                                                      |
| `npm audit --omit=dev`                                                                        | **0 vulnerabilities**                                                                                                                                                                                                          |
| `npm exec --yes --package=@apidevtools/swagger-cli -- swagger-cli validate docs/openapi.yaml` | Passed                                                                                                                                                                                                                         |
| `docker compose config --quiet`                                                               | Passed                                                                                                                                                                                                                         |
| Fresh Compose image/project/volume                                                            | Build/start passed; PostgreSQL/API healthy, migration and seed exit 0, worker running; API/worker UID 1000                                                                                                                     |
| Migration/seed                                                                                | Fresh 001–003 migrations and deterministic funding passed; repeated seed does not duplicate funding; existing development upgrade retained its 10 ledger entries                                                               |
| Actual HTTP/CLI smoke                                                                         | Health/readiness, headers, pending top-up without credit, raw file signer, deferred refund, seven-digit success timestamp, duplicate delivery, exact transfer replay, ledger pagination, spent refund and debt recovery passed |
| Fixture/reconciliation CLI                                                                    | Four gross successes; exactly one each missing internally, missing from provider, amount mismatch and currency mismatch; expected exit **1**                                                                                   |
| Reconciliation exit codes                                                                     | Automated subprocess tests passed for **0** match, **1** differences, **2** bad input/execution; invalid UTF-8 rejected                                                                                                        |
| Financial invariant queries after smoke                                                       | Zero negative wallets/receivables, refund-total mismatches, incomplete keys or accounting-equation violations                                                                                                                  |
| Scratch durability settings                                                                   | fsync, synchronous_commit and full_page_writes all **on**                                                                                                                                                                      |
| Container shutdown/restart                                                                    | API and worker SIGTERM exit **0**; restart healthy, all **15** scratch ledger entries retained                                                                                                                                 |
| Original-version regression check                                                             | Baseline `9374177`: final adversarial suite **18 failed, 7 passed**; detached worktree then removed                                                                                                                            |
| Hosted GitHub Actions                                                                         | **Passed** on GitHub; [passing hosted run](https://github.com/alisafdar35/LedgerPay/actions/runs/48397483412), 109 tests and all checks successful                                                                             |

## Measured coverage

| Metric     | Covered / total | Coverage   |
| ---------- | --------------- | ---------- |
| Lines      | 481 / 488       | **98.56%** |
| Statements | 508 / 519       | **97.88%** |
| Functions  | 83 / 85         | **97.64%** |
| Branches   | 224 / 235       | **95.31%** |

Coverage includes application, configuration, transaction, migrations, seed, feature, provider and callable worker modules. It excludes command entrypoints, `server.ts` and `workers/main.ts`; CLI/subprocess/container checks exercise those separately. Regenerate ignored HTML/lcov/JSON evidence with `npm run test:coverage`. Coverage is behavioral evidence, not a financial/security certification.

## Concurrency and failure evidence

Real PostgreSQL lock barriers follow `pg_blocking_pids` from an owned blocker PID within the test database. Success requires the observed blocking graph rather than an elapsed sleep or an unrelated session count. Failed barriers release their lock and drain outstanding requests before schema cleanup. One early rollback-waiter case reached its synchronization deadline for an undetermined reason; after harness hardening, 15 consecutive targeted repetitions and both final full runs passed.

Separate Node API processes verify overdraw prevention, simultaneous exact same-key replay, rollback takeover after SIGKILL and recovery of committed response bytes after the original process dies before sending. A separate worker is killed while its credit/refund transaction is uncommitted; another worker cannot expose or duplicate that partial state and completes it once after rollback. Existing SQL fault/rollback, unknown-COMMIT acknowledgement, concurrent refund/transfer, retry/exhaustion and deferred-refund tests remain intact. No database-level financial guarantee is accepted on mocked PostgreSQL behavior.

Additional regressions cover full timestamp identity, UTC midnight precision, malformed UTF-8/Unicode, immutable financial identities, busy-payment duplicate scheduling, durable acknowledgement with wallet locks held, simultaneous debt recovery, currency isolation, SQL-like identifiers and safe infrastructure errors.

## Docker and environment isolation

A fresh audit project, `ledgerpay-audit-20261210`, used a separate volume and alternate local host ports **55433/13101**, with the repository Compose configuration otherwise unchanged. Its disposable volume was removed after successful verification. The user's development project on **5432/3000** was upgraded separately after testing; PostgreSQL/API are healthy and the worker is running. Its ledger count remained **10** before/after migration 003. No development volume was reset, and `.env` and the original workspace were preserved.

Tests destroy/recreate only their explicitly isolated `_test` database schema; they refuse the development database name. Fresh Compose initialization creates `ledgerpay_test`. The earlier native temporary verification cluster is stopped and is not required.

```sh
cp .env.example .env  # only for a fresh checkout; preserve an existing local configuration
docker compose up --build -d
curl --fail http://localhost:3000/ready
npm ci
npm test
npm run test:coverage
npm run lint
npm run format:check
npm run typecheck
npm run build
npm audit
npm audit --omit=dev
```

Follow the README for signing and reconciliation demonstrations. The fixture command intentionally adds four mock payments to the development ledger. Report discrepancies exit 1 by design.

## Dependencies and scope

The existing patched glob/minimatch overrides remain; this audit changed only the package engine floor to Node 22.13+, without changing the dependency graph. Full and production-only audit results were clean at verification time; future advisories may change that result. No advisories were suppressed.

The repository has now been published privately and hosted CI passed as recorded below. No external application deployment or production load/resilience result is claimed. Authentication, real provider integration, production roles, monitoring/operations and formal financial/security review remain documented production work. See the audit report for precise writer-protocol, privileged-database, terminal-event and historical-data limits.

## Postman simulation addendum

On **2026-12-10**, the optional [Postman simulation](../postman/README.md) was added without application-source or dependency changes. Its 35 ordered requests passed three Newman 6.2.3 runs against the actual API/worker and real PostgreSQL: funded, repeated funded, and initially empty wallets. The final runs executed **94 + 92 + 94 = 280 passing assertions**, restoring starting balances each time. All financial effects were verified in disposable `_test` databases, then those databases were removed; the development ledger remained at 10 entries. Missing-secret and stopped-worker negative checks stopped safely before financial posting/transfers respectively. Current Postman Web Crypto signing was checked independently against Node HMAC; the desktop GUI/Visualize rendering was not exercised.

The application suite was rerun: **109 passed, 0 failed**, seven suites (21.57 seconds). Lint, format check, type checking, build and dependency audit passed; audit reported zero vulnerabilities. These Postman assertion counts are separate from Jest test counts and vary with polling. See the simulation README for exact run evidence, import instructions and the successful-run balance restoration contract.

## Hosted GitHub Actions completion

On **2026-12-10 (Asia/Karachi)**, the user authorized creation of private repository [alisafdar35/LedgerPay](https://github.com/alisafdar35/LedgerPay). Commit `3eec83281f94f595a65361effff08993ee0955df` was pushed to `main`, and the [passing hosted run](https://github.com/alisafdar35/LedgerPay/actions/runs/48397483412) completed successfully. The authenticated GitHub CLI confirmed the repository is private and `main` is the default branch.

The hosted Ubuntu 26.04.1 job used Node 22.23.5/npm 10.9.9 with PostgreSQL 16.16. Every named check passed, including fresh installation, migrations, lint/format/types, tests, build, full/production audits and artifact upload. Downloaded the actual artifact and verified **109 passed, 0 failed, 0 skipped**, seven suites, and **98.56% line / 97.88% statement / 97.64% function / 95.31% branch** coverage. Both audits reported **0 vulnerabilities**. See [GitHub Actions evidence](github-actions.md) for the artifact and runtime details. The previous unexecuted-hosted-CI limitation is resolved; production deployment remains separate.

The latest desktop/client follow-up also [passed hosted CI](https://github.com/alisafdar35/LedgerPay/actions/runs/48427135953) for `95f22c67ae77af537e8ce08ab7c6b99fa6cd175c`. Downloaded Jest results confirm **117 passed, 0 failed, 0 skipped**, nine suites; coverage matches the [follow-up report](final-recheck.md). Every check and coverage upload succeeded.
