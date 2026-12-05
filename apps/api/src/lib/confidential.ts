import type { Prisma } from '@prisma/client';
import type { Permission } from '@sft/shared';
import { prisma } from '../db';

/**
 * Confidential funds — their names, balances, ledgers and requests — are visible only to the
 * adviser and to positions marked "See confidential funds". Everyone else either doesn't see
 * them at all (fund lists, ledgers, reports) or sees a masked line (a student's charges).
 */
export const canSeeConfidential = (perms: Permission[]) => perms.includes('view_confidential');

export const visibleFundsWhere = (perms: Permission[]): Prisma.FundWhereInput => (canSeeConfidential(perms) ? {} : { isConfidential: false });

export const RESTRICTED_FUND_LABEL = 'Restricted fund';

export const fundLabelFor = (perms: Permission[], fund: { name: string; isConfidential: boolean }) =>
  fund.isConfidential && !canSeeConfidential(perms) ? RESTRICTED_FUND_LABEL : fund.name;

/** Who may open the Other income page and see who gave money and why. */
export const canSeeIncome = (perms: Permission[]) => perms.includes('manage') || perms.includes('view_income');

/** Other income whose details this viewer may see: not confidential itself, or the viewer sees confidential records. */
export const visibleIncomeWhere = (perms: Permission[]): Prisma.OtherIncomeWhereInput => (canSeeConfidential(perms) ? {} : { isConfidential: false });

export const CONFIDENTIAL_INCOME_LABEL = 'Confidential income';
export const HIDDEN_INCOME_LABEL = 'Other income';

/**
 * Fund-ledger and account-movement labels of other income name the payer. For a viewer who may
 * not see that income, they become a plain "Confidential income" / "Other income" line; the amount
 * still shows, so balances add up.
 */
export async function incomeLabelMasker(perms: Permission[], incomeIds: (string | null)[]) {
  const ids = [...new Set(incomeIds.filter((id): id is string => Boolean(id)))];
  const seeIncome = canSeeIncome(perms);
  const seeConfidential = canSeeConfidential(perms);
  const confidential = new Set(
    ids.length && !seeConfidential
      ? (await prisma.otherIncome.findMany({ where: { id: { in: ids } }, select: { id: true, isConfidential: true } })).filter((i) => i.isConfidential).map((i) => i.id)
      : [],
  );
  return (otherIncomeId: string | null, label: string, isReversal = false) => {
    if (!otherIncomeId) return label;
    const masked = confidential.has(otherIncomeId) ? CONFIDENTIAL_INCOME_LABEL : !seeIncome ? HIDDEN_INCOME_LABEL : null;
    if (!masked) return label;
    return isReversal ? `Void of ${masked.toLowerCase()}` : masked;
  };
}
