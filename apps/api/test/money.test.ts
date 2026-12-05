import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AcademicYear } from '@prisma/client';
import { prisma } from '../src/db';
import { createProgram } from './fixtures';
import { createAy, resetDb, expectStatus, oneReceipt, pngBuffer, registerAndLogin, type Client } from './helpers';

let ay: AcademicYear;
let adviser: Client;
let collector: Client;
let president: Client;
let fundId: string;
let paymentId: string;

async function join(email: string, designationId: string, names: [string, string]) {
  const c = await registerAndLogin(email, undefined, names);
  const pending = (await adviser.get('/members?status=pending')).body.items.find((m: { user: { email: string } }) => m.user.email === email);
  expectStatus(await adviser.post(`/members/${pending.id}/approve`, { designationId }), 200);
  return c;
}

const accounts = async (c: Client = collector) => expectStatus(await c.get('/accounts'), 200).body;
const balanceOf = async (name: string) => (await accounts()).accounts.find((a: { name: string }) => a.name === name)?.balance;
const fundBalance = async () => {
  const [b] = await prisma.$queryRaw<{ balance: bigint }[]>`SELECT balance FROM v_fund_balances WHERE fund_id = ${fundId}::uuid`;
  return Number(b!.balance);
};
const manilaDate = (days: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + days * 86_400_000));
const income = (c: Client, extra: Record<string, unknown> = {}) =>
  c.post('/income', {
    fundId,
    source: 'fundraising',
    payerName: 'Buyers at the CICS week booth',
    description: 'T-shirt sales, 20 pieces',
    amount: 300_00,
    receivedAt: new Date().toISOString(),
    ...extra,
  });

beforeEach(async () => {
  await resetDb();
  const created = await createAy(2026);
  ay = created.ay;
  const bsit = await createProgram(ay.id, 'BSIT');
  adviser = await registerAndLogin('adviser@test.ph', undefined, ['Maria', 'Santos']);
  collector = await join('collector@test.ph', created.designations.collector.id, ['Carlo', 'Reyes']);
  president = await join('president@test.ph', created.designations.president.id, ['Paolo', 'Lim']);
  fundId = expectStatus(
    await adviser.post('/funds', { name: 'Student Fee', amountPerStudent: 500_00, isMandatory: true, isConfidential: false, yearLevels: [1], allPrograms: true }),
    201,
  ).body.fund.id;
  const s = expectStatus(await collector.post('/students', { studentNumber: '1001', firstName: 'S', lastName: 'One', programId: bsit.id, yearLevel: 1 }), 201).body;
  paymentId = expectStatus(await collector.post('/payments', { idempotencyKey: randomUUID(), studentId: s.id, amount: 500_00 }), 201).body.receipt.id;
});

describe('other income', () => {
  it('adds money from outside student fees to a fund and to the cash box, with a number and who gave it', async () => {
    const photo = expectStatus(await collector.upload('/uploads', pngBuffer(), 'sales.png'), 201).body.id;
    const res = expectStatus(await income(collector, { reference: 'AR-0012', attachmentId: photo }), 201).body;
    expect(res).toMatchObject({ incomeNo: 'OI-0001', sourceLabel: 'Fundraising sales', amount: 300_00, status: 'posted', account: { name: 'Cash box' }, fund: { name: 'Student Fee' } });
    expect(await fundBalance()).toBe(800_00);
    expect(await balanceOf('Cash box')).toBe(800_00);
    // it shows in the fund's history as income
    const entry = await prisma.fundLedger.findFirstOrThrow({ where: { entryType: 'income' } });
    expect(entry).toMatchObject({ amount: 300_00n, label: 'Fundraising sales OI-0001 – Buyers at the CICS week booth' });
    // the receipt photo opens for those who may see income
    expect((await adviser.get(res.file.url.replace('/api', ''))).status).toBe(200);

    const list = expectStatus(await adviser.get('/income'), 200).body;
    expect(list).toMatchObject({ total: 300_00, items: [{ incomeNo: 'OI-0001', reference: 'AR-0012' }] });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'other_income' } });
    expect(log.afterData).toMatchObject({ payer: 'Buyers at the CICS week booth', account: 'Cash box', amount: 300_00 });
  });

  it('is recorded only by the treasurer or the adviser, never in the future', async () => {
    expect((await income(president)).status).toBe(403);
    expect((await income(collector, { receivedAt: new Date(Date.now() + 3 * 86_400_000).toISOString() })).body.error.code).toBe('FUTURE_DATE');
    expect((await income(collector, { payerName: '' })).status).toBe(400);
  });

  it('is voided by the adviser only, taking the money back out of the fund and the account', async () => {
    const res = expectStatus(await income(collector, { source: 'donation', payerName: 'Alumni Association', amount: 1_000_00 }), 201).body;
    expect((await collector.post(`/income/${res.id}/void`, { reason: 'Recorded twice' })).status).toBe(403);
    expect(expectStatus(await adviser.post(`/income/${res.id}/void`, { reason: 'Recorded twice' }), 200).body).toMatchObject({ status: 'voided', voidReason: 'Recorded twice' });
    expect((await adviser.post(`/income/${res.id}/void`, { reason: 'Recorded twice' })).body.error.code).toBe('ALREADY_VOIDED');
    expect(await fundBalance()).toBe(500_00);
    expect(await balanceOf('Cash box')).toBe(500_00);
    expect(expectStatus(await adviser.get('/income'), 200).body.total).toBe(0);
    // never edited in the database either
    await expect(prisma.$executeRaw`UPDATE other_incomes SET amount = 1 WHERE id = ${res.id}::uuid`).rejects.toThrow(/not editable/);
  });
});

describe('money accounts', () => {
  it('starts every year with a cash box that receives payments, and reverses voided ones', async () => {
    const view = await accounts();
    expect(view.accounts).toMatchObject([{ name: 'Cash box', kind: 'cash', isDefault: true, balance: 500_00 }]);
    expect(view.reconciliation).toMatchObject({ books: 500_00, accounts: 500_00, expected: 500_00, difference: 0 });
    expectStatus(await adviser.post(`/payments/${paymentId}/void`, { reason: 'Wrong student' }), 200);
    expect(await balanceOf('Cash box')).toBe(0);
    expect((await president.get('/accounts')).status).toBe(403);
  });

  it('lets the adviser add a bank account, and the treasurer deposit cash into it', async () => {
    expect((await collector.post('/accounts', { name: 'Landbank', kind: 'bank' })).status).toBe(403);
    const bank = expectStatus(await adviser.post('/accounts', { name: 'Landbank', kind: 'bank', details: 'Savings ending 4821' }), 201).body;
    expect((await adviser.post('/accounts', { name: 'landbank', kind: 'bank' })).body.error.code).toBe('DUPLICATE_NAME');
    const box = (await accounts()).accounts.find((a: { name: string }) => a.name === 'Cash box');

    expect((await collector.post('/accounts/transfers', { fromAccountId: box.id, toAccountId: bank.id, amount: 600_00 })).body.error.code).toBe('NOT_ENOUGH');
    expect((await collector.post('/accounts/transfers', { fromAccountId: box.id, toAccountId: box.id, amount: 100 })).status).toBe(400);
    expectStatus(await collector.post('/accounts/transfers', { fromAccountId: box.id, toAccountId: bank.id, amount: 400_00, note: 'Deposit slip 0091' }), 201);
    expect(await balanceOf('Cash box')).toBe(100_00);
    expect(await balanceOf('Landbank')).toBe(400_00);
    // moving money between accounts changes nothing in the funds
    expect((await accounts()).reconciliation).toMatchObject({ books: 500_00, accounts: 500_00, difference: 0 });

    const history = expectStatus(await collector.get(`/accounts/${bank.id}/movements`), 200).body;
    expect(history.items).toMatchObject([{ kind: 'transfer', amount: 400_00, balanceAfter: 400_00, label: 'Transfer from Cash box to Landbank: Deposit slip 0091' }]);

    // an account still holding money can't be retired, an empty one can
    expect((await adviser.patch(`/accounts/${bank.id}`, { isActive: false })).body.error.code).toBe('NOT_EMPTY');
    expect((await adviser.patch(`/accounts/${box.id}`, { isActive: false })).body.error.code).toBe('IS_DEFAULT');
    expectStatus(await adviser.patch(`/accounts/${bank.id}`, { isDefault: true }), 200);
    expect((await accounts()).accounts.find((a: { name: string }) => a.name === 'Landbank').isDefault).toBe(true);
  });

  it('records a cash count, and a shortage only when asked, with a reason', async () => {
    const box = (await accounts()).accounts[0];
    // the count matches
    expect(expectStatus(await collector.post(`/accounts/${box.id}/counts`, { counted: 500_00 }), 201).body).toMatchObject({ expected: 500_00, difference: 0, adjusted: false });
    // ₱20 short: kept as a count only
    expect(expectStatus(await collector.post(`/accounts/${box.id}/counts`, { counted: 480_00 }), 201).body).toMatchObject({ difference: -20_00, adjusted: false });
    expect(await balanceOf('Cash box')).toBe(500_00);
    // recording the shortage needs a reason, and then the account matches the count
    expect((await collector.post(`/accounts/${box.id}/counts`, { counted: 480_00, adjust: true })).body.error.code).toBe('NOTE_REQUIRED');
    expectStatus(await collector.post(`/accounts/${box.id}/counts`, { counted: 480_00, adjust: true, note: 'Wrong change given on Monday' }), 201);
    expect(await balanceOf('Cash box')).toBe(480_00);
    const view = await accounts();
    expect(view.accounts[0].lastCount).toMatchObject({ counted: 480_00, difference: -20_00 });
    // the books still say ₱500: the ₱20 shows as an explained difference
    expect(view.reconciliation).toMatchObject({ books: 500_00, accounts: 480_00, difference: -20_00, countDifferences: -20_00 });
  });

  it('follows a cash advance out of the account and the change back in, so books and accounts agree', async () => {
    const bank = expectStatus(await adviser.post('/accounts', { name: 'GCash', kind: 'ewallet' }), 201).body;
    const box = (await accounts()).accounts.find((a: { name: string }) => a.name === 'Cash box');
    expectStatus(await collector.post('/accounts/transfers', { fromAccountId: box.id, toAccountId: bank.id, amount: 300_00 }), 201);

    const doc = expectStatus(await president.upload('/uploads', pngBuffer(), 'letter.png'), 201).body.id;
    const r = expectStatus(
      await president.post('/fund-requests', { fundId, amount: 200_00, purpose: 'Snacks for the assembly', useAt: `${manilaDate(7)}T12:00:00+08:00`, attachmentIds: [doc] }),
      201,
    ).body;
    expectStatus(await adviser.post(`/fund-requests/${r.id}/approve`), 200);
    expectStatus(await collector.post(`/fund-requests/${r.id}/release`, { method: 'gcash', accountId: bank.id }), 200);
    expect(await balanceOf('GCash')).toBe(100_00);
    // the officer holds ₱200 that the fund hasn't been charged for yet
    expect((await accounts()).reconciliation).toMatchObject({ books: 500_00, heldByOfficers: 200_00, expected: 300_00, accounts: 300_00, difference: 0 });

    const receipt = expectStatus(await president.upload('/uploads', pngBuffer(), 'or.png'), 201).body.id;
    expectStatus(await president.post(`/fund-requests/${r.id}/liquidations`, oneReceipt(150_00, [receipt])), 201);
    const lid = (await prisma.liquidationReceipt.findFirstOrThrow({ where: { fundRequestId: r.id } })).id;
    expectStatus(await adviser.post(`/fund-requests/${r.id}/liquidations/${lid}/approve`, {}), 200);
    expect((await accounts()).reconciliation).toMatchObject({ books: 350_00, heldByOfficers: 50_00, expected: 300_00, difference: 0 });

    // the ₱50 change goes back into the cash box
    expectStatus(await collector.post(`/fund-requests/${r.id}/settle`, { accountId: box.id }), 200);
    expect(await balanceOf('Cash box')).toBe(250_00);
    expect((await accounts()).reconciliation).toMatchObject({ books: 350_00, heldByOfficers: 0, accounts: 350_00, difference: 0 });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'liquidation_receipt', action: 'update' } });
    expect(log.afterData).toMatchObject({ account: 'Cash box' });
  });
});
