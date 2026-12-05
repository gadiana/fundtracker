-- Positions get a "See other income" permission: whether members holding them may open the
-- Other income page and see who gave money and why. Positions that could already see it (they
-- collect payments or see funds) keep it, so nobody loses access by this change.

-- AlterTable
ALTER TABLE "designations" ADD COLUMN     "can_view_income" BOOLEAN NOT NULL DEFAULT false;
UPDATE "designations" SET "can_view_income" = true WHERE "can_collect" OR "can_view_funds";

-- Other income can be confidential: then only the adviser and positions that see confidential
-- funds see its details. Everyone else sees only "Confidential income" in ledgers and accounts.

-- AlterTable
ALTER TABLE "other_incomes" ADD COLUMN     "is_confidential" BOOLEAN NOT NULL DEFAULT false;
