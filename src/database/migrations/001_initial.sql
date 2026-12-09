CREATE TABLE users (
 id UUID PRIMARY KEY, name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100)
);
CREATE TABLE accounts (
 id UUID PRIMARY KEY, currency TEXT NOT NULL CHECK(currency IN ('NGN','USD')),
 kind TEXT NOT NULL CHECK(kind IN ('wallet','settlement','receivable')),
 owner_id UUID REFERENCES users(id),
 CHECK ((kind='settlement' AND owner_id IS NULL) OR (kind<>'settlement' AND owner_id IS NOT NULL)),
 UNIQUE(id,currency), UNIQUE(owner_id,kind)
);
CREATE UNIQUE INDEX one_settlement_per_currency ON accounts(currency) WHERE kind='settlement';
CREATE TABLE wallets (
 id UUID PRIMARY KEY, user_id UUID NOT NULL UNIQUE REFERENCES users(id),
 currency TEXT NOT NULL CHECK(currency IN ('NGN','USD')),
 account_id UUID NOT NULL UNIQUE, receivable_account_id UUID NOT NULL UNIQUE,
 CHECK(account_id<>receivable_account_id),
 FOREIGN KEY(account_id,currency) REFERENCES accounts(id,currency),
 FOREIGN KEY(receivable_account_id,currency) REFERENCES accounts(id,currency)
);
CREATE TABLE ledger_entries (
 id UUID PRIMARY KEY, debit_account_id UUID NOT NULL, credit_account_id UUID NOT NULL,
 amount_minor BIGINT NOT NULL CHECK(amount_minor>0), currency TEXT NOT NULL,
 reference_type TEXT NOT NULL, reference_id TEXT NOT NULL, movement_type TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 CHECK(debit_account_id<>credit_account_id),
 FOREIGN KEY(debit_account_id,currency) REFERENCES accounts(id,currency),
 FOREIGN KEY(credit_account_id,currency) REFERENCES accounts(id,currency),
 UNIQUE(reference_type,reference_id,movement_type)
);
CREATE INDEX ledger_debits ON ledger_entries(debit_account_id,created_at,id);
CREATE INDEX ledger_credits ON ledger_entries(credit_account_id,created_at,id);
CREATE FUNCTION reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'posted ledger entries are immutable' USING ERRCODE='23514'; END $$;
CREATE TRIGGER immutable_ledger BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger_entries
 FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
CREATE TABLE transfers (
 id UUID PRIMARY KEY, from_wallet_id UUID NOT NULL REFERENCES wallets(id),
 to_wallet_id UUID NOT NULL REFERENCES wallets(id), amount_minor BIGINT NOT NULL CHECK(amount_minor>0),
 currency TEXT NOT NULL CHECK(currency IN ('NGN','USD')), created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 CHECK(from_wallet_id<>to_wallet_id)
);
CREATE TABLE idempotency_keys (
 scope TEXT NOT NULL, key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), request_hash TEXT NOT NULL,
 status_code INTEGER, response_body TEXT, response_headers JSONB, business_reference TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(scope,key),
 CHECK((status_code IS NULL AND response_body IS NULL) OR (status_code BETWEEN 200 AND 599 AND response_body IS NOT NULL))
);
CREATE TABLE topups (
 id UUID PRIMARY KEY, provider_reference TEXT NOT NULL UNIQUE, user_id UUID NOT NULL REFERENCES users(id),
 wallet_id UUID NOT NULL REFERENCES wallets(id), amount_minor BIGINT NOT NULL CHECK(amount_minor>0),
 currency TEXT NOT NULL CHECK(currency IN ('NGN','USD')),
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','SUCCEEDED','PARTIALLY_REFUNDED','REFUNDED')),
 refunded_minor BIGINT NOT NULL DEFAULT 0 CHECK(refunded_minor>=0 AND refunded_minor<=amount_minor),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), succeeded_at TIMESTAMPTZ,
 CHECK((status='PENDING' AND succeeded_at IS NULL AND refunded_minor=0) OR
       (status='SUCCEEDED' AND succeeded_at IS NOT NULL AND refunded_minor=0) OR
       (status='PARTIALLY_REFUNDED' AND succeeded_at IS NOT NULL AND refunded_minor>0 AND refunded_minor<amount_minor) OR
       (status='REFUNDED' AND succeeded_at IS NOT NULL AND refunded_minor=amount_minor))
);
CREATE INDEX topups_success_day ON topups(succeeded_at) WHERE succeeded_at IS NOT NULL;
CREATE TABLE refunds (
 topup_id UUID NOT NULL REFERENCES topups(id), refund_id TEXT NOT NULL,
 amount_minor BIGINT NOT NULL CHECK(amount_minor>0), event_id TEXT NOT NULL,
 PRIMARY KEY(topup_id,refund_id)
);
CREATE TABLE webhook_events (
 event_id TEXT PRIMARY KEY, provider_reference TEXT NOT NULL, payload JSONB NOT NULL, payload_hash TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','DEFERRED','PROCESSED','INVALID','DEAD')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
 received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), processed_at TIMESTAMPTZ,
 next_retry_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), last_error TEXT
);
CREATE INDEX inbox_due ON webhook_events(next_retry_at,received_at,event_id) WHERE status IN ('PENDING','DEFERRED');
CREATE INDEX inbox_reference ON webhook_events(provider_reference,status);
