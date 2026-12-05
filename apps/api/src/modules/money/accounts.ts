import { randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { cashCountSchema, formatCentavos, MONEY_ACCOUNT_KIND_LABELS, moneyAccountSchema, moneyAccountUpdateSchema, transferSchema } from '@sft/shared';
import { prisma } from '../../db';
import { accountBalance, defaultAccount, reconciliation, recordMovement } from '../../lib/accounts';
import { writeAudit } from '../../lib/audit';
import { incomeLabelMasker } from '../../lib/confidential';
import { badRequest, conflict, forbidden, notFound, uuidParam } from '../../lib/http';
import { requireAuth } from '../../middleware/auth';
import { ayContext, ctxOf, requireAdviser, requireMember, requireOpenAy } from '../../middleware/ay';

/**
 * Where the money physically is: the cash box, the bank, GCash. The treasurer moves money
 * between them and counts what is really there; the adviser adds and renames accounts.
 * Every peso in or out is an append-only movement.
 */
export const accountsRouter = Router();
accountsRouter.use(requireAuth, ayContext, requireMember);

/** The treasurer (collects payments) and the adviser. */
const treasurer: RequestHandler = (req, _res, next) => {
  const { perms } = ctxOf(req);
  if (!perms.includes('manage') && !perms.includes('collect')) throw forbidden('Only the treasurer or the adviser can see the accounts.');
  next();
};

async function loadAccount(academicYearId: string, id: string) {
  const account = await prisma.moneyAccount.findFirst({ where: { id, academicYearId } });
  if (!account) throw notFound('Account not found.');
  return account;
}

/** Accounts with their balances and last count, and how they compare with the funds. */
accountsRouter.get('/', treasurer, async (req, res) => {
  const { ay } = ctxOf(req);
  await defaultAccount(prisma, ay.id);
  const [accounts, balances, counts, check] = await Promise.all([
    prisma.moneyAccount.findMany({ where: { academicYearId: ay.id }, orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }] }),
    prisma.$queryRaw<{ account_id: string; balance: bigint }[]>`SELECT account_id, balance FROM v_account_balances WHERE academic_year_id = ${ay.id}::uuid`,
    prisma.cashCount.findMany({ where: { academicYearId: ay.id }, orderBy: { countedAt: 'desc' }, distinct: ['accountId'] }),
    reconciliation(prisma, ay.id),
  ]);
  res.json({
    accounts: accounts.map((a) => {
      const last = counts.find((c) => c.accountId === a.id);
      return {
        id: a.id,
        name: a.name,
        kind: a.kind,
        kindLabel: MONEY_ACCOUNT_KIND_LABELS[a.kind],
        details: a.details,
        isDefault: a.isDefault,
        isActive: a.isActive,
        balance: Number(balances.find((b) => b.account_id === a.id)?.balance ?? 0n),
        lastCount: last ? { countedAt: last.countedAt, counted: Number(last.counted), difference: Number(last.difference), countedByName: last.countedByName } : null,
      };
    }),
    reconciliation: check,
  });
});

/** For the "received into" / "paid from" choices: active accounts only. */
accountsRouter.get('/options', treasurer, async (req, res) => {
  const { ay } = ctxOf(req);
  await defaultAccount(prisma, ay.id);
  const accounts = await prisma.moneyAccount.findMany({
    where: { academicYearId: ay.id, isActive: true },
    orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, name: true, kind: true, isDefault: true },
  });
  res.json({ accounts });
});

accountsRouter.post('/', requireAdviser, requireOpenAy, async (req, res) => {
  const body = moneyAccountSchema.parse(req.body);
  const { ay, actor } = ctxOf(req);
  if (await prisma.moneyAccount.findFirst({ where: { academicYearId: ay.id, name: { equals: body.name, mode: 'insensitive' } } })) {
    throw conflict('DUPLICATE_NAME', `There is already an account named ${body.name}.`);
  }
  const account = await prisma.$transaction(async (tx) => {
    await defaultAccount(tx, ay.id);
    const last = await tx.moneyAccount.aggregate({ where: { academicYearId: ay.id }, _max: { sortOrder: true } });
    const account = await tx.moneyAccount.create({
      data: { academicYearId: ay.id, name: body.name, kind: body.kind, details: body.details ?? null, sortOrder: (last._max.sortOrder ?? 0) + 1 },
    });
    await writeAudit(tx, { ayId: ay.id, actor, action: 'create', entityType: 'money_account', entityId: account.id, after: { name: account.name, kind: account.kind, details: account.details }, req });
    return account;
  });
  res.status(201).json(account);
});

/** Rename, change details, stop using (only when empty), or make it where payments go by default. */
accountsRouter.patch('/:id', requireAdviser, requireOpenAy, async (req, res) => {
  const body = moneyAccountUpdateSchema.parse(req.body);
  const { ay, actor } = ctxOf(req);
  const account = await loadAccount(ay.id, uuidParam(req.params.id));
  if (body.name && body.name.toLowerCase() !== account.name.toLowerCase()) {
    if (await prisma.moneyAccount.findFirst({ where: { academicYearId: ay.id, name: { equals: body.name, mode: 'insensitive' } } })) {
      throw conflict('DUPLICATE_NAME', `There is already an account named ${body.name}.`);
    }
  }
  if (body.isActive === false) {
    if (account.isDefault) throw conflict('IS_DEFAULT', 'Choose another default account first.');
    const balance = await accountBalance(prisma, account.id);
    if (balance !== 0n) throw conflict('NOT_EMPTY', `${account.name} still holds ${formatCentavos(Number(balance))}. Move it to another account first.`);
  }
  if (body.isDefault && (body.isActive === false || (!account.isActive && body.isActive !== true))) {
    throw badRequest('INACTIVE_DEFAULT', 'An account that is no longer used can’t be the default.');
  }
  const updated = await prisma.$transaction(async (tx) => {
    if (body.isDefault && !account.isDefault) await tx.moneyAccount.updateMany({ where: { academicYearId: ay.id, isDefault: true }, data: { isDefault: false } });
    const updated = await tx.moneyAccount.update({
      where: { id: account.id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.details !== undefined ? { details: body.details ?? null } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        ...(body.isDefault ? { isDefault: true } : {}),
      },
    });
    await writeAudit(tx, {
      ayId: ay.id,
      actor,
      action: 'update',
      entityType: 'money_account',
      entityId: account.id,
      before: { name: account.name, kind: account.kind, details: account.details, isActive: account.isActive, isDefault: account.isDefault },
      after: { name: updated.name, kind: updated.kind, details: updated.details, isActive: updated.isActive, isDefault: updated.isDefault },
      req,
    });
    return updated;
  });
  res.json(updated);
});

/** Every movement of one account, newest first, with the balance after each. */
accountsRouter.get('/:id/movements', treasurer, async (req, res) => {
  const { ay, perms } = ctxOf(req);
  const account = await loadAccount(ay.id, uuidParam(req.params.id));
  const rows = await prisma.accountMovement.findMany({ where: { accountId: account.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const mask = await incomeLabelMasker(perms, rows.map((m) => m.otherIncomeId));
  let running = 0n;
  const items = rows.map((m) => {
    running += m.amount;
    return {
      id: m.id,
      kind: m.kind,
      amount: Number(m.amount),
      balanceAfter: Number(running),
      label: mask(m.otherIncomeId, m.label, m.amount < 0n),
      createdAt: m.createdAt,
      createdByName: m.createdByName,
      fundRequestId: m.fundRequestId,
      paymentId: m.paymentId,
      otherIncomeId: m.otherIncomeId,
      transferId: m.transferId,
    };
  });
  const counts = await prisma.cashCount.findMany({ where: { accountId: account.id }, orderBy: { countedAt: 'desc' }, take: 50 });
  res.json({
    account: { id: account.id, name: account.name, kind: account.kind, details: account.details, balance: Number(running) },
    items: items.reverse().slice(0, 500),
    counts: counts.map((c) => ({
      id: c.id,
      countedAt: c.countedAt,
      expected: Number(c.expected),
      counted: Number(c.counted),
      difference: Number(c.difference),
      adjusted: c.adjusted,
      note: c.note,
      countedByName: c.countedByName,
      countedByDesignation: c.countedByDesignation,
    })),
  });
});

/** Depositing cash in the bank, withdrawing it, cashing out GCash: one movement out, one in. */
accountsRouter.post('/transfers', treasurer, requireOpenAy, async (req, res) => {
  const body = transferSchema.parse(req.body);
  const { ay, actor } = ctxOf(req);
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM money_accounts WHERE id IN (${body.fromAccountId}::uuid, ${body.toAccountId}::uuid) AND academic_year_id = ${ay.id}::uuid ORDER BY id FOR UPDATE`;
    const [from, to] = await Promise.all([
      tx.moneyAccount.findFirst({ where: { id: body.fromAccountId, academicYearId: ay.id } }),
      tx.moneyAccount.findFirst({ where: { id: body.toAccountId, academicYearId: ay.id } }),
    ]);
    if (!from || !to) throw notFound('Account not found.');
    if (!to.isActive) throw badRequest('ACCOUNT_INACTIVE', `${to.name} is no longer used.`);
    const balance = await accountBalance(tx, from.id);
    if (BigInt(body.amount) > balance) {
      throw conflict('NOT_ENOUGH', `${from.name} only holds ${formatCentavos(Number(balance))}, as recorded.`);
    }
    const transferId = randomUUID();
    const label = `Transfer from ${from.name} to ${to.name}${body.note ? `: ${body.note}` : ''}`;
    const base = { academicYearId: ay.id, kind: 'transfer' as const, label, transferId, actor };
    await recordMovement(tx, { ...base, accountId: from.id, amount: -BigInt(body.amount) });
    await recordMovement(tx, { ...base, accountId: to.id, amount: BigInt(body.amount) });
    await writeAudit(tx, {
      ayId: ay.id,
      actor,
      action: 'create',
      entityType: 'account_transfer',
      entityId: transferId,
      after: { from: from.name, to: to.name, amount: body.amount, note: body.note ?? null },
      req,
    });
  });
  res.status(201).json({ ok: true });
});

/**
 * The treasurer counts what is really in an account. The count is always kept; with `adjust`,
 * a shortage or overage is also recorded so the account matches what was counted.
 */
accountsRouter.post('/:id/counts', treasurer, requireOpenAy, async (req, res) => {
  const body = cashCountSchema.parse(req.body);
  const { ay, actor } = ctxOf(req);
  const id = uuidParam(req.params.id);
  const count = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM money_accounts WHERE id = ${id}::uuid AND academic_year_id = ${ay.id}::uuid FOR UPDATE`;
    const account = await tx.moneyAccount.findFirst({ where: { id, academicYearId: ay.id } });
    if (!account) throw notFound('Account not found.');
    const expected = await accountBalance(tx, account.id);
    const counted = BigInt(body.counted);
    const difference = counted - expected;
    const adjusted = body.adjust && difference !== 0n;
    if (adjusted && !body.note) throw badRequest('NOTE_REQUIRED', 'Explain the difference before recording it.');
    const count = await tx.cashCount.create({
      data: {
        academicYearId: ay.id,
        accountId: account.id,
        expected,
        counted,
        difference,
        adjusted,
        note: body.note ?? null,
        countedById: actor.id!,
        countedByName: actor.name,
        countedByDesignation: actor.designation ?? null,
      },
    });
    if (adjusted) {
      await recordMovement(tx, {
        academicYearId: ay.id,
        accountId: account.id,
        kind: 'count_adjustment',
        amount: difference,
        label: `${difference < 0n ? 'Shortage' : 'Overage'} found in a count of ${account.name}: ${body.note}`,
        cashCountId: count.id,
        actor,
      });
    }
    await writeAudit(tx, {
      ayId: ay.id,
      actor,
      action: 'create',
      entityType: 'cash_count',
      entityId: count.id,
      after: { account: account.name, expected: Number(expected), counted: Number(counted), difference: Number(difference), adjusted, note: body.note ?? null },
      req,
    });
    return count;
  });
  res.status(201).json({ id: count.id, expected: Number(count.expected), counted: Number(count.counted), difference: Number(count.difference), adjusted: count.adjusted });
});
