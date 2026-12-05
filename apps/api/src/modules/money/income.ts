import { Router, type RequestHandler } from 'express';
import type { OtherIncome, Prisma } from '@prisma/client';
import { z } from 'zod';
import { formatCentavos, INCOME_SOURCE_LABELS, INCOME_SOURCES, otherIncomeCreateSchema, otherIncomePatchSchema, otherIncomeVoidSchema } from '@sft/shared';
import { prisma } from '../../db';
import { accountFor, recordMovement, reverseMovements } from '../../lib/accounts';
import { writeAudit } from '../../lib/audit';
import { canSeeConfidential, canSeeIncome, visibleFundsWhere, visibleIncomeWhere } from '../../lib/confidential';
import { badRequest, conflict, forbidden, notFound, uuidParam } from '../../lib/http';
import { requireAuth } from '../../middleware/auth';
import { ayContext, ctxOf, requireAdviser, requireMember, requireOpenAy } from '../../middleware/ay';
import { nextCounter } from '../payments/service';

type Tx = Prisma.TransactionClient;

/**
 * Money that doesn't come from student fees: donations, sponsorships, fundraising sales and
 * school subsidies. Each one goes into a fund (an "income" ledger entry) and into an account.
 * Like payments, it is never edited or deleted: a mistake is voided by the adviser.
 */
export const incomeRouter = Router();
incomeRouter.use(requireAuth, ayContext, requireMember);

/** Positions with "See other income" (and the adviser) open the list. */
const canSee: RequestHandler = (req, _res, next) => {
  if (!canSeeIncome(ctxOf(req).perms)) throw forbidden('Your position can’t see other income.');
  next();
};
/** Recording also needs "Collect payments": the treasurer (or whoever collects) and the adviser. */
const canRecord: RequestHandler = (req, _res, next) => {
  const { perms } = ctxOf(req);
  if (!perms.includes('manage') && !(perms.includes('collect') && perms.includes('view_income'))) throw forbidden('Only the treasurer or the adviser can record income.');
  next();
};

/** A file this user uploaded in this AY and hasn't attached to anything yet. */
async function claimFile(tx: Tx, academicYearId: string, userId: string, fileId: string) {
  const file = await tx.storedFile.findFirst({ where: { id: fileId, academicYearId } });
  if (!file || file.uploadedById !== userId) throw badRequest('BAD_ATTACHMENT', 'The attachment is missing. Upload it again.');
  const used =
    (await tx.attachment.count({ where: { fileId } })) +
    (await tx.fundRequest.count({ where: { releaseFileId: fileId } })) +
    (await tx.liquidationReceipt.count({ where: { settlementFileId: fileId } })) +
    (await tx.otherIncome.count({ where: { fileId } }));
  if (used) throw badRequest('ALREADY_ATTACHED', 'That file already belongs to another record.');
  return file;
}

async function view(rows: OtherIncome[]) {
  const [funds, accounts, files] = await Promise.all([
    prisma.fund.findMany({ where: { id: { in: rows.map((r) => r.fundId) } }, select: { id: true, name: true, isConfidential: true } }),
    prisma.moneyAccount.findMany({ where: { id: { in: rows.map((r) => r.accountId) } }, select: { id: true, name: true } }),
    prisma.storedFile.findMany({ where: { id: { in: rows.flatMap((r) => (r.fileId ? [r.fileId] : [])) } } }),
  ]);
  return rows.map((r) => {
    const file = files.find((f) => f.id === r.fileId);
    return {
      id: r.id,
      incomeNo: r.incomeNo,
      source: r.source,
      sourceLabel: INCOME_SOURCE_LABELS[r.source],
      payerName: r.payerName,
      description: r.description,
      reference: r.reference,
      amount: Number(r.amount),
      receivedAt: r.receivedAt,
      isConfidential: r.isConfidential,
      fund: funds.find((f) => f.id === r.fundId) ?? null,
      account: accounts.find((a) => a.id === r.accountId) ?? null,
      file: file ? { id: file.id, name: file.originalName, mimeType: file.mimeType, sizeBytes: file.sizeBytes, url: `/api/files/${file.id}` } : null,
      status: r.status,
      recordedByName: r.recordedByName,
      recordedByDesignation: r.recordedByDesignation,
      createdAt: r.createdAt,
      voidedAt: r.voidedAt,
      voidedByName: r.voidedByName,
      voidReason: r.voidReason,
    };
  });
}

const listQuery = z.object({
  source: z.enum(INCOME_SOURCES).optional(),
  fundId: z.string().uuid().optional(),
});

incomeRouter.get('/', canSee, async (req, res) => {
  const { ay, perms } = ctxOf(req);
  const q = listQuery.parse(req.query);
  const funds = await prisma.fund.findMany({ where: { academicYearId: ay.id, ...visibleFundsWhere(perms) }, select: { id: true } });
  const filters: Prisma.OtherIncomeWhereInput = {
    academicYearId: ay.id,
    ...(q.fundId ? { fundId: q.fundId } : {}),
    ...(q.source ? { source: q.source } : {}),
  };
  const [rows, all] = await Promise.all([
    prisma.otherIncome.findMany({
      where: { ...filters, ...visibleIncomeWhere(perms), fundId: { in: funds.map((f) => f.id).filter((id) => !q.fundId || id === q.fundId) } },
      orderBy: [{ receivedAt: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    }),
    prisma.otherIncome.count({ where: filters }),
  ]);
  const items = await view(rows);
  const posted = items.filter((i) => i.status === 'posted');
  // records left out because they (or their fund) are confidential: the page says how many
  res.json({ items, total: posted.reduce((s, i) => s + i.amount, 0), hidden: all - rows.length });
});

incomeRouter.post('/', canRecord, requireOpenAy, async (req, res) => {
  const body = otherIncomeCreateSchema.parse(req.body);
  const { ay, perms, actor } = ctxOf(req);
  if (body.receivedAt.getTime() > Date.now() + 60_000) throw badRequest('FUTURE_DATE', 'The date received can’t be in the future.');
  if (body.isConfidential && !canSeeConfidential(perms)) throw forbidden('Only positions that see confidential income can mark it confidential.');
  const fund = await prisma.fund.findFirst({ where: { id: body.fundId, academicYearId: ay.id, isActive: true, ...visibleFundsWhere(perms) } });
  if (!fund) throw notFound('Fund not found.');

  const income = await prisma.$transaction(async (tx) => {
    const account = await accountFor(tx, ay.id, body.accountId);
    const file = body.attachmentId ? await claimFile(tx, ay.id, req.user!.id, body.attachmentId) : null;
    const incomeNo = `OI-${String(await nextCounter(tx, ay.id, 'other_income')).padStart(4, '0')}`;
    const income = await tx.otherIncome.create({
      data: {
        academicYearId: ay.id,
        incomeNo,
        fundId: fund.id,
        accountId: account.id,
        source: body.source,
        payerName: body.payerName,
        description: body.description,
        reference: body.reference ?? null,
        amount: BigInt(body.amount),
        receivedAt: body.receivedAt,
        isConfidential: body.isConfidential,
        fileId: file?.id ?? null,
        recordedById: actor.id!,
        recordedByName: actor.name,
        recordedByDesignation: actor.designation ?? null,
      },
    });
    const label = `${INCOME_SOURCE_LABELS[body.source]} ${incomeNo} – ${body.payerName}`;
    await tx.fundLedger.create({
      data: {
        academicYearId: ay.id,
        fundId: fund.id,
        entryType: 'income',
        amount: BigInt(body.amount),
        label,
        otherIncomeId: income.id,
        createdById: actor.id,
        createdByName: actor.name,
        createdByDesignation: actor.designation ?? null,
      },
    });
    await recordMovement(tx, { academicYearId: ay.id, accountId: account.id, kind: 'income', amount: BigInt(body.amount), label, otherIncomeId: income.id, actor });
    await writeAudit(tx, {
      ayId: ay.id,
      actor,
      action: 'create',
      entityType: 'other_income',
      entityId: income.id,
      after: {
        incomeNo,
        source: body.source,
        payer: body.payerName,
        description: body.description,
        amount: body.amount,
        fund: fund.name,
        account: account.name,
        reference: body.reference ?? null,
        attachment: Boolean(file),
        isConfidential: body.isConfidential,
      },
      req,
    });
    return income;
  });
  res.status(201).json((await view([income]))[0]);
});

/** Mark a record confidential or not. Whoever records income and sees confidential records may. */
incomeRouter.patch('/:id', canRecord, requireOpenAy, async (req, res) => {
  const { isConfidential } = otherIncomePatchSchema.parse(req.body);
  const { ay, perms, actor } = ctxOf(req);
  if (!canSeeConfidential(perms)) throw forbidden('Only positions that see confidential income can change this.');
  const income = await prisma.otherIncome.findFirst({ where: { id: uuidParam(req.params.id), academicYearId: ay.id } });
  if (!income) throw notFound('Income not found.');
  if (income.isConfidential === isConfidential) return res.json((await view([income]))[0]);
  const updated = await prisma.$transaction(async (tx) => {
    const updated = await tx.otherIncome.update({ where: { id: income.id }, data: { isConfidential } });
    await writeAudit(tx, {
      ayId: ay.id,
      actor,
      action: 'update',
      entityType: 'other_income',
      entityId: income.id,
      before: { incomeNo: income.incomeNo, isConfidential: income.isConfidential },
      after: { incomeNo: income.incomeNo, isConfidential },
      req,
    });
    return updated;
  });
  res.json((await view([updated]))[0]);
});

/** The adviser voids a mistake: the fund and the account give the money back, the record stays. */
incomeRouter.post('/:id/void', requireAdviser, requireOpenAy, async (req, res) => {
  const { reason } = otherIncomeVoidSchema.parse(req.body);
  const { ay, actor } = ctxOf(req);
  const id = uuidParam(req.params.id);

  const income = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM other_incomes WHERE id = ${id}::uuid AND academic_year_id = ${ay.id}::uuid FOR UPDATE`;
    const income = await tx.otherIncome.findFirst({ where: { id, academicYearId: ay.id } });
    if (!income) throw notFound('Income not found.');
    if (income.status === 'voided') throw conflict('ALREADY_VOIDED', `${income.incomeNo} is already voided.`);
    const entry = await tx.fundLedger.findFirstOrThrow({ where: { otherIncomeId: income.id, entryType: 'income' }, include: { fund: true } });
    await tx.$queryRaw`SELECT id FROM funds WHERE id = ${entry.fundId}::uuid FOR UPDATE`;
    const [b] = await tx.$queryRaw<{ available: bigint }[]>`SELECT available FROM v_fund_balances WHERE fund_id = ${entry.fundId}::uuid`;
    if ((b?.available ?? 0n) - entry.amount < 0n) {
      throw conflict('FUND_WOULD_GO_NEGATIVE', `Voiding would take ${entry.fund.name} below what approved requests need: ${formatCentavos(Number(entry.amount))} of it is already used or reserved.`);
    }
    const updated = await tx.otherIncome.update({
      where: { id: income.id },
      data: { status: 'voided', voidedAt: new Date(), voidedById: actor.id, voidedByName: actor.name, voidReason: reason },
    });
    const label = `Void of ${income.incomeNo}: ${reason}`;
    await tx.fundLedger.create({
      data: {
        academicYearId: ay.id,
        fundId: entry.fundId,
        entryType: 'void',
        amount: -entry.amount,
        label,
        otherIncomeId: income.id,
        reversesEntryId: entry.id,
        createdById: actor.id,
        createdByName: actor.name,
        createdByDesignation: actor.designation ?? null,
      },
    });
    await reverseMovements(tx, { otherIncomeId: income.id }, label, actor);
    await writeAudit(tx, {
      ayId: ay.id,
      actor,
      action: 'void',
      entityType: 'other_income',
      entityId: income.id,
      before: { status: 'posted', incomeNo: income.incomeNo, amount: Number(income.amount) },
      after: { status: 'voided', incomeNo: income.incomeNo, reason },
      req,
    });
    return updated;
  });
  res.json((await view([income]))[0]);
});
