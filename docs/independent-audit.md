# Principal backend engineering audit

Audit completed **2026-12-10, Asia/Karachi**, against the original assessment supplied with this repository. Baseline: commit `9374177526a97a835e34778465210238b70d2d14`.

**Verdict: passes the implemented assessment requirements after the fixes below, subject to the explicit limitations.** No Critical or High defect was established. The initial review fixed or materially hardened four Medium and three Low findings. A later [desktop/client recovery follow-up](final-recheck.md) fixed an additional Medium finding (A08); across both reviews this is five Medium and three Low findings. This does not establish the absence of other defects or production readiness.

## Desktop follow-up

The [follow-up report](final-recheck.md) records an actual Postman 12.40.2 desktop run and rendered Visualization, the A08 client recovery fix, seven collection regressions, a mixed workload with four PostgreSQL worker connections, and **117 passing tests**. Historical 109-test totals below remain records of their executed versions.

## Hosted CI follow-up

After the original local review, the user authorized private publication to [alisafdar35/LedgerPay](https://github.com/alisafdar35/LedgerPay). On **2026-12-10 (Asia/Karachi)**, the [passing hosted run](https://github.com/alisafdar35/LedgerPay/actions/runs/48397483412) for `3eec83281f94f595a65361effff08993ee0955df` passed all steps. Downloaded artifacts confirm **109 passed, 0 failed, 0 skipped**, seven suites, and the same measured coverage below. Both dependency audits reported zero vulnerabilities. [Execution evidence](github-actions.md) records the actual Ubuntu/Node/PostgreSQL versions and artifact. The earlier hosted-CI limitation is resolved; no production application deployment or human certification is implied.

## Scope and method

Reviewed application modules, every financial posting path, SQL migrations and seed, HTTP middleware, provider, worker, scripts, tests, dependency/configuration files, Docker/CI and documentation. Checked the original assessment's 30 sections against source and actual behavior; the detailed mapping remains in [assessment-checklist.md](assessment-checklist.md).

The original suite independently passed **78 tests**. Added **31 tests**, including real PostgreSQL constraints, lock waits and faults, separate Node API/worker processes, SIGKILL, Unicode/UTF-8 inputs and UTC precision boundaries. Database financial guarantees were exercised against PostgreSQL 16, not database mocks. Some failure tests deliberately inject SQL errors or a lost client acknowledgement around real transactions; these complement the actual process termination tests.

To check causality, the final 25-test adversarial suite was copied into a detached worktree at the baseline commit and run against a disposable `_test` database: **18 failed, 7 passed**. These are failing assertions, not 18 distinct vulnerabilities. The worktree was removed afterward. Final current-code runs passed **109/109 tests**, with zero skipped tests, across seven suites, both normally and with coverage.

## Findings and disposition

| ID  | Severity | Finding                                                                                              | Disposition                                      |
| --- | -------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| A01 | Medium   | Provider timestamp precision could change UTC reconciliation membership and hide changed event facts | Fixed                                            |
| A02 | Medium   | Invalid text encoding and database-incompatible identifiers crossed the input boundary               | Fixed; persisted events also revalidated         |
| A03 | Medium   | Mutable wallet/account attribution weakened otherwise immutable ledger history                       | Fixed with migration 003                         |
| A04 | Medium   | Duplicate events for one busy payment could hide unrelated work in the candidate window              | Fixed by selecting distinct payment candidates   |
| A05 | Low      | Fixture utility could announce readiness before another worker committed its payments                | Fixed                                            |
| A06 | Low      | Declared Node minimum was below the tooling's supported version                                      | Fixed                                            |
| A07 | Low      | Concurrency test synchronization and crash evidence were insufficiently specific                     | Hardened and extended                            |
| A08 | Medium   | Restarting the demo discarded retained financial recovery context; expired polls resisted retry      | Fixed in desktop follow-up; see final-recheck.md |

### A01 — timestamp identity and UTC boundary integrity

Root cause: JavaScript `Date` truncates fractional seconds to milliseconds, while PostgreSQL timestamps round to microseconds. The original input `2026-01-15T23:59:59.9999999Z` could be persisted as January 16. Distinct timestamp facts such as `.000001` and `.000002` also produced identical old event hashes. This could place a gross payment in the wrong daily report and incorrectly acknowledge a changed same-ID event as equivalent.

Affected: `src/common/validation.ts`, `src/modules/webhooks.ts`, `src/modules/reconciliation.ts`, `src/workers/webhook-worker.ts`.

Fix: canonicalization retains all significant provider fractional digits and normalizes UTC offsets. Success persistence explicitly floors to six digits; the retained inbox preserves the original fact. Internal reports retain database microseconds. Timestamps require UTC years 0001–9999. Duplicate comparison recomputes identity from the retained payload, including for records carrying old millisecond hashes; it does not trust the old cached hash. Valid Unicode identifiers and valid high-precision timestamps remain supported.

Evidence: adversarial tests cover midnight, full provider precision, microsecond database output, equivalent offsets, year zero, changed same-ID timestamps, and genuine retries versus changed facts with legacy hashes. Existing posted data is not automatically rewritten; affected historical deployments would require investigation. The local development database had no inbox timestamps above millisecond precision when inspected.

### A02 — malformed encoding and stored payload validation

Root cause: string length validation allowed NUL and unpaired surrogate identifiers that PostgreSQL JSONB cannot represent, yielding a database error instead of input rejection. Decoding raw invalid UTF-8 with replacement characters silently changed signed facts. The worker also trusted the stored payload's type and coherence with inbox identity columns.

Affected: `src/app.ts`, `src/common/validation.ts`, `src/modules/reconciliation.ts`, `src/scripts/sign.ts`, `src/scripts/reconcile.ts`, `src/workers/webhook-worker.ts`.

Impact: avoidable 5xx responses/retries, ambiguous event identities and invalid legacy events repeatedly failing or obstructing valid processing. A valid HMAC is still required; this was not a signature bypass.

Fix: verify HMAC on raw bytes, reject non-UTF-8 before parsing, and require well-formed Unicode identifiers without NUL. Signer/report CLI reject malformed UTF-8. The worker revalidates retained payloads and their event/reference identity before posting. Invalid legacy records become terminal INVALID without poisoning valid deferred-refund processing.

Evidence: signed HTTP invalid-byte test, NUL/surrogate cases, valid Unicode refund IDs, malformed report CLI exit 2, legacy invalid timestamp/identity tests and valid success processing alongside an invalid deferred refund.

### A03 — mutable financial attribution

Root cause: protecting ledger rows alone did not prevent rewriting a wallet's account mapping or an account's owner/type. Provisioning could associate accounts with the wrong customer/accounting role while satisfying the original currency foreign keys.

Affected: `src/database/migrations/003_account_identity.sql`; previously unprotected `wallets` and `accounts` tables in migration 001.

Impact: a writer with SQL access could change balance attribution without altering the journal. No HTTP route exposes these mutations; severity reflects the required database write privilege rather than an unauthenticated remote exploit.

Fix: migration 003 checks existing mappings; validates account role, owner and currency on wallet insertion; and rejects identity-changing UPDATE, DELETE and TRUNCATE of accounts/wallets. Existing migrations were preserved. Consistent existing development data upgraded successfully.

Evidence: real SQL tests reject account swaps, ownership/type rewrites, wrong-owner/role wallet provisioning, deletion and truncation. Owners/superusers can still disable triggers; this is not protection from a hostile database administrator.

### A04 — payment queue candidate starvation

Root cause: the first 20 due event rows could all belong to a single provider payment whose advisory lock another worker held. No unrelated 21st event was considered.

Affected: `src/workers/webhook-worker.ts` candidate query.

Impact: a busy payment with duplicates could unnecessarily delay unrelated top-ups/refunds even with another worker available.

Fix: choose one due event per provider reference before taking the bounded 20-payment window. Preserve provider advisory lock → inbox → top-up → sorted wallet lock order.

Evidence: a real advisory lock holds a payment with 20 queued duplicate events while a second payment successfully processes. This is not a general fairness or throughput guarantee: a window of 20 distinct busy payments can still delay later candidates.

### A05 — premature fixture completion

Root cause: `drain()` returning no work can mean candidates are locked, rather than completed. The utility printed readiness without checking success facts.

Affected: `src/scripts/seed-reconciliation.ts`.

Impact: following the README during competing worker activity could produce a false reconciliation demonstration.

Fix/evidence: confirm all four committed fixture successes; wait with a five-second readiness deadline and fail clearly if unfinished. A test holds a real provider lock, observes a nonzero exit without the readiness message, releases it and verifies a safe successful rerun. Fixture/report CLI smoke then produced the expected four discrepancy categories.

### A06 — inaccurate runtime floor

Root cause: `>=22 <23` permitted Node versions unsupported by the installed ESLint 10 toolchain.

Affected: `package.json`, root `package-lock.json` engine metadata, README.

Fix/evidence: require `>=22.13 <23`; clean `npm ci`, lint, type checking, build and tests passed on Node 22.23.2. Containers use 22.24.0. This audit changed engine metadata, not the dependency graph.

### A07 — concurrency evidence and test cleanup

Root cause: a global count of waiting sessions could include unrelated lock waits. Promise concurrency alone also did not prove overlapping independent processes or recovery after process death. A barrier failure could leave requests running into the next schema reset.

Affected: `tests/helpers/database.ts`, new `tests/helpers/audit-process.ts`, `tests/integration/process-concurrency.test.ts` and `tests/integration/adversarial.test.ts`.

Fix: follow `pg_blocking_pids` transitively from the test's actual blocker PID, restrict observations to the current database and application name, capture timeout diagnostics, release the barrier and drain every started request before propagating a failure. Add actual separate API processes, a competing worker and SIGKILL before commit, after commit/before HTTP send, and between a worker's uncommitted credit and refund. Test-only hooks remain outside application/Docker source.

Evidence: overdraw permits exactly one 8000 transfer from 10000; simultaneous same-key calls return identical serialized responses with one effect; a killed uncommitted claim rolls back and the waiter takes over; a committed response survives process death; a killed worker exposes no partial balance and retries once after rollback. One early rollback-waiter test hit the ten-second synchronization deadline; its cause was not conclusively identified. After harness hardening, 15 consecutive targeted repetitions passed, followed by the full normal and coverage suites. This is evidence of improved reliability, not proof that timeouts are impossible on every host.

## Financial and reliability conclusions

The original transfer/transaction/ledger components did not need a stylistic rewrite. Source inspection and tests establish the following within the supported writer protocol:

- One checked-out client executes BEGIN, idempotency claim, business state, financial postings, serialized response and COMMIT. Infrastructure failure rolls back the claim and effects. Unknown COMMIT outcomes are not blindly retried.
- READ COMMITTED wallet row locks are acquired before a **separate statement** computes balances. A balance computed in the lock statement could use an old statement snapshot; the implementation avoids that trap. All supported financial writers, including seed and receivable recovery, acquire wallet locks in sorted order. Independent connections/processes cannot overdraw through these paths.
- Scoped unique-index idempotency claims serialize simultaneous same-key requests. A waiter reads in a subsequent statement after the conflicting insertion resolves. Conflicting payloads return 409; deterministic business rejections replay; status, serialized body and content type are stored atomically. Fresh request correlation headers are intentionally outside the business response replay contract.
- Each ledger row has equal debit/credit value, positive BIGINT amount, distinct accounts and same-currency foreign keys. Wallet liabilities use credits minus debits; settlement/receivable assets use debits minus credits. Updates/deletes/truncation are rejected. BigInt arithmetic and decimal-string outputs preserve balances beyond Number.MAX_SAFE_INTEGER; public monetary inputs are bounded safe integers and fractional/exponent source tokens are rejected.
- Raw-body HMAC verification precedes JSON processing; acceptance awaits committed inbox insertion. A held wallet lock does not block acknowledgement. Event-ID conflicts and semantic success/refund uniqueness are independent protections. Concurrent workers use PostgreSQL locks, not an in-memory mutex.
- Known deferred refunds are applied with success before prior debt recovery. Later ingestion is processed on a later poll. A spent refund debits available wallet funds and records the entire shortfall as receivable; later incoming transfers/top-ups recover debt without a second settlement reduction. Concurrent incoming transfers cannot collect the same debt twice. Invalid/excess/conflicting events are retained for review rather than silently posted.
- Reconciliation uses gross successful payment facts, unique provider references and half-open UTC days. Full refunds do not erase successes. Missing internal/provider, amount and currency discrepancies, duplicate/malformed reports and exit codes are tested. It reports differences and never changes money.

## Actual final verification

Host: Node 22.23.2, npm 10.9.8, TypeScript 5.9.3. Final integration runs used real Compose PostgreSQL 16.16. Container runtime: Node 22.24.0. The table below records the local audit checks; the hosted follow-up above independently passed afterward.

| Check                      | Actual result                                                                                                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clean lockfile install     | `npm ci` passed; 482 packages added, 0 reported vulnerabilities                                                                                                                                                  |
| Full tests                 | `npm test`: **109 passed, 0 failed, 0 skipped; 7 suites**                                                                                                                                                        |
| Full coverage run          | `npm run test:coverage`: **109 passed; 7 suites**                                                                                                                                                                |
| Coverage                   | Lines **98.56%** (481/488); statements **97.88%** (508/519); functions **97.64%** (83/85); branches **95.31%** (224/235)                                                                                         |
| Static/package checks      | Lint, format check, application/test type checking and production build passed                                                                                                                                   |
| Dependency audits          | Full and production-only audits: **0 vulnerabilities**                                                                                                                                                           |
| OpenAPI                    | swagger-cli validation passed                                                                                                                                                                                    |
| Migrations/seeds           | Fresh Compose migration 001–003 and seed exited 0; upgrade preserved existing development ledger count 10                                                                                                        |
| Docker                     | Fresh separate project/volume built and started; PostgreSQL/API healthy; worker running; API/worker UID 1000                                                                                                     |
| HTTP/CLI smoke             | Exact file signing, pending top-up, deferred refund, seven-digit success time, duplicate delivery, exact transfer replay, spent refund and incoming debt recovery, ledger pagination and security headers passed |
| Reconciliation fixture/CLI | One each missing internally, missing from provider, amount mismatch and currency mismatch; expected exit **1**                                                                                                   |
| Post-smoke invariants      | Zero negative wallets, negative receivables, refund-total discrepancies, incomplete keys or accounting-equation violations                                                                                       |
| Durability/shutdown        | Scratch PostgreSQL fsync, synchronous_commit and full_page_writes all on; API/worker SIGTERM exit 0; restart retained all 15 scratch ledger entries                                                              |
| Repository hygiene         | `.env`/private-key files are not tracked; workspace preserved; subsequently published privately at the user's request; no external application deployment                                                        |

Coverage excludes command entrypoints, server startup and worker main; CLI/subprocess/container checks exercise those separately. Counts describe this recorded run, not a coverage-based certification. The fresh audit project used host ports 55433/13101 and its own volume, separate from the user's 5432/3000 development project. Its disposable volume was removed after verification; the updated development stack remains running. Ignored runtime logs and coverage are regenerable, not required application artifacts.

## Original assessment section verdicts

PASS means the relevant implementation and local evidence meet the section within its stated scope. REVIEWED identifies documentary/design requirements; LIMITED identifies evidence that cannot be established locally. Detailed endpoint/invariant/test mappings are in [assessment-checklist.md](assessment-checklist.md).

| Section                         | Verdict              | Evidence / limit                                                                                                                                                                                     |
| ------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Mandatory workflow           | LIMITED              | Current install/review/fix/validation cycle executed; a plan exists and workspace is preserved. Original plan-before-code chronology cannot be independently proven from the single baseline commit. |
| 2. Assessment requirements      | PASS                 | Wallet transfers, async mock top-ups/refunds, reconciliation and required deliverables exercised.                                                                                                    |
| 3. Technology stack             | PASS                 | Node 22.13+, strict TypeScript, Express, pg/PostgreSQL, Zod, Jest/Supertest, Pino, Helmet; clean install/build.                                                                                      |
| 4. Architecture                 | PASS                 | Thin app, separate startup, feature services/provider and shared transaction/posting helpers; reviewed without adding infrastructure.                                                                |
| 5. Financial invariants         | PASS                 | Real constraints, balanced postings, sorted locks, no supported-path overdraft, currencies and debt recovery verified.                                                                               |
| 6. Database design              | PASS                 | Three migrations, BIGINT/unique/FK/check/indexes, journal and financial identity immutability tested. Privileged bypass remains possible.                                                            |
| 7. Transfers                    | PASS                 | Validation, rollback, reverse transfers, independent-process overdraw and exact-balance cases.                                                                                                       |
| 8. Idempotency                  | PASS                 | Simultaneous retry/conflict, exact replay, deterministic errors, rollback takeover and commit-response loss.                                                                                         |
| 9. Wallet endpoints/seed        | PASS                 | Health/readiness, wallets/ledger/pagination, deterministic repeatable ledger-funded users.                                                                                                           |
| 10. Provider abstraction        | PASS                 | Mock provider, unique refs, signed success/refund fixtures and signer. No real integration claimed.                                                                                                  |
| 11. Top-up initiation           | PASS                 | Pending without credit; optional scoped idempotency and success validation.                                                                                                                          |
| 12. Signature verification      | PASS                 | Exact bytes, timingSafeEqual, malformed signatures, whitespace/tamper, content/compression/size and encoding tests.                                                                                  |
| 13. Durable inbox               | PASS                 | Commit-before-200, persistence failure, equivalent/conflicting duplicates and held-wallet acknowledgement.                                                                                           |
| 14. Worker                      | PASS                 | Concurrent payment locking, distinct candidates, atomic posting/status, backoff/exhaustion and process death rollback. Terminal events need operators.                                               |
| 15. State/out-of-order events   | PASS                 | Partial/full/deferred refunds, duplicate business facts, excess bounds and success applying known refunds.                                                                                           |
| 16. Insufficient refund funds   | PASS                 | Available funds plus complete receivable shortfall; future credit and concurrent debt recovery.                                                                                                      |
| 17. Reconciliation              | PASS                 | All discrepancy categories, duplicate/malformed input, UTC high-precision boundary and gross refunded successes, actual CLI exits.                                                                   |
| 18. Error handling              | PASS                 | Stable envelopes/codes, generic infrastructure errors, no exception/SQL/credential exposure in tested responses.                                                                                     |
| 19. Security                    | PASS within scope    | Validation, parameterized queries, raw HMAC, headers, size/time bounds, ignored local secrets and nonroot containers. Authentication is explicitly excluded by assessment.                           |
| 20. Automated testing           | PASS                 | 109 tests; financial guarantees on real PostgreSQL, independent processes, lock graph and fault tests.                                                                                               |
| 21. Docker/developer experience | PASS                 | Fresh separate volume and actual build/start/migrate/seed/HTTP/worker/shutdown/restart, plus existing-data upgrade.                                                                                  |
| 22. API docs                    | PASS                 | OpenAPI validation and endpoint/source review; contracts updated for verified input behavior.                                                                                                        |
| 23. Logging/observability       | PASS within scope    | Safe structured correlation/outcome logs and health endpoints; metrics/alerts documented as future work.                                                                                             |
| 24. README                      | PASS                 | Setup, scripts, signing, transfers, refunds/recovery and fixture/reconcile commands independently exercised.                                                                                         |
| 25. Production improvements     | REVIEWED             | Required future controls documented; not claimed implemented.                                                                                                                                        |
| 26. GitHub Actions              | PASS                 | Hosted workflow passed all steps and downloaded artifact verifies 109 tests; [run](https://github.com/alisafdar35/LedgerPay/actions/runs/48397483412).                                               |
| 27. Code quality                | PASS                 | Strict source/test compilation, lint and focused source review; existing sound components preserved.                                                                                                 |
| 28. Acceptance checklist        | PASS                 | Detailed requirement/location/evidence/limit mapping updated with this audit.                                                                                                                        |
| 29. Independent review          | PASS as agent review | Baseline regressions, fixes and reruns recorded here; no independent human certification.                                                                                                            |
| 30. Deliverables/summary        | PASS                 | Source, migrations, seeds, API, worker, mock, CLI, tests, Docker, OpenAPI, README, architecture, CI and reports supplied locally and in the private GitHub repository.                               |

## Remaining limits and submission readiness

The technical submission checklist items have local evidence as mapped above. Hosted CI has now passed after the authorized private push; see the [run](https://github.com/alisafdar35/LedgerPay/actions/runs/48397483412). The earlier planning sequence is historical evidence rather than a runtime guarantee.

Authentication/authorization and real provider integration are intentionally outside this assessment. Production still requires least-privilege runtime/migration roles, TLS and secret rotation, signed delivery-time replay policy, operational requeue/dead-letter tools, monitoring/alerts, HA/backups/PITR, approved debt collection/restriction policy, fraud limits, refund reconciliation, load/resilience testing and independent financial/security review. No regulatory, PCI, bank settlement or production durability certification is implied.

Nonnegative balances rely on every writer using the shared wallet-lock protocol. Arbitrary privileged SQL inserts can bypass that protocol, and owners can disable triggers. DEAD/INVALID events and missing-success deferrals require investigation; retention is durable but unconditional eventual automatic posting is not promised. Historical precision defects need operator assessment rather than automatic rewriting. Offset pagination can shift while new entries arrive. SIGKILL scenarios cover selected application failure boundaries, not power-loss, storage, database failover or exhaustive fault campaigns.

Run the application with `docker compose up --build -d`; use the README's dedicated `_test` database for `npm test` and `npm run test:coverage`. Never run the destructive integration reset against shared data. See [verification.md](verification.md) for the compact executed-check record.
