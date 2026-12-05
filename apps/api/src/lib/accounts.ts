import type { AccountMovementKind, Prisma } from '@prisma/client';
import { prisma } from '../db';
import { badRequest } from './http';
import type { Actor } from './audit';

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Where the money physically is. Every AY has a default account (the cash box), made the first
 * time it is needed, so payments and releases always land somewhere.
 */
export async function defaultAccount(db: Db, academicYearId: string) {
  const found = await db.moneyAccount.findFirst({ where: { academicYearId, isDefault: true } });
  if (found) return found;
  await db.$executeRaw`
    INSERT INTO money_accounts (academic_year_id, name, kind, is_default)
    VALUES (${academicYearId}::uuid, 'Cash box', 'cash', true)
    ON CONFLICT DO NOTHING`;
  return db.moneyAccount.findFirstOrThrow({ where: { academicYearId, isDefault: true } });
}

/** The chosen account (it must be active and in this AY), or the default one. */
export async function accountFor(db: Db, academicYearId: string, accountId?: string | null) {
  if (!accountId) return defaultAccount(db, academicYearId);
  const account = await db.moneyAccount.findFirst({ where: { id: accountId, academicYearId } });
  if (!account) throw badRequest('ACCOUNT_NOT_FOUND', 'Choose where the money is.');
  if (!account.isActive) throw badRequest('ACCOUNT_INACTIVE', `${account.name} is no longer used. Choose another account.`);
  return account;
}

export async function accountBalance(db: Db, accountId: string) {
  const [row] = await db.$queryRaw<{ balance: bigint }[]>`SELECT COALESCE(SUM(amount), 0)::bigint AS balance FROM account_movements WHERE account_id = ${accountId}::uuid`;
  return row?.balance ?? 0n;
}

export interface MovementInput {
  academicYearId: string;
  accountId: string;
  kind: AccountMovementKind;
  /** centavos: positive into the account, negative out of it */
  amount: bigint;
  label: string;
  actor: Actor;
  paymentId?: string;
  otherIncomeId?: string;
  fundRequestId?: string;
  liquidationReceiptId?: string;
  transferId?: string;
  cashCountId?: string;
  reversesMovementId?: string;
  at?: Date;
}

export function recordMovement(db: Db, m: MovementInput) {
  return db.accountMovement.create({
    data: {
      academicYearId: m.academicYearId,
      accountId: m.accountId,
      kind: m.kind,
      amount: m.amount,
      label: m.label,
      paymentId: m.paymentId ?? null,
      otherIncomeId: m.otherIncomeId ?? null,
      fundRequestId: m.fundRequestId ?? null,
      liquidationReceiptId: m.liquidationReceiptId ?? null,
      transferId: m.transferId ?? null,
      cashCountId: m.cashCountId ?? null,
      reversesMovementId: m.reversesMovementId ?? null,
      createdById: m.actor.id,
      createdByName: m.actor.name,
      createdByDesignation: m.actor.designation ?? null,
      ...(m.at ? { createdAt: m.at } : {}),
    },
  });
}

/** Reverses every movement of a payment or other income that was voided. */
export async function reverseMovements(db: Db, where: { paymentId: string } | { otherIncomeId: string }, label: string, actor: Actor) {
  const kind = 'paymentId' in where ? 'collection' : 'income';
  const movements = await db.accountMovement.findMany({ where: { ...where, kind } });
  for (const m of movements) {
    await recordMovement(db, {
      academicYearId: m.academicYearId,
      accountId: m.accountId,
      kind: 'void',
      amount: -m.amount,
      label,
      actor,
      paymentId: m.paymentId ?? undefined,
      otherIncomeId: m.otherIncomeId ?? undefined,
      reversesMovementId: m.id,
    });
  }
}

/**
 * Books against accounts. The funds' balances say what the organization has; the accounts say
 * where it is. They differ by the cash advances officers still hold (released, not yet charged
 * or settled) and what the fund still owes officers. Anything else is unexplained.
 */
export async function reconciliation(db: Db, academicYearId: string) {
  const [r] = await db.$queryRaw<
    { books: bigint; accounts: bigint; held: bigint; owed: bigint; adjustments: bigint; count_differences: bigint }[]
  >`
    WITH per_request AS (
      SELECT fr.id,
             COALESCE((SELECT -SUM(m.amount) FROM account_movements m WHERE m.fund_request_id = fr.id), 0)
           - COALESCE((SELECT -SUM(l.amount) FROM fund_ledger l JOIN liquidation_receipts lr ON lr.id = l.liquidation_receipt_id
                        WHERE lr.fund_request_id = fr.id AND l.entry_type = 'usage'), 0) AS with_officer
      FROM fund_requests fr
      WHERE fr.academic_year_id = ${academicYearId}::uuid
    )
    SELECT
      (SELECT COALESCE(SUM(amount), 0) FROM fund_ledger WHERE academic_year_id = ${academicYearId}::uuid)::bigint AS books,
      (SELECT COALESCE(SUM(amount), 0) FROM account_movements WHERE academic_year_id = ${academicYearId}::uuid)::bigint AS accounts,
      (SELECT COALESCE(SUM(with_officer), 0) FROM per_request WHERE with_officer > 0)::bigint AS held,
      (SELECT COALESCE(-SUM(with_officer), 0) FROM per_request WHERE with_officer < 0)::bigint AS owed,
      (SELECT COALESCE(SUM(amount), 0) FROM fund_ledger WHERE academic_year_id = ${academicYearId}::uuid AND entry_type = 'adjustment')::bigint AS adjustments,
      (SELECT COALESCE(SUM(amount), 0) FROM account_movements WHERE academic_year_id = ${academicYearId}::uuid AND kind = 'count_adjustment')::bigint AS count_differences`;
  const books = Number(r!.books);
  const held = Number(r!.held);
  const owed = Number(r!.owed);
  const expected = books - held + owed;
  const accounts = Number(r!.accounts);
  return {
    /** what the funds say the organization has */
    books,
    /** cash advances released and not yet charged to a fund or returned */
    heldByOfficers: held,
    /** approved spending the fund hasn't paid back yet */
    owedToOfficers: owed,
    /** what should be in the accounts together */
    expected,
    /** what the accounts hold, as recorded */
    accounts,
    difference: accounts - expected,
    /** fund adjustments move no money, so they show up as a difference */
    fundAdjustments: Number(r!.adjustments),
    /** shortages and overages recorded in cash counts */
    countDifferences: Number(r!.count_differences),
  };
}
