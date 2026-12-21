-- Migration: settlement attempt numbers are 1-based (issue #741)
--
-- settlement_attempts (migrations/001_settlement_attempts.sql) was created
-- with DEFAULT 0 and no CHECK, so a zero or negative attempt_count could be
-- stored. ClaimSettlementRepository now rejects those before writing; this is
-- the database-level guard for every other writer.
--
-- NOT VALID: new and updated rows are checked, existing rows are left alone so
-- the migration cannot fail on, or silently rewrite, historical data. To find
-- old bad rows and then enforce the constraint on them too:
--   SELECT policy_id, attempt_count FROM settlement_attempts WHERE attempt_count < 1;
--   ALTER TABLE settlement_attempts VALIDATE CONSTRAINT chk_settlement_attempt_count_positive;
--
-- The table lives in the other migrations directory. If it has not been
-- created yet, this logs a notice and does nothing: apply
-- migrations/001_settlement_attempts.sql, then re-run this file.
--
-- Safe to re-run.

DO $$
BEGIN
  IF to_regclass('settlement_attempts') IS NULL THEN
    RAISE NOTICE 'settlement_attempts does not exist; apply migrations/001_settlement_attempts.sql, then re-run this migration';
    RETURN;
  END IF;

  ALTER TABLE settlement_attempts ALTER COLUMN attempt_count SET DEFAULT 1;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_settlement_attempt_count_positive'
      AND conrelid = 'settlement_attempts'::regclass
  ) THEN
    ALTER TABLE settlement_attempts
      ADD CONSTRAINT chk_settlement_attempt_count_positive
      CHECK (attempt_count >= 1) NOT VALID;
  END IF;
END
$$;
