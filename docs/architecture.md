# Accounting and transaction design

## Scope and decisions

A single Node 22 application and an independent worker share PostgreSQL 16. Express only parses, validates and dispatches; feature services own business rules. SQL is explicit through `pg`, with one transaction helper and one shared posting function. No external provider or message broker is needed. `createApp` accepts a pool and secret; tests create separate applications and independent database connections.

PostgreSQL is authoritative. Amounts enter HTTP as integer JSON numbers in `[1,9007199254740991]`; Zod rejects unsafe values. Node 22's JSON reviver source context rejects monetary tokens containing decimals or exponent notation before parser rounding can disguise a fraction as an integer. Every monetary database column is BIGINT. `pg` returns BIGINT strings; services use BigInt and serialize decimal strings. Aggregate SUM results remain strings before conversion to BigInt. Balances may exceed the per-request maximum; no unsafe Number conversion occurs. PostgreSQL's per-movement BIGINT bound remains enforced.

## Ledger and receivables

Each immutable row moves the same positive amount from a debit account to a distinct credit account, in a single currency. Composite foreign keys bind both accounts to that currency. `(reference_type,reference_id,movement_type)` is unique. Wallet liabilities have credit-minus-debit balances; settlement assets and customer receivable assets have debit-minus-credit balances. Receivable accounts are dedicated per customer and currency, giving direct attribution without an editable debt balance. There is one settlement account per currency.

| Operation                      | Debit                     | Credit                     |
| ------------------------------ | ------------------------- | -------------------------- |
| Top-up / development funds     | Settlement asset          | Customer wallet liability  |
| Transfer                       | Sender wallet liability   | Recipient wallet liability |
| Funded refund portion          | Customer wallet liability | Settlement asset           |
| Unfunded refund portion        | Customer receivable asset | Settlement asset           |
| Recovery after incoming credit | Customer wallet liability | Customer receivable asset  |

A 10000 top-up, 8000 transfer and 5000 refund produce 2000 wallet recovery and 3000 receivable. The wallet has zero available funds; all 5000 refunded units are accounted for. A later 5000 incoming credit first recovers 3000, leaving 2000 available. Recovery credits the receivable, never settlement a second time. Funds are fungible within a currency. Reconciliation compares the gross original payment even after refunds.

Known refunds are applied before recovery of prior debt when processing a success. This prevents a known refunded portion of a new credit from first repaying older debt. Incoming transfers apply recovery in their own transaction. No automatic recovery runs on reads. Debt never makes available balance negative.

## SQL guarantees and transaction protocol

SQL guarantees positive integer movements, distinct accounts, matching currencies, references and foreign keys, unique provider references/refund identities, valid top-up states and bounds, and ledger immutability against ordinary UPDATE/DELETE/TRUNCATE. Triggers do not prevent a database owner or superuser from altering schema, disabling triggers or bypassing protections. Production must separate migration/owner and runtime roles and deny runtime ALTER, TRUNCATE, UPDATE/DELETE on ledger, and edits to account/wallet identity. A tightly scoped posting role or stored procedure can further restrict direct INSERT access.

Nonnegative wallet balances, nonnegative receivables, posting/business-state correspondence and incoming debt recovery are application transaction invariants. They require all financial writers to follow this protocol; arbitrary SQL inserts by privileged operators can violate them. Migration 003 protects account/wallet identity from UPDATE, DELETE and TRUNCATE and verifies the owner, currency and accounting role of both wallet accounts during provisioning. Existing mappings are checked before enforcement. Owners and superusers can still bypass triggers. There are no mutation endpoints.

1. Claim idempotency, if applicable.
2. For workers only: acquire transaction advisory lock for provider reference **before** inbox row locks; then lock the top-up row. No transfer takes top-up or inbox locks.
3. Lock every affected wallet using `SELECT ... WHERE id=ANY(...) ORDER BY id FOR UPDATE`. Transfers lock both wallets in this one sorted order; worker and seed postings use the same helper. Seed additionally serializes seed operations with a dedicated advisory lock.
4. Execute a **separate statement** to compute ledger-derived balances after the locks. READ COMMITTED obtains a new snapshot and sees a previous lock holder's commit.
5. Validate funds and post all movements, business state and response/event state with the same checked-out client. Commit once; always release the client.

Two senders attempting 8000 from 10000 serialize on the same wallet across independent processes. The second balance query sees 2000 and stores INSUFFICIENT_FUNDS. Sorted multi-wallet locks prevent the usual reverse-transfer deadlock. Bounded retries (at most three attempts) apply only to definitely aborted deadlock/serialization transactions before COMMIT. A COMMIT transport failure has an unknown outcome and is never blindly re-executed by the transaction helper.

## Transfer idempotency

```mermaid
flowchart TD
  A[Validate schema and key] --> B[BEGIN READ COMMITTED]
  B --> C[INSERT scope + key ON CONFLICT DO NOTHING]
  C --> D{Claimed?}
  D -- no: waits for competing transaction --> E[Read committed record in separate statement]
  E --> F{Canonical hash matches?}
  F -- no --> G[409 IDEMPOTENCY_CONFLICT]
  F -- yes --> H[Return original stored status and serialized body]
  D -- yes --> I[Lock wallets in UUID order]
  I --> J[Read fresh ledger balance and validate]
  J --> K[Create transfer and balanced movement or deterministic business error]
  K --> L[Store final serialized response]
  L --> M[COMMIT then respond]
```

Canonical hashes use fixed-field arrays of validated values with normalized UUID casing. Semantically identical field ordering shares a hash. Malformed JSON, schema validation and invalid/missing keys fail before execution and are not stored. Valid business rejections (missing user/wallet, self-transfer, mismatch, insufficient funds) persist. A new key is required to request a new decision after funding.

The uncommitted claim cannot outlive a crash. A conflicting INSERT waits on PostgreSQL's unique index; if the winner rolls back, the waiter can insert and proceed; if it commits, the waiter reads its final response. A timeout may instead return a retryable 503; clients keep the same key and retry. No arbitrary PROCESSING response is returned. Stored status, body and content type replay exactly; transport correlation headers are intentionally fresh. Top-ups support the same mechanism in a separate optional scope. Keys never silently expire; production archival must preserve uniqueness and replay data for the business retention period, with explicit consumer contracts before removal.

## Webhook durability and worker coordination

```mermaid
flowchart LR
  A[Raw bytes <=32 KiB] --> B[HMAC constant time verification]
  B --> C[Strict event validation]
  C --> D[Durable inbox INSERT autocommit]
  D --> E[HTTP 200]
  D --> F[Independent polling workers]
  F --> G[Try provider advisory lock]
  G --> H[Inbox FOR UPDATE SKIP LOCKED]
  H --> I[Lock topup then wallet]
  I --> J[Post financial effects and terminal state]
  J --> K[COMMIT]
```

The route mounts raw parsing before JSON middleware. Only uncompressed application/json is accepted. Signature is exactly 64 hexadecimal HMAC-SHA256 characters in X-Provider-Signature. Validation/JSON parsing follows signature validation. No secrets or raw payloads are logged. Identifiers use 1–128 UTF-16 code units of well-formed Unicode without NUL. Provider and report timestamps must have a UTC year in 0001–9999. Canonical event hashes and provider report records retain full fractional precision; PostgreSQL success timestamps are explicitly floored to six digits before persistence. This prevents PostgreSQL rounding a submicrosecond timestamp into a different UTC day and canonical hashes retain all significant fractional digits so JavaScript timestamp truncation cannot hide event identity conflicts. Internal report records retain database microseconds; provider report records retain their original supported fractional precision. Equivalent UTC offsets represent the same instant. Semantic event hashes include all validated fields with normalized timestamps. Same-ID different payloads return 409 EVENT_ID_CONFLICT and preserve the original inbox record; providers/operators must investigate. Duplicate equivalent events return 200.

Inbox polling selects at most one due event per provider reference in a bounded 20-payment candidate scan. A backlog of duplicate events for one locked payment cannot fill every candidate slot and hide unrelated payments. Each processNext coordinates by provider-reference transaction advisory lock, then row locking with SKIP LOCKED. A worker skips locked payments and tries another candidate. This order avoids a success worker deadlocking with another worker holding a deferred refund row. Advisory hash collisions only reduce parallelism. Processing includes no network calls. A batch drains at most 50 in the worker process (the callable method has a configurable limit), then yields for the configured poll interval. Workers can run concurrently. Candidates for busy payments may wait until the next poll.

Success locks and processes already accepted pending/deferred refunds in the same transaction, independent of their retry timestamps. Ingestion does not lock top-ups: an event accepted after the success transaction's refund scan is handled on the next poll. The success transaction cannot atomically incorporate events it has not yet observed. Valid refunds that process successfully are fully accounted for, even if intervening spending creates debt. DEAD/INVALID events require operational review and explicit recovery; eventual automatic posting is not guaranteed for these terminal failures. Durable deferral uses a 30-second next-attempt time and has no expiry while awaiting success; success explicitly finds deferred events. Missing successes require operational review.

Persisted payloads are revalidated before processing, including event/reference identity coherence and timestamp precision. Invalid legacy or incoherent records become INVALID without posting or poisoning a valid success transaction. Invalid domain events are terminal INVALID. Unknown provider references, payment amount/currency mismatches, excessive cumulative refunds and conflicting refund IDs are retained as INVALID with safe reason codes and no additional financial effect. A valid refund for a known pending payment is deferred; an unknown payment reference is not automatically resurrected. Transient processing failures roll back financial state, then update retry metadata in a fresh statement guarded against overwriting a terminal state. Backoff is exponential, capped at 300 seconds, with DEAD after eight transient failures. A separate failure counter ensures waiting deferrals do not consume that budget. Nonretryable SQL failures become DEAD immediately. SQL/infrastructure faults never commit partial postings. DEAD events require investigation and explicit requeue after fixing the cause; there is no public administrative endpoint. Queue ages and retry exhaustion must be monitored.

## Payment state machine

```mermaid
stateDiagram-v2
  [*] --> PENDING: initiate (no credit)
  PENDING --> PENDING: refund durably deferred
  PENDING --> SUCCEEDED: verified success
  PENDING --> PARTIALLY_REFUNDED: success + known partial refunds atomically
  PENDING --> REFUNDED: success + known full refund atomically
  SUCCEEDED --> PARTIALLY_REFUNDED: incremental refund
  SUCCEEDED --> REFUNDED: full refund
  PARTIALLY_REFUNDED --> PARTIALLY_REFUNDED: more partial refunds
  PARTIALLY_REFUNDED --> REFUNDED: total refunds = original amount
```

Success facts (`succeeded_at`, gross amount) survive refund status changes. Duplicate success IDs have no effect after success. Refund identity is `(topup_id,refund_id)` independently of event ID; different amounts for the same refund ID are invalid. Currency is checked before deduplication. Refund amounts are incremental; their sum cannot exceed the original. Invalid events never alter money. The trusted mock provider must send the actual success business timestamp; events are not rejected for old occurrence times. Conflicting success timestamps retain the first recognized success fact; provider corrections require reconciliation and compensating operational entries.

## Crash and timeout behavior

Before commit: connection loss rolls back key claims, ledger rows, business records and worker states. After commit: HTTP may be lost, but transfer key replay and webhook business references prevent duplicate effects. After uncertain worker commit: retry metadata only changes PENDING/DEFERRED records; it cannot overwrite PROCESSED. Another attempt rechecks state under locks. Database statement timeout is 15 seconds; idle-in-transaction timeout 20 seconds; connect timeout 3 seconds. HTTP header timeout is 10 seconds, incoming request timeout 30 seconds. There is no application response timer that fabricates success or automatically repeats a money operation. API shutdown allows active work to finish before pool cleanup; worker finishes its current event transaction before stopping its drain and closes its pool. Container grace period is 30 seconds.

## Reconciliation and scaling

The CLI validates the entire report before database access, rejects duplicate references, and filters both sides with `[00:00Z,next 00:00Z)`. It uses successful gross payments even when status is REFUNDED. Results sort by provider reference and never mutate data. Exit 0=MATCH, 1=MISMATCH, 2=invalid input/execution failure. Refund reconciliation is deliberately separate. Report amounts use the same positive safe integer input bound; database/output amounts are decimal strings.

Offset ledger pagination is bounded to 100 rows and offset 100000; concurrent inserts can shift pages. A production audit export should use a fixed snapshot or keyset boundary. Balances scan indexed ledger accounts; projections/snapshots may improve scale but must remain reconcilable with the journal.

## Production work beyond this assessment

Authentication/ownership (derive sender from principal), authorization, TLS, network isolation, rate/abuse controls, real provider adapters, signed delivery timestamps with provider-specific tolerance and secret rotation, least-privilege database roles, backups/PITR and HA, financial audit controls, transactional outbox for outbound events, load/resilience testing and formal security/financial review are required. No regulatory or PCI compliance is claimed. Recovery, restrictions, disputes and debt collection need business and legal approval.

Monitor transfer outcomes, idempotency conflicts, acceptance latency, processing latency, due backlog, deferred event age, DEAD/INVALID counts, receivables and reconciliation discrepancies. Structured request correlation logs and financial/event outcome logs are implemented; metrics export, alerts and a dead-letter operations interface are future work.

## References checked during implementation

- [PostgreSQL READ COMMITTED snapshots](https://www.postgresql.org/docs/16/transaction-iso.html)
- [node-postgres transaction client requirements](https://node-postgres.com/features/transactions)
- [Express raw body middleware](https://expressjs.com/en/api.html#express.raw)

- [ECMAScript JSON.parse source context](https://tc39.es/ecma262/multipage/structured-data.html#sec-json.parse)
