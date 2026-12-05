-- New kind of fund ledger entry: money from outside student fees (donations, sales, subsidies).
-- Added on its own: a new enum value can only be used after its migration commits.
ALTER TYPE "ledger_entry_type" ADD VALUE IF NOT EXISTS 'income' BEFORE 'adjustment';
