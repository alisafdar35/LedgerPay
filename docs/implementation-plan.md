# Implementation plan and invariants

1. Bootstrap strict TypeScript, Express, PostgreSQL migrations, local database and checks.
2. Implement immutable balanced ledger, deterministic wallet locks, atomic transfers and durable response replay.
3. Implement mock top-ups, signed raw-body webhook inbox and concurrent transactional workers.
4. Implement partial refunds, receivables, incoming-credit recovery, reconciliation and deterministic seed data.
5. Exercise financial invariants with real PostgreSQL and deterministic concurrency barriers; document API and operations.
6. Perform a skeptical second review; run migrations, tests, coverage, lint, format, typecheck, build and audit.

## Decisions before implementation

- One ledger row contains an equal debit and credit; BIGINT amounts, composite currency foreign keys, positive amounts, distinct accounts and unique movement references are SQL invariants.
- Wallet liabilities have credit-minus-debit balances. Settlement and customer receivable assets have debit-minus-credit balances. No editable wallet balance exists.
- Application transactions lock all affected wallet rows in UUID order, then read ledger balances in a separate READ COMMITTED statement. Every posting path follows this protocol. Ledger immutability is also protected by triggers.
- Unique `(scope,key)` inserts coordinate idempotency within the money transaction. Canonical validated bodies are hashed; final serialized successes and deterministic business errors persist with their result. Unknown commit outcomes are never automatically retried.
- Webhook HTTP handling verifies exact bytes, validates and commits an inbox record before acknowledging. Workers serialize each provider reference with transaction advisory locks, then lock inbox event, top-up, wallet. Workers never make external calls. Success settles already accepted deferred refunds in the same transaction.
- Refunds recover available funds and post the remaining debt to a dedicated customer receivable account. Future top-up and transfer credits recover debt before funds become available.
- Crash before commit rolls everything back. Crash after commit is resolved by durable idempotency, event state and unique movement references. Transient worker errors retry with bounded backoff; invalid events become terminal; refunds awaiting success remain deferred.
- Reconciliation compares gross success facts by UTC day, retaining refunded payments. It never edits financial data.

## Risks to validate

Overdraw across processes; stale aggregate reads; reverse-transfer deadlocks; duplicate/refund identity conflicts; worker rollback; raw-body tampering; premature acknowledgements; receivable over-recovery; cumulative refund bounds; day boundaries; unsafe numeric conversions; test cleanup safety.
