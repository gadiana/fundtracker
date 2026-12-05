import { beforeEach, describe, expect, it } from 'vitest';
import type { AcademicYear } from '@prisma/client';
import { prisma } from '../src/db';
import { createAy, expectStatus, pngBuffer, registerAndLogin, resetDb, type Client } from './helpers';

let ay: AcademicYear;
let adviser: Client;
let collector: Client;
let president: Client;
let collectorPosition: string;
let presidentPosition: string;
let fundId: string;

async function join(email: string, designationId: string, names: [string, string]) {
  const c = await registerAndLogin(email, undefined, names);
  const pending = (await adviser.get('/members?status=pending')).body.items.find((m: { user: { email: string } }) => m.user.email === email);
  expectStatus(await adviser.post(`/members/${pending.id}/approve`, { designationId }), 200);
  return c;
}

const income = (c: Client, extra: Record<string, unknown> = {}) =>
  c.post('/income', {
    fundId,
    source: 'donation',
    payerName: 'Alumni Association',
    description: 'Donation for the Christmas party',
    amount: 1_000_00,
    receivedAt: new Date().toISOString(),
    ...extra,
  });

beforeEach(async () => {
  await resetDb();
  const created = await createAy(2026);
  ay = created.ay;
  collectorPosition = created.designations.collector.id;
  presidentPosition = created.designations.president.id;
  adviser = await registerAndLogin('adviser@test.ph', undefined, ['Maria', 'Santos']);
  collector = await join('collector@test.ph', collectorPosition, ['Carlo', 'Reyes']);
  president = await join('president@test.ph', presidentPosition, ['Paolo', 'Lim']);
  fundId = expectStatus(
    await adviser.post('/funds', { name: 'Student Fee', amountPerStudent: 500_00, isMandatory: true, isConfidential: false, yearLevels: [1], allPrograms: true }),
    201,
  ).body.fund.id;
});

describe('who may see other income', () => {
  it('is a position permission the adviser turns on and off in Settings', async () => {
    // the president's position can see funds but not other income
    expect((await president.get('/income')).status).toBe(403);

    expectStatus(await adviser.patch(`/designations/${presidentPosition}`, { canViewIncome: true }), 200);
    expectStatus(await president.get('/income'), 200);
    // seeing is not recording: that also needs "Collect payments"
    expect((await income(president)).status).toBe(403);

    // a collector without "See other income" can't record it either
    expectStatus(await adviser.patch(`/designations/${collectorPosition}`, { canViewIncome: false }), 200);
    expect((await collector.get('/income')).status).toBe(403);
    expect((await income(collector)).status).toBe(403);

    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'designation', action: 'update' }, orderBy: { createdAt: 'desc' } });
    expect(log.afterData).toMatchObject({ canViewIncome: false });
  });

  it('is off for a new position unless the adviser turns it on', async () => {
    const auditor = expectStatus(await adviser.post('/designations', { name: 'Auditor', maxMembers: 1 }), 201).body;
    expect(auditor.canViewIncome).toBe(false);
    const finance = expectStatus(await adviser.post('/designations', { name: 'Finance Officer', canViewIncome: true, maxMembers: 1 }), 201).body;
    expect(finance.canViewIncome).toBe(true);
  });

  it('hides the receipt file from positions that may not see income', async () => {
    const photo = expectStatus(await collector.upload('/uploads', pngBuffer(), 'deed.png'), 201).body.id;
    const res = expectStatus(await income(collector, { attachmentId: photo }), 201).body;
    expect((await president.get(res.file.url.replace('/api', ''))).status).toBe(404);
    expectStatus(await adviser.patch(`/designations/${presidentPosition}`, { canViewIncome: true }), 200);
    expect((await president.get(res.file.url.replace('/api', ''))).status).toBe(200);
  });

  it('shows the fund ledger line without the payer to positions that see funds but not income', async () => {
    expectStatus(await income(collector), 201);
    const ledger = expectStatus(await president.get(`/funds/${fundId}/ledger`), 200).body;
    expect(ledger.items.map((e: { label: string }) => e.label)).toEqual(['Other income']);
    expect(ledger.balance).toBe(1_000_00);
    const full = expectStatus(await adviser.get(`/funds/${fundId}/ledger`), 200).body;
    expect(full.items[0].label).toBe('Donation OI-0001 – Alumni Association');
  });
});

describe('confidential other income', () => {
  it('can only be marked by those who see confidential records', async () => {
    expect((await income(collector, { isConfidential: true })).status).toBe(403);
    const res = expectStatus(await income(adviser, { isConfidential: true }), 201).body;
    expect(res.isConfidential).toBe(true);
  });

  it('is hidden from the list and total of everyone else, who are told how many records they can’t see', async () => {
    expectStatus(await income(adviser, { isConfidential: true }), 201);
    expectStatus(await income(collector, { amount: 200_00, payerName: 'ABC Printing' }), 201);

    const theirs = expectStatus(await collector.get('/income'), 200).body;
    expect(theirs).toMatchObject({ total: 200_00, hidden: 1 });
    expect(theirs.items.map((i: { payerName: string }) => i.payerName)).toEqual(['ABC Printing']);

    const all = expectStatus(await adviser.get('/income'), 200).body;
    expect(all).toMatchObject({ total: 1_200_00, hidden: 0 });

    // a position that sees confidential records sees it too
    expectStatus(await adviser.patch(`/designations/${collectorPosition}`, { isConfidentialExempt: true }), 200);
    expect(expectStatus(await collector.get('/income'), 200).body).toMatchObject({ total: 1_200_00, hidden: 0 });
  });

  it('shows as "Confidential income" in the fund ledger and the account history, with the amount', async () => {
    expectStatus(await adviser.patch(`/designations/${presidentPosition}`, { canViewIncome: true }), 200);
    const res = expectStatus(await income(adviser, { isConfidential: true }), 201).body;

    const ledger = expectStatus(await president.get(`/funds/${fundId}/ledger`), 200).body;
    expect(ledger.items[0]).toMatchObject({ label: 'Confidential income', amount: 1_000_00 });

    const accounts = expectStatus(await collector.get('/accounts'), 200).body.accounts;
    const history = expectStatus(await collector.get(`/accounts/${accounts[0].id}/movements`), 200).body;
    expect(history.items[0]).toMatchObject({ label: 'Confidential income', amount: 1_000_00 });

    // a void keeps the secret too
    expectStatus(await adviser.post(`/income/${res.id}/void`, { reason: 'Recorded twice' }), 200);
    const after = expectStatus(await president.get(`/funds/${fundId}/ledger`), 200).body;
    expect(after.items.map((e: { label: string }) => e.label)).toEqual(['Confidential income', 'Void of confidential income']);
    expect(after.balance).toBe(0);

    // the adviser sees everything
    const full = expectStatus(await adviser.get(`/funds/${fundId}/ledger`), 200).body;
    expect(full.items[0].label).toBe('Donation OI-0001 – Alumni Association');
  });

  it('keeps its receipt from those who may not see confidential income', async () => {
    const photo = expectStatus(await adviser.upload('/uploads', pngBuffer(), 'deed.png'), 201).body.id;
    const res = expectStatus(await income(adviser, { attachmentId: photo, isConfidential: true }), 201).body;
    expect((await collector.get(res.file.url.replace('/api', ''))).status).toBe(404);
    expect((await adviser.get(res.file.url.replace('/api', ''))).status).toBe(200);
  });

  it('can be switched on or off later, and the change is in the audit log', async () => {
    const res = expectStatus(await income(collector), 201).body;
    // the collector can't see confidential records, so can't change this
    expect((await collector.patch(`/income/${res.id}`, { isConfidential: true })).status).toBe(403);

    const marked = expectStatus(await adviser.patch(`/income/${res.id}`, { isConfidential: true }), 200).body;
    expect(marked.isConfidential).toBe(true);
    expect(expectStatus(await collector.get('/income'), 200).body).toMatchObject({ items: [], hidden: 1 });

    expectStatus(await adviser.patch(`/income/${res.id}`, { isConfidential: false }), 200);
    expect(expectStatus(await collector.get('/income'), 200).body.items).toHaveLength(1);

    const logs = await prisma.auditLog.findMany({ where: { entityType: 'other_income', action: 'update' }, orderBy: { createdAt: 'asc' } });
    expect(logs.map((l) => (l.afterData as { isConfidential: boolean }).isConfidential)).toEqual([true, false]);
    const feed = expectStatus(await adviser.get('/audit'), 200).body.items;
    expect(JSON.stringify(feed)).toContain('made other income OI-0001 confidential');
  });

  it('can still be switched after a void, while every other field stays locked', async () => {
    const res = expectStatus(await income(adviser), 201).body;
    expectStatus(await adviser.post(`/income/${res.id}/void`, { reason: 'Recorded twice' }), 200);
    expect(expectStatus(await adviser.patch(`/income/${res.id}`, { isConfidential: true }), 200).body).toMatchObject({ isConfidential: true, status: 'voided' });
    await expect(prisma.otherIncome.update({ where: { id: res.id }, data: { isConfidential: false, amount: 1n } })).rejects.toThrow(/not editable/);
    await expect(prisma.otherIncome.update({ where: { id: res.id }, data: { payerName: 'Someone else' } })).rejects.toThrow(/not editable/);
    expect((await adviser.patch(`/income/${res.id}`, { amount: 5 })).status).toBe(400);
  });

  it('is not changed in a closed academic year', async () => {
    const res = expectStatus(await income(adviser), 201).body;
    await prisma.academicYear.update({ where: { id: ay.id }, data: { status: 'closed' } });
    expect((await adviser.patch(`/income/${res.id}`, { isConfidential: true })).status).toBe(409);
  });
});
