# LedgerPay Postman simulation

Import [the collection](LedgerPay-Simulation.postman_collection.json) and [the local environment](LedgerPay-Local.postman_environment.json) into Postman. The collection contains **35 ordered requests** with automated assertions, raw-body webhook signing, bounded worker polling and a final **Visualize** dashboard.

## Run in Postman

1. Start the API, PostgreSQL and worker with `docker compose up --build -d` from the repository root.
2. In Postman, use **Import → Files** to import both JSON files in this directory.
3. Select **LedgerPay Local**. Set `webhookSecret` locally to the `WEBHOOK_SECRET` used by your API/worker in `.env`. The exported environment deliberately contains an empty secret. Default `baseUrl` is `http://localhost:3000`; change it if necessary. Use the desktop app or a local agent that can reach localhost.
4. Select the **whole collection → Run**, with **one iteration**, all requests selected and the supplied order. Keep the collection's scripts enabled. Enable **Keep variable values**, **Persist responses for a session** and **Stop run if an error occurs** in Runner settings. Automatic polling needs the Collection Runner; repeatedly clicking Send does not run the workflow.
5. Inspect the test results. Open request **35** from the run results, click **Send** to issue that read-only GET with the retained variables, then select **Visualization** in the response body (called **Visualize** in older versions). The request editor does not automatically inherit the Runner response. This displays the checkpoint dashboard. Newman executes its assertions but does not display the dashboard.

The scenario uses seeded Alice/Bob NGN wallets and Charlie's USD wallet. Starting receivables must be zero, and Alice's starting balance must allow the simulation transfer amount to fit a JavaScript safe integer. No database reset or new user endpoint is needed. The collection captures starting balances, so it supports both funded and empty wallets; it does not assume a pristine seed amount.

Run with exclusive use of these demo wallets and without another collection run or unrelated webhook activity. This is a financial simulation against a real service: it writes top-ups, transfers, events and immutable ledger history. A successful full run restores Alice and Bob's original balances and zero receivables; Charlie is unchanged. An interrupted or failed run can leave committed effects. Failures stop the workflow for inspection; do not restart blindly if a run was interrupted. The initializer now refuses to clear a recorded unfinished financial run, preserving its `sim_*` values for investigation. Intent is recorded before the first financial request, including the case of a lost HTTP acknowledgement. Use the retained variables, wallet/ledger endpoints and existing event/key identities to investigate. Finish or recover that original run before starting another. Do not delete the marker merely to bypass the guard.

Postman persists Runner variable changes at the end of a run when **Keep variable values** is enabled; this is not a crash-proof client journal. Lost or corrupted client state may require inspecting the server's durable records before reusing the original keys. The collection cannot automatically reconstruct every interrupted run. A timed-out wallet poll now clears its deadline, allowing deliberate retry of the same step after the cause is resolved without replacing financial keys.

## What happens

All amounts below are **NGN minor units (kobo)**. Let Alice's starting balance be `A` and Bob's be `B`.

| Stage                                   | Alice available | Alice receivable | Behavior checked                                                                                                 |
| --------------------------------------- | --------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| Capture start                           | A               | 0                | Both NGN wallets and Charlie USD read; no mutation                                                               |
| Initiate 10000 top-up                   | A               | 0                | Pending top-up and exact creation replay; no credit                                                              |
| Refund 3000 before success              | A               | 0                | Out-of-order arrival and duplicate event acknowledgement                                                         |
| Process success 10000                   | A + 7000        | 0                | Known refund applied with success; duplicate success/refund business facts add no posting                        |
| Competing transfers of A + 5000         | 2000            | 0                | Two distinct keys compete, with one key sent twice concurrently; one business transfer succeeds, the other fails |
| Refund another 5000                     | 0               | 3000             | Recover remaining 2000; account for complete shortfall                                                           |
| Bob sends 4000                          | 1000            | 0                | Collect 3000 receivable before making 1000 available                                                             |
| Bob returns A + 1000; final refund 2000 | A               | 0                | Top-up fully refunded; Bob restored to B                                                                         |
| Final journal                           | A               | 0                | Nine movements for this run; one success credit, full refunds and one debt recovery                              |

Additional checks include incorrect HMAC rejection, same event ID with changed facts, exact transfer status/body/content-type replay, idempotency conflict, cross-currency rejection, fractional-money rejection and exact replay of the rejected competing transfer. Every fresh run has unique keys and event/refund IDs; rerunning the full successful scenario adds history while returning balances to their captured values.

Request **19** displays a GET wallet response taken before the race. Its post-response script launches **three real POST /transfers calls**: two distinct keys with one key repeated. Their assertions are in the Tests results. This demonstrates concurrent HTTP requests; it does not impose a database lock barrier or prove every possible interleaving. Deterministic database overlap and independent-process failures remain covered by the repository's PostgreSQL integration tests.

Webhook scripts resolve variables once, update the outgoing raw body and sign those exact UTF-8 bytes. Current Postman uses Web Crypto. Newman 6 uses its older built-in CryptoJS compatibility path because its sandbox lacks Web Crypto. No real secret is embedded in the collection and no signing secret is logged. Worker polling checks committed wallet state every 250 ms, up to `pollTimeoutMs` (default **15000**). A timeout stops subsequent financial steps.

## Optional command-line run

Export your populated Postman environment to the already ignored `.local/` directory. That file contains a signing secret: keep it local. Then run from the repository root:

```sh
npm exec --yes --package=newman@6.2.3 -- newman run \
  postman/LedgerPay-Simulation.postman_collection.json \
  --environment .local/LedgerPay-Local.postman_environment.json \
  --bail failure --timeout-request 10000 --timeout-script 30000
```

Newman is an optional external runner, not an application dependency. There is no change to the repository's package lockfile for this simulation. Postman's [workflow documentation](https://learning.postman.com/docs/tests-and-scripts/running-collections/building-workflows/) explains runner-only request loops; its [sandbox library documentation](https://learning.postman.com/v11/docs/tests-and-scripts/write-scripts/postman-sandbox-reference/pm-require) documents Web Crypto and the removal of CryptoJS from current Postman.

## Reconciliation

Reconciliation is a CLI in this application, so the collection does not invent an HTTP reconciliation endpoint. Run the separate documented fixture/demo from the repository root:

```sh
npm run db:seed:reconciliation
npm run reconcile -- --date 2026-01-15 --file examples/provider-report.json
```

Expected fixture result: one discrepancy in each category and exit **1**. This fixture creates its own four development payments and is separate from the fully reversed Postman top-up.

## Verification

Verified **2026-12-10 (Asia/Karachi)** using Newman **6.2.3**, Node **22.23.2**, the actual application API/worker and real PostgreSQL **16.16**. Two disposable `_test` databases were created solely for this verification and removed afterward. The development ledger remained at **10 entries** throughout.

| Actual run                       | HTTP calls including scripted calls/polls | Assertions | Result                                        |
| -------------------------------- | ----------------------------------------- | ---------- | --------------------------------------------- |
| Funded wallets, first run        | 41                                        | 94         | All passed; original 100000 balances restored |
| Same funded database, second run | 40                                        | 92         | All passed; balances restored again           |
| Empty wallets                    | 41                                        | 94         | All passed; original zero balances restored   |

Request/assertion totals vary with worker polling. Each successful run created exactly **9** ledger movements and **3** transfers; its top-up ended fully REFUNDED, all inbox events were PROCESSED, all receivables were zero, and Charlie's USD wallet stayed unchanged. These **280 successful Postman assertions** are separate from the application's **109 passing tests** (7 suites), which were rerun after adding the collection.

Negative checks verified that a missing secret reports failure with **no HTTP calls or financial writes**; a stopped worker reaches the configured poll timeout and stops before transfers (**zero ledger entries or transfers**, one pending top-up retained in the disposable database). Lint, formatting, type checking, build and dependency audit passed; the application dependency audit reported **0 vulnerabilities**. Collection JSON passed the official Postman v2.1 schema.

The modern Web Crypto signing branch was independently checked for all **10** webhook scripts against Node's HMAC using Unicode payloads. Newman exercised its compatibility signing path end to end. Those initial results exercised Newman. The later desktop follow-up below now verifies the actual app and Visualization rendering.

## Desktop and recovery follow-up

On **2026-12-10**, ran the full collection in **Postman desktop 12.40.2** against the actual API/worker and a separate PostgreSQL test database. It completed with **94 passed assertions, 0 failed, 0 skipped, 0 errors**. Opened request 35, sent the read-only ledger GET and inspected the actual **Visualization** webview. [Captured rendered dashboard](../docs/evidence/postman-desktop-visualization.png). The verification copy/environment were separate from the user's original collection.

SQL checks confirmed exactly **9 new ledger movements**, **3 transfers**, **1 fully refunded top-up**, all inbox events PROCESSED, original **100000** available in each demo wallet and **zero receivables**. The original application source and its financial protocol did not require changes.

Found and fixed a Medium-severity demo recovery gap: restarting discarded retained financial context, and timed-out polling retained an expired deadline. Seven control-flow regression tests now pass; against the preceding commit, four fail and three pass. These tests exercise collection state, not mocked database financial behavior. An actual Newman negative run also confirmed blocked restart before **any HTTP request**, with the original reference still present. A completed retained context was allowed to start a fresh full run successfully.

The normal funded/repeated-funded/empty Newman scenarios were rerun after the fix and passed; exact counts vary with polling. The full application suite now passes **117 tests**, nine suites, including a new mixed workload with four independently connected workers and an observed database lock barrier. See [the follow-up verification](../docs/final-recheck.md). The disposable desktop database is removed after verification; its imported verification environment is not a persistent demo server. Use the normal LedgerPay Local environment for your own runs.
