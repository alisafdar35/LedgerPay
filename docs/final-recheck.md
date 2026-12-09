# Desktop demo and financial recheck

Performed **2026-12-10, Asia/Karachi**, following the user's request to independently verify the desktop demo and financial behavior. Starting commit: `aa7d5eeff16e3a083c1d97ffd9041bf12d07bc91`. This records executed checks and a new fix, not a guarantee that every possible defect has been eliminated.

## Actual Postman desktop verification

Opened installed **Postman 12.40.2** and imported a separately named verification copy of the current collection and an isolated environment. The user's original collection was not overwritten. Used the actual application API and independent worker with a disposable PostgreSQL database; development wallets were not used for financial writes.

In the desktop Collection Runner, selected all **35 requests**, **one iteration**, the isolated environment, **Keep variable values**, **Persist responses for a session** and **Stop run if an error occurs**. The actual result was:

- **94 passed assertions, 0 failed, 0 skipped, 0 errors**.
- The concurrent distinct-key transfer and simultaneous same-key replay checks passed.
- Signed success/refund acceptance, out-of-order refund, event/business deduplication, spent refund, receivable recovery and balance restoration passed.

Opened request 35 from the results, sent that read-only ledger GET, and selected the response **Visualization** view. Inspected the actual Postman webview and its rendered checkpoint values, rather than rendering the template in an unrelated browser. The screenshot below captures that webview at an enlarged responsive viewport; it contains only mock verification facts.

![Actual Postman desktop Visualization](evidence/postman-desktop-visualization.png)

Independent SQL checks after the run confirmed:

| Check                                 | Actual result                                       |
| ------------------------------------- | --------------------------------------------------- |
| New ledger movements                  | **9**; total **12** including three seed entries    |
| Transfers                             | **3**                                               |
| Fully refunded top-ups                | **1**                                               |
| Unprocessed/invalid/dead inbox events | **0**                                               |
| Alice / Bob / Charlie available       | **100000 / 100000 / 100000**, their original values |
| Receivables                           | **0** for every wallet                              |

The verification database is disposable and removed after the check. Its imported environment is not a persistent application server; use the normal LedgerPay Local environment for your own demonstrations.

## A08 — Medium: lost retained demo recovery context

**Root cause:** request 01 unconditionally removed all `sim_*` variables. Starting a fresh run after a financial interruption could therefore erase the original provider reference, request keys and checkpoints needed to investigate the first run. An expired wallet poll also retained its deadline because the failure assertion threw before cleanup, obstructing deliberate retry of that step.

**Affected files:** `postman/LedgerPay-Simulation.postman_collection.json`; recovery instructions in `postman/README.md`.

**Impact:** a demo operator could lose retained client recovery context and accidentally start another independent simulation against an intermediate balance. The backend continued to enforce its transactional/idempotency guarantees for the original keys; this defect was in the demonstration client's recovery behavior.

**Fix:** initialization rejects a recorded unfinished financial run before clearing its context. Financial intent is recorded before the first top-up request, including a potentially lost acknowledgement. Successful completed runs and setup-only runs can still initialize normally. Poll deadlines are cleared before reporting failure, so the same step can be retried deliberately without replacing its financial identities. Updated the desktop instructions to require retained variables and a fresh read-only Send before opening Visualization.

**Regression evidence:** seven new collection control-flow tests pass. Against preceding commit `aa7d5ee`, **4 failed and 3 passed**, reproducing the missing protections; the isolated baseline worktree was removed. These tests emulate only Postman script state and do not claim database financial guarantees. An actual Newman run additionally verified a blocked restart with **0 HTTP requests**, one expected failed guard assertion and one passing retained-reference assertion. A completed retained context successfully started a fresh full scenario with its original balances restored.

**Important limit:** the guard protects recorded context. Postman's retained Runner variables are written at the end of a run; this is not a durable client journal that survives every crash. If client state is lost, inspect the server's durable keys/events and recover using original identities. The collection cannot safely invent replacement keys or automatically reconstruct every interruption.

## Mixed financial workload on real PostgreSQL

Added `tests/integration/mixed-workload.test.ts`: **12 top-ups**, **24 incremental business refunds**, **72 concurrent event deliveries** plus one preaccepted success, including repeated event IDs and semantic duplicates, and **50 transfer calls across 40 distinct keys**. Four workers use independent PostgreSQL pools/connections.

An observer connection holds both NGN wallet locks. Before release, the test follows PostgreSQL's blocking graph from its own blocker PID and requires **both an API request and a worker** to be waiting in that graph. It filters by current database and application names, so unrelated sessions cannot satisfy the barrier. This establishes actual overlap rather than inferring it from Promise concurrency. All started requests are drained and worker pools closed before the next schema reset.

Assertions verify one credit per payment, full refund totals, one transfer movement per accepted transfer, exact duplicate responses, 24 business refunds, 52 complete idempotency records, terminal inbox state, nonnegative individual wallets/receivables, and independent NGN/USD settlement/receivable/liability equations. Fully refunded provider movements leave settlement at the original **20000 NGN / 10000 USD** fixture amounts. The targeted run and both final full runs passed. This is evidence for the observed workload, not a throughput benchmark or exhaustive scheduling proof.

## Final executed checks

| Check                                                                     | Actual result                                                                                                            |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| New collection regressions                                                | **7 passed**; baseline **4 failed / 3 passed**                                                                           |
| New mixed PostgreSQL workload                                             | **Passed** with observed API/worker lock overlap                                                                         |
| `npm test`                                                                | **117 passed, 0 failed, 0 skipped; 9 suites**, 21.677 seconds                                                            |
| `npm run test:coverage -- --json --outputFile=coverage/jest-results.json` | **117 passed; 9 suites**, 22.26 seconds                                                                                  |
| Coverage                                                                  | Lines **98.56%** (481/488); statements **98.07%** (509/519); functions **97.64%** (83/85); branches **95.74%** (225/235) |
| Lint / format / typecheck / production build                              | **Passed**                                                                                                               |
| Full and production-only dependency audits                                | **0 vulnerabilities** in the application dependency graph                                                                |
| Standard Newman scenarios after fix                                       | Funded/repeated-funded/empty: **94 / 92 / 94 assertions**, all passed                                                    |
| Completed retained context Newman scenario                                | **94 assertions passed**, starting/ending at zero available and zero debt                                                |
| Missing-secret and stopped-worker checks                                  | Expected failures, no unintended financial posting; stopped worker halted before transfers                               |
| Modern signing branch                                                     | All **10** webhook scripts matched Node HMAC with Unicode inputs                                                         |
| Development ledger during Newman runs                                     | **10 entries before and after**                                                                                          |

The collection still passes its official Postman v2.1 schema. No backend financial source or dependency change was required in this follow-up. The extra eight Jest tests are seven collection control-flow checks and one real PostgreSQL mixed workload; historical 109-test audit/CI figures remain evidence of the earlier version.

Hosted follow-up verification **passed** for commit `95f22c67ae77af537e8ce08ab7c6b99fa6cd175c`: [actual GitHub run](https://github.com/alisafdar35/LedgerPay/actions/runs/48427135953). Downloaded artifact `coverage-48427135953-1` confirms **117 passed, 0 failed, 0 skipped**, nine suites, and **98.56% line / 98.07% statement / 97.64% function / 95.74% branch** coverage. Every named check and artifact upload passed. The earlier 109-test hosted runs remain historical evidence in [github-actions.md](github-actions.md).

## Remaining boundaries

No new backend financial defect was established in this review. Authentication/authorization and real-provider integration remain intentionally outside the assessment. Arbitrary privileged SQL can bypass the writer protocol/triggers; terminal webhook events need operational review; production roles, delivery-time replay policy, monitoring/recovery, load testing and approved collection policies remain documented work. Passing tests and a verified demo support defined guarantees, not a 100% loophole-free or production-security certification.
