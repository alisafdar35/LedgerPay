-- A ledger's attribution is only stable when wallet/account identities are stable too.
DO $$ BEGIN
 IF EXISTS (
  SELECT 1 FROM wallets w JOIN accounts a ON a.id=w.account_id
   JOIN accounts r ON r.id=w.receivable_account_id
  WHERE a.kind<>'wallet' OR r.kind<>'receivable' OR
    a.owner_id IS DISTINCT FROM w.user_id OR r.owner_id IS DISTINCT FROM w.user_id OR
    a.currency<>w.currency OR r.currency<>w.currency
 ) THEN RAISE EXCEPTION 'existing wallet accounting identity is inconsistent' USING ERRCODE='23514';
 END IF;
END $$;

CREATE FUNCTION reject_financial_identity_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP IN ('DELETE','TRUNCATE') THEN
  RAISE EXCEPTION 'financial identities are immutable' USING ERRCODE='23514';
 END IF;
 IF NEW IS DISTINCT FROM OLD THEN
  RAISE EXCEPTION 'financial identities are immutable' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER immutable_account_identity BEFORE UPDATE OR DELETE ON accounts
 FOR EACH ROW EXECUTE FUNCTION reject_financial_identity_mutation();
CREATE TRIGGER immutable_wallet_identity BEFORE UPDATE OR DELETE ON wallets
 FOR EACH ROW EXECUTE FUNCTION reject_financial_identity_mutation();

CREATE TRIGGER immutable_account_identity_truncate BEFORE TRUNCATE ON accounts
 FOR EACH STATEMENT EXECUTE FUNCTION reject_financial_identity_mutation();
CREATE TRIGGER immutable_wallet_identity_truncate BEFORE TRUNCATE ON wallets
 FOR EACH STATEMENT EXECUTE FUNCTION reject_financial_identity_mutation();

CREATE FUNCTION validate_wallet_accounts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM accounts WHERE id=NEW.account_id AND currency=NEW.currency
   AND kind='wallet' AND owner_id=NEW.user_id) OR
    NOT EXISTS (SELECT 1 FROM accounts WHERE id=NEW.receivable_account_id AND currency=NEW.currency
   AND kind='receivable' AND owner_id=NEW.user_id) THEN
  RAISE EXCEPTION 'wallet accounts must match owner, currency and accounting role' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER validate_wallet_accounts BEFORE INSERT ON wallets
 FOR EACH ROW EXECUTE FUNCTION validate_wallet_accounts();
