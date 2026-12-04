-- How a fund request is paid:
--   * cash_advance: the treasurer hands the approved amount to the requestor first (recorded as
--     the release), and the requestor liquidates it with receipts afterwards
--   * reimbursement: the requestor pays first, or already paid; once the receipts are approved
--     the fund pays the requestor back what was charged
-- Requests filed before this were cash advances, and their cash was taken as released on approval.

CREATE TYPE "fund_request_kind" AS ENUM ('cash_advance', 'reimbursement');
CREATE TYPE "release_method" AS ENUM ('cash', 'gcash', 'bank', 'other');

ALTER TABLE "fund_requests"
  ADD COLUMN "kind" "fund_request_kind" NOT NULL DEFAULT 'cash_advance',
  ADD COLUMN "released_at" TIMESTAMPTZ(6),
  ADD COLUMN "released_by" UUID,
  ADD COLUMN "released_by_name" TEXT,
  ADD COLUMN "released_by_designation" TEXT,
  ADD COLUMN "release_method" "release_method",
  ADD COLUMN "release_reference" VARCHAR(60),
  ADD COLUMN "release_note" TEXT,
  ADD COLUMN "release_file_id" UUID;

ALTER TABLE "fund_requests"
  ADD CONSTRAINT "fund_requests_released_by_fkey"
    FOREIGN KEY ("released_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "fund_requests_release_file_fkey"
    FOREIGN KEY ("release_file_id", "academic_year_id") REFERENCES "stored_files"("id", "academic_year_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "ck_fr_release" CHECK (
    ("released_at" IS NULL AND "release_method" IS NULL)
    OR ("kind" = 'cash_advance' AND "released_at" IS NOT NULL AND "release_method" IS NOT NULL
        AND "released_by" IS NOT NULL AND "released_by_name" IS NOT NULL)
  );
