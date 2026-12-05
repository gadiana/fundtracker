-- Other income (donations, sponsorships, fundraising sales, subsidies) and where the money
-- physically is: money accounts (cash box, bank, e-wallet), their movements, and cash counts.

CREATE TYPE "income_source" AS ENUM ('donation', 'sponsorship', 'fundraising', 'subsidy', 'other');
CREATE TYPE "money_account_kind" AS ENUM ('cash', 'bank', 'ewallet');
CREATE TYPE "account_movement_kind" AS ENUM (
  'opening', 'collection', 'income', 'release', 'returned_change', 'reimbursement', 'transfer', 'count_adjustment', 'void'
);

-- ---------- money accounts ----------
CREATE TABLE "money_accounts" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "academic_year_id" UUID NOT NULL,
  "name"             VARCHAR(60) NOT NULL,
  "kind"             "money_account_kind" NOT NULL,
  "details"          VARCHAR(120),
  "is_default"       BOOLEAN NOT NULL DEFAULT false,
  "is_active"        BOOLEAN NOT NULL DEFAULT true,
  "sort_order"       INTEGER NOT NULL DEFAULT 0,
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "money_accounts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "money_accounts_ay_fkey" FOREIGN KEY ("academic_year_id") REFERENCES "academic_years"("id") ON DELETE RESTRICT,
  CONSTRAINT "ck_default_is_active" CHECK (NOT "is_default" OR "is_active")
);
CREATE UNIQUE INDEX "money_accounts_id_academic_year_id_key" ON "money_accounts"("id", "academic_year_id");
CREATE UNIQUE INDEX "money_accounts_academic_year_id_name_key" ON "money_accounts"("academic_year_id", "name");
CREATE UNIQUE INDEX "ux_one_default_account" ON "money_accounts"("academic_year_id") WHERE "is_default";

-- ---------- other income ----------
CREATE TABLE "other_incomes" (
  "id"                      UUID NOT NULL DEFAULT gen_random_uuid(),
  "academic_year_id"        UUID NOT NULL,
  "income_no"               VARCHAR(20) NOT NULL,
  "fund_id"                 UUID NOT NULL,
  "account_id"              UUID NOT NULL,
  "source"                  "income_source" NOT NULL,
  "payer_name"              VARCHAR(150) NOT NULL,
  "description"             VARCHAR(300) NOT NULL,
  "reference"               VARCHAR(60),
  "amount"                  BIGINT NOT NULL,
  "received_at"             TIMESTAMPTZ(6) NOT NULL,
  "file_id"                 UUID,
  "status"                  "payment_status" NOT NULL DEFAULT 'posted',
  "recorded_by"             UUID NOT NULL,
  "recorded_by_name"        TEXT NOT NULL,
  "recorded_by_designation" TEXT,
  "voided_at"               TIMESTAMPTZ(6),
  "voided_by"               UUID,
  "voided_by_name"          TEXT,
  "void_reason"             TEXT,
  "created_at"              TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "other_incomes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "other_incomes_fund_fkey" FOREIGN KEY ("fund_id", "academic_year_id") REFERENCES "funds"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "other_incomes_account_fkey" FOREIGN KEY ("account_id", "academic_year_id") REFERENCES "money_accounts"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "other_incomes_file_fkey" FOREIGN KEY ("file_id", "academic_year_id") REFERENCES "stored_files"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "other_incomes_recorded_by_fkey" FOREIGN KEY ("recorded_by") REFERENCES "users"("id") ON DELETE RESTRICT,
  CONSTRAINT "other_incomes_voided_by_fkey" FOREIGN KEY ("voided_by") REFERENCES "users"("id") ON DELETE RESTRICT,
  CONSTRAINT "ck_income_amount" CHECK ("amount" > 0),
  CONSTRAINT "ck_income_void" CHECK (("status" = 'voided') = ("voided_at" IS NOT NULL AND "void_reason" IS NOT NULL))
);
CREATE UNIQUE INDEX "other_incomes_id_academic_year_id_key" ON "other_incomes"("id", "academic_year_id");
CREATE UNIQUE INDEX "other_incomes_academic_year_id_income_no_key" ON "other_incomes"("academic_year_id", "income_no");
CREATE INDEX "other_incomes_academic_year_id_received_at_idx" ON "other_incomes"("academic_year_id", "received_at" DESC);

-- recorded income is never edited, only voided (and nothing else changes once voided)
CREATE FUNCTION guard_other_income() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'other income is never deleted'; END IF;
  IF OLD.status = 'voided'
     OR NEW.status <> 'voided'
     OR (to_jsonb(NEW) - ARRAY['status', 'voided_at', 'voided_by', 'voided_by_name', 'void_reason'])
        <> (to_jsonb(OLD) - ARRAY['status', 'voided_at', 'voided_by', 'voided_by_name', 'void_reason']) THEN
    RAISE EXCEPTION 'other income is not editable; void it instead';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_other_income_guard BEFORE UPDATE OR DELETE ON "other_incomes"
  FOR EACH ROW EXECUTE FUNCTION guard_other_income();

-- ---------- the fund side: an "income" ledger entry ----------
ALTER TABLE "fund_ledger" ADD COLUMN "other_income_id" UUID;
ALTER TABLE "fund_ledger"
  ADD CONSTRAINT "fund_ledger_other_income_fkey" FOREIGN KEY ("other_income_id", "academic_year_id") REFERENCES "other_incomes"("id", "academic_year_id") ON DELETE RESTRICT;
ALTER TABLE "fund_ledger" DROP CONSTRAINT "ck_ledger_shape";
ALTER TABLE "fund_ledger" ADD CONSTRAINT "ck_ledger_shape" CHECK (
     (entry_type = 'collection' AND amount > 0 AND allocation_id IS NOT NULL)
  OR (entry_type = 'usage'      AND amount < 0 AND liquidation_receipt_id IS NOT NULL)
  OR (entry_type = 'carry_over' AND amount > 0 AND source_fund_id IS NOT NULL AND source_academic_year_id IS NOT NULL)
  OR (entry_type = 'income'     AND amount > 0 AND other_income_id IS NOT NULL)
  OR (entry_type = 'adjustment')
  OR (entry_type = 'void'       AND reverses_entry_id IS NOT NULL)
);
CREATE UNIQUE INDEX "ux_ledger_one_income" ON "fund_ledger"("other_income_id") WHERE entry_type = 'income';

-- ---------- cash counts ----------
CREATE TABLE "cash_counts" (
  "id"                     UUID NOT NULL DEFAULT gen_random_uuid(),
  "academic_year_id"       UUID NOT NULL,
  "account_id"             UUID NOT NULL,
  "expected"               BIGINT NOT NULL,
  "counted"                BIGINT NOT NULL,
  "difference"             BIGINT NOT NULL,
  "adjusted"               BOOLEAN NOT NULL,
  "note"                   TEXT,
  "counted_by"             UUID NOT NULL,
  "counted_by_name"        TEXT NOT NULL,
  "counted_by_designation" TEXT,
  "counted_at"             TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "cash_counts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_counts_account_fkey" FOREIGN KEY ("account_id", "academic_year_id") REFERENCES "money_accounts"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "cash_counts_counted_by_fkey" FOREIGN KEY ("counted_by") REFERENCES "users"("id") ON DELETE RESTRICT,
  CONSTRAINT "ck_count" CHECK ("counted" >= 0 AND "difference" = "counted" - "expected")
);
CREATE UNIQUE INDEX "cash_counts_id_academic_year_id_key" ON "cash_counts"("id", "academic_year_id");
CREATE INDEX "cash_counts_account_id_counted_at_idx" ON "cash_counts"("account_id", "counted_at" DESC);
CREATE TRIGGER trg_cash_counts_append_only BEFORE UPDATE OR DELETE ON "cash_counts"
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();

-- ---------- account movements: every peso in or out of an account ----------
CREATE TABLE "account_movements" (
  "id"                     UUID NOT NULL DEFAULT gen_random_uuid(),
  "academic_year_id"       UUID NOT NULL,
  "account_id"             UUID NOT NULL,
  "kind"                   "account_movement_kind" NOT NULL,
  "amount"                 BIGINT NOT NULL,
  "label"                  TEXT NOT NULL,
  "payment_id"             UUID,
  "other_income_id"        UUID,
  "fund_request_id"        UUID,
  "liquidation_receipt_id" UUID,
  "transfer_id"            UUID,
  "cash_count_id"          UUID,
  "reverses_movement_id"   UUID,
  "created_by"             UUID,
  "created_by_name"        TEXT NOT NULL,
  "created_by_designation" TEXT,
  "created_at"             TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "account_movements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "account_movements_account_fkey" FOREIGN KEY ("account_id", "academic_year_id") REFERENCES "money_accounts"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "account_movements_payment_fkey" FOREIGN KEY ("payment_id", "academic_year_id") REFERENCES "payments"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "account_movements_income_fkey" FOREIGN KEY ("other_income_id", "academic_year_id") REFERENCES "other_incomes"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "account_movements_request_fkey" FOREIGN KEY ("fund_request_id", "academic_year_id") REFERENCES "fund_requests"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "account_movements_liquidation_fkey" FOREIGN KEY ("liquidation_receipt_id", "academic_year_id") REFERENCES "liquidation_receipts"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "account_movements_count_fkey" FOREIGN KEY ("cash_count_id", "academic_year_id") REFERENCES "cash_counts"("id", "academic_year_id") ON DELETE RESTRICT,
  CONSTRAINT "account_movements_reverses_fkey" FOREIGN KEY ("reverses_movement_id") REFERENCES "account_movements"("id") ON DELETE RESTRICT,
  CONSTRAINT "account_movements_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT,
  CONSTRAINT "ck_movement_shape" CHECK (
    "amount" <> 0 AND (
         ("kind" = 'opening')
      OR ("kind" = 'collection'       AND "amount" > 0 AND "payment_id" IS NOT NULL)
      OR ("kind" = 'income'           AND "amount" > 0 AND "other_income_id" IS NOT NULL)
      OR ("kind" = 'release'          AND "amount" < 0 AND "fund_request_id" IS NOT NULL)
      OR ("kind" = 'returned_change'  AND "amount" > 0 AND "fund_request_id" IS NOT NULL AND "liquidation_receipt_id" IS NOT NULL)
      OR ("kind" = 'reimbursement'    AND "amount" < 0 AND "fund_request_id" IS NOT NULL AND "liquidation_receipt_id" IS NOT NULL)
      OR ("kind" = 'transfer'         AND "transfer_id" IS NOT NULL)
      OR ("kind" = 'count_adjustment' AND "cash_count_id" IS NOT NULL)
      OR ("kind" = 'void'             AND "reverses_movement_id" IS NOT NULL)
    )
  )
);
CREATE UNIQUE INDEX "ux_movement_reversed_once" ON "account_movements"("reverses_movement_id");
CREATE INDEX "account_movements_account_id_created_at_idx" ON "account_movements"("account_id", "created_at");
CREATE INDEX "account_movements_fund_request_id_idx" ON "account_movements"("fund_request_id");
CREATE TRIGGER trg_account_movements_append_only BEFORE UPDATE OR DELETE ON "account_movements"
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();

CREATE VIEW v_account_balances AS
SELECT a.id AS account_id, a.academic_year_id, a.name, a.kind, a.is_active,
       COALESCE(SUM(m.amount), 0)::bigint AS balance
FROM money_accounts a
LEFT JOIN account_movements m ON m.account_id = a.id
GROUP BY a.id;

-- ---------- backfill: what already happened went through a "Cash box" ----------
INSERT INTO money_accounts (academic_year_id, name, kind, is_default)
SELECT id, 'Cash box', 'cash', true FROM academic_years;

-- money carried over from the previous year
INSERT INTO account_movements (academic_year_id, account_id, kind, amount, label, created_by_name, created_at)
SELECT l.academic_year_id, a.id, 'opening', SUM(l.amount), 'Carried over from the previous academic year', 'System', MIN(l.created_at)
FROM fund_ledger l JOIN money_accounts a ON a.academic_year_id = l.academic_year_id AND a.is_default
WHERE l.entry_type = 'carry_over'
GROUP BY l.academic_year_id, a.id
HAVING SUM(l.amount) <> 0;

-- every payment, and the reversal of the voided ones
INSERT INTO account_movements (academic_year_id, account_id, kind, amount, label, payment_id, created_by, created_by_name, created_by_designation, created_at)
SELECT p.academic_year_id, a.id, 'collection', p.amount, 'Payment ' || p.transaction_no || ' – ' || p.student_name_snapshot, p.id,
       p.processed_by, p.processed_by_name, p.processed_by_designation, p.received_at
FROM payments p JOIN money_accounts a ON a.academic_year_id = p.academic_year_id AND a.is_default;

INSERT INTO account_movements (academic_year_id, account_id, kind, amount, label, payment_id, reverses_movement_id, created_by, created_by_name, created_by_designation, created_at)
SELECT m.academic_year_id, m.account_id, 'void', -m.amount, 'Void of payment ' || p.transaction_no || ': ' || COALESCE(p.void_reason, ''), p.id, m.id,
       p.voided_by, COALESCE(p.voided_by_name, 'System'), p.voided_by_designation, COALESCE(p.voided_at, now())
FROM account_movements m JOIN payments p ON p.id = m.payment_id
WHERE m.kind = 'collection' AND p.status = 'voided';

-- cash advances handed out
INSERT INTO account_movements (academic_year_id, account_id, kind, amount, label, fund_request_id, created_by, created_by_name, created_by_designation, created_at)
SELECT r.academic_year_id, a.id, 'release', -r.amount_requested, 'Cash released for ' || r.request_no || ' to ' || r.requestor_name, r.id,
       r.released_by, COALESCE(r.released_by_name, 'System'), r.released_by_designation, r.released_at
FROM fund_requests r JOIN money_accounts a ON a.academic_year_id = r.academic_year_id AND a.is_default
WHERE r.released_at IS NOT NULL;

-- change returned and reimbursements paid
INSERT INTO account_movements (academic_year_id, account_id, kind, amount, label, fund_request_id, liquidation_receipt_id, created_by, created_by_name, created_by_designation, created_at)
SELECT l.academic_year_id, a.id,
       CASE WHEN l.settlement_kind = 'return' THEN 'returned_change'::account_movement_kind ELSE 'reimbursement'::account_movement_kind END,
       CASE WHEN l.settlement_kind = 'return' THEN l.settlement_amount ELSE -l.settlement_amount END,
       CASE WHEN l.settlement_kind = 'return' THEN 'Change returned for ' ELSE 'Reimbursement paid for ' END || r.request_no || ' – ' || r.requestor_name,
       r.id, l.id, l.settled_by, COALESCE(l.settled_by_name, 'System'), l.settled_by_designation, l.settled_at
FROM liquidation_receipts l
JOIN fund_requests r ON r.id = l.fund_request_id
JOIN money_accounts a ON a.academic_year_id = l.academic_year_id AND a.is_default
WHERE l.settled_at IS NOT NULL AND l.settlement_kind IS NOT NULL AND l.settlement_amount > 0;
