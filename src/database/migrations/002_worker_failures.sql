-- Deferrals are attempts, not infrastructure failures. They must not consume the retry budget.
ALTER TABLE webhook_events ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0 CHECK(failure_count>=0);
