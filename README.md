# LedgerPay

A wallet and mock payments service built for the senior backend assessment. Node.js 22, strict TypeScript, Express 5, PostgreSQL 16, `pg`, Zod and Pino. Money is recorded in an immutable balanced journal; PostgreSQL coordinates concurrent transfers and webhook workers.

## Quick start

```sh
docker compose up --build
```

Compose starts PostgreSQL, runs locked/checksummed migrations and repeatable development seeding, then starts the API on http://localhost:3000 and the independent webhook worker. Ports bind to localhost. Container processes use a non-root user. The example database password and webhook secret are public **local-only defaults**. No external credentials or payment network are used.

For local Node development:

```sh
cp .env.example .env
npm ci
docker compose up -d postgres
npm run db:migrate
npm run db:seed
npm run dev
# another terminal
npm run worker
```

If the full Compose stack is already running, `docker compose stop api worker` frees port 3000 for local Node development.

A native PostgreSQL server also works: create `ledgerpay` and the separate `ledgerpay_test` databases and set connection URLs in `.env`. Node 22.13 or newer within the 22.x line is required. `DATABASE_URL` is mandatory; API/worker additionally require `WEBHOOK_SECRET` (at least 24 characters). `PORT=3000`, `LOG_LEVEL=info`, `WORKER_POLL_MS=1000` have defaults. Migrations serialize with an advisory lock and reject changed applied SQL checksums. The seed refuses production mode, is safe to repeat and posts 100000 minor units per example wallet through the ledger.

| User    | ID                                     | Currency |
| ------- | -------------------------------------- | -------- |
| Alice   | `11111111-1111-4111-8111-111111111111` | NGN      |
| Bob     | `22222222-2222-4222-8222-222222222222` | NGN      |
| Charlie | `33333333-3333-4333-8333-333333333333` | USD      |

## Try the API

For a guided simulation, import the [Postman collection and environment](postman/README.md). It includes automatic HMAC signing, concurrent transfers, refunds, receivable recovery, balance restoration and a final Visualize dashboard.

```sh
curl -s localhost:3000/health
curl -s localhost:3000/ready
curl -s localhost:3000/wallets/11111111-1111-4111-8111-111111111111
curl -s 'localhost:3000/wallets/11111111-1111-4111-8111-111111111111/ledger?limit=25&offset=0'

curl -s localhost:3000/transfers \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: example-transfer-1' \
  -d '{"fromUserId":"11111111-1111-4111-8111-111111111111","toUserId":"22222222-2222-4222-8222-222222222222","amountMinor":5000,"currency":"NGN"}'

curl -s localhost:3000/topups \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: example-topup-1' \
  -d '{"userId":"11111111-1111-4111-8111-111111111111","amountMinor":10000,"currency":"NGN"}'
```

A pending top-up response includes a unique `providerReference` and does not credit funds. Copy that reference into `examples/webhook-success.json` (and the refund example when needed). Generate the HMAC and send the **same file bytes**:

```sh
SIGNATURE=$(npm run --silent webhook:sign -- examples/webhook-success.json)
curl -s localhost:3000/webhooks/provider \
  -H 'Content-Type: application/json' -H "X-Provider-Signature: $SIGNATURE" \
  --data-binary @examples/webhook-success.json

# Partial refund: set the same providerReference in this file first.
SIGNATURE=$(npm run --silent webhook:sign -- examples/webhook-refund.json)
curl -s localhost:3000/webhooks/provider \
  -H 'Content-Type: application/json' -H "X-Provider-Signature: $SIGNATURE" \
  --data-binary @examples/webhook-refund.json
```

Load `.env` as shown above before signing; the script reads it automatically. HTTP 200 means the valid event is durably accepted, not yet financially processed. The separate worker performs the posting. Duplicate events return 200; same event ID with changed payload returns 409. Every distinct incremental refund needs its own `refundId` and event ID. A repeated refund ID cannot cause a second debit. Provider event IDs, references and refund IDs use 1–128 UTF-16 code units of well-formed Unicode without NUL. Provider/report timestamps use RFC 3339 offsets, UTC years 0001–9999 with fractional seconds preserved in event hashes and provider reports. PostgreSQL success facts are explicitly floored to its six-digit precision to prevent rounding across a UTC day; the original provider fact remains in the inbox. The mock permits old occurrence times; real provider delivery timestamp/replay checks remain production work.

Amounts in requests use positive base-10 integer JSON number tokens (no decimal point or exponent), maximum `9007199254740991` kobo/cents. All monetary response fields are decimal **strings**, including `balanceMinor`, `amountMinor` and `outstandingReceivableMinor`. Unknown input fields are rejected. Supported currencies are NGN and USD; one wallet per user, no currency conversion.

Errors follow `{"error":{"code":"INSUFFICIENT_FUNDS","message":"The wallet has insufficient available funds."}}`. Status mappings: 400 invalid/schema/key/self-transfer, 401 invalid signature, 404 user/wallet/route missing, 409 insufficient funds/idempotency or event identity conflict, 413 excessive body, 415 unsupported media/encoding, 422 currency mismatch, 500 internal failure, 503 unavailable/unconfirmed operation. Full schemas and examples are in [OpenAPI](docs/openapi.yaml).

## Financial guarantees

- Every ledger row is one balanced debit/credit; positive BIGINT amount, distinct accounts, currency foreign keys and business-reference uniqueness are database constraints. UPDATE, DELETE and TRUNCATE are rejected by ledger triggers. Account/wallet identities are also protected from mutation, and wallet provisioning checks account ownership and accounting roles. Privileged database owners can bypass these protections.
- Wallet liabilities equal credits minus debits. No balance column exists. Settlement and customer receivable assets use debits minus credits. All affected wallets lock in sorted UUID order, then a separate READ COMMITTED statement reads the ledger. The protocol works across processes and independent PostgreSQL connections.
- Transfer key claims, business validation, money postings and final serialized HTTP response commit together. Simultaneous same-key retries wait on the unique index and replay the exact original status/body. Different canonical bodies yield 409. Deterministic business errors also persist; malformed requests do not claim keys. There is no key expiration. Top-up creation optionally accepts keys in a separate scope.
- Rollback before commit leaves no partial money or processing key. A lost response after commit is resolved with the same key. Unknown commit outcomes are never blindly retried. Lock/query timeout can return 503; retain the same key when retrying.
- Webhook signatures cover raw bytes with HMAC-SHA256 and constant-time comparison. Valid events commit to a PostgreSQL inbox before acknowledgement. Workers use provider advisory locks and SKIP LOCKED, bounded batches and backoff; money and event status commit atomically. Unknown payment references, amount/currency mismatches, excessive refunds and conflicting refund IDs are retained as INVALID for review without additional posting. Invalid events are terminal; transient failures become DEAD after eight failures. Deferred refunds remain durable until success, with 30-second retry scheduling. Already-known refunds settle atomically with success.
- Refunds recover available wallet funds and post any shortfall as a customer receivable. Example: 10000 received, 8000 spent, 5000 refunded → wallet 0, receivable 3000. Future top-ups **and incoming transfers** recover debt before making the remainder available. Genuine refunds do not fail for insufficient funds. Real collection, dispute and restriction policies require business/legal approval.

See [architecture](docs/architecture.md) for lock ordering, state diagrams, accounting entries, crash cases, assumptions and SQL/application enforcement boundaries.

## Reconciliation

```sh
npm run db:seed:reconciliation
npm run reconcile -- --date 2026-01-15 --file examples/provider-report.json
```

The repeatable fixture creates four gross successful internal payments and confirms all four committed success facts before reporting readiness. If another worker keeps a payment locked, the utility waits up to five seconds and fails clearly; retrying is safe. The report demonstrates one match, one provider-only payment, one internal-only payment, an amount mismatch and a currency mismatch. Expected result: `MISMATCH`, exit **1**. Exit **0** means matched; **2** means malformed input or execution failure. Output is deterministic structured JSON. Matching uses `providerReference` and half-open UTC calendar days. Refunded successes remain included at their gross amount. Duplicate report references are rejected. The command never corrects money; refund reconciliation is separate production work.

## Verify

```sh
npm ci
# Test scripts load .env when present; TEST_DATABASE_URL must name a disposable _test database.
npm test
npm run test:coverage
npm run lint
npm run format:check
npm run typecheck
npm run build
npm audit
npm audit --omit=dev
```

Tests require a real disposable PostgreSQL database whose name ends in `_test`. Each integration test drops/recreates its public schema, runs migrations and creates deterministic users. Guards refuse other database names and the configured development database name. Never point this at shared data. Concurrency tests confirm the PostgreSQL blocking chain rooted at an explicitly held wallet lock. Additional tests use separate Node processes and SIGKILL before/after commit and during worker posting. Coverage output is written to `coverage/`. CI runs the same checks with a PostgreSQL service; see the [independent audit](docs/independent-audit.md), [verification evidence](docs/verification.md) and [assessment checklist](docs/assessment-checklist.md) for actual local results and unverified items.

For compiled processes after building:

```sh
npm start
npm run worker:start
```

The webhook signer and reconciliation utilities use `tsx` in the development checkout. The production container contains compiled API, worker and scripts; run utilities there with `node dist/scripts/<name>.js`. Docker Compose automatically runs its migration and seed jobs. To reset local Compose data intentionally, `docker compose down -v` removes all local database volumes; the next start recreates the test database.

## GitHub Actions

The [CI workflow](.github/workflows/ci.yml) runs Node 22/PostgreSQL 16 checks on pushes, pull requests and manual runs. It verifies migrations, lint, formatting, types, tests, coverage, build and full/production dependency audits, and saves coverage/test-result artifacts for seven days. See [GitHub Actions setup and execution evidence](docs/github-actions.md). CI uses disposable databases and local-only mock credentials; it does not require `.env` or production secrets.

## Limits and production work

Authentication is outside the assessment: these endpoints trust `fromUserId` and expose wallet data without ownership checks. Production must derive sender identity from an authenticated principal and authorize every read/write. CORS is not enabled because no cross-origin browser client is required. No rate limiter interferes with payment retries. There is no real provider integration or compliance claim.

Production also needs TLS/network isolation, managed rotating secrets, provider signed delivery timestamps, least-privilege database roles, HA/backups/PITR, ledger audit controls, fraud/transaction limits, a transactional outbox for outbound events, queue metrics/alerts and dead-letter operations, approved debt recovery/restriction policies, refund reconciliation, load/resilience testing and independent financial/security review. Ledger projections may improve scale while preserving the journal as authority. Offset pagination can shift under concurrent inserts. Deferred events awaiting a missing success need operator review; there is no public admin interface.
