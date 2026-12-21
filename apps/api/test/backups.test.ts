import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db';
import { KEEP_AUTOMATIC, runScheduledBackup } from '../src/lib/backup';
import { storage } from '../src/lib/storage';
import { createProgram } from './fixtures';
import { app, Client, createAy, expectStatus, PASSWORD, registerAndLogin, resetDb, type Client as C } from './helpers';

/**
 * Backup and recovery: a backup holds every record of every school year, and a restore puts the
 * system back exactly as it was then.
 */
let adviser: C;
let collector: C;
let fundId: string;
let programId: string;

async function join(email: string, designationId: string, names: [string, string]) {
  const c = await registerAndLogin(email, undefined, names);
  const pending = (await adviser.get('/members?status=pending')).body.items.find((m: { user: { email: string } }) => m.user.email === email);
  expectStatus(await adviser.post(`/members/${pending.id}/approve`, { designationId }), 200);
  return c;
}

const addStudent = async (lastName: string) =>
  expectStatus(await collector.post('/students', { studentNumber: `S-${randomUUID().slice(0, 8)}`, firstName: 'Ana', lastName, programId, yearLevel: 1 }), 201).body;
const pay = async (studentId: string, amount = 100_00) => expectStatus(await collector.post('/payments', { idempotencyKey: randomUUID(), studentId, amount }), 201).body.receipt;

/** A fingerprint of every table, to compare the whole database before and after. */
async function fingerprint(skip: string[] = []) {
  const tables = await prisma.$queryRaw<{ t: string }[]>`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`;
  const out: Record<string, string> = {};
  for (const { t } of tables) {
    if (['_prisma_migrations', 'system_backups', ...skip].includes(t)) continue;
    const [r] = await prisma.$queryRawUnsafe<{ h: string; n: number }[]>(
      `SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) AS h, count(*)::int AS n FROM (SELECT to_jsonb(t) AS x FROM "${t}" t) s`,
    );
    out[t] = `${r.n}:${r.h}`;
  }
  return out;
}
// sign-in sessions are revoked, waiting emails stopped and the restore itself logged: compared apart
const CHANGED_BY_RESTORE = ['user_sessions', 'user_visits', 'email_outbox', 'audit_logs', 'user_tokens'];

async function signInAgain() {
  const c = await Client.create();
  expectStatus(await c.post('/auth/login', { email: 'adviser@test.ph', password: PASSWORD }), 200);
  return c;
}

beforeEach(async () => {
  await resetDb();
  const created = await createAy(2026);
  programId = (await createProgram(created.ay.id, 'BSIT')).id;
  adviser = await registerAndLogin('adviser@test.ph', undefined, ['Maria', 'Santos']);
  collector = await join('collector@test.ph', created.designations.collector.id, ['Carlo', 'Reyes']);
  fundId = expectStatus(
    await adviser.post('/funds', { name: 'Student Fee', amountPerStudent: 500_00, isMandatory: true, isConfidential: false, yearLevels: [1], allPrograms: true }),
    201,
  ).body.fund.id;
});

describe('who may use backups', () => {
  it('is only for an adviser of the current school year', async () => {
    expect((await request(app).get('/api/backups')).status).toBe(401);
    expect((await collector.get('/backups')).status).toBe(403);
    expect((await collector.post('/backups', {})).status).toBe(403);
    // an adviser of an older year only, who is not an adviser now
    const old = await createAy(2024, { current: false });
    const me = await prisma.user.findUniqueOrThrow({ where: { email: 'collector@test.ph' } });
    await prisma.userAyRole.create({ data: { academicYearId: old.ay.id, userId: me.id, role: 'adviser', status: 'active' } });
    expect((await collector.get('/backups')).status).toBe(403);
    expectStatus(await adviser.get('/backups'), 200);
  });
});

describe('making a backup', () => {
  it('saves every record encrypted, lists it, and logs who made and downloaded it', async () => {
    const s = await addStudent('Dela Cruz');
    await pay(s.id);
    const made = expectStatus(await adviser.post('/backups', { note: 'Before the audit' }), 201).body;
    expect(made).toMatchObject({ kind: 'manual', note: 'Before the audit', createdByName: 'Maria Santos' });
    expect(made.rowCount).toBeGreaterThan(10);

    const list = expectStatus(await adviser.get('/backups'), 200).body;
    expect(list.items.map((b: { id: string }) => b.id)).toEqual([made.id]);

    const file = await adviser.get(`/backups/${made.id}/download`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toMatch(/attachment; filename="fundtracker-backup-\d{8}-\d{4}\.sftbak"/);
    const body = file.body as Buffer;
    expect(body.subarray(0, 11).toString()).toBe('SFTBACKUP1\n');
    // nothing readable inside: names, emails and password hashes are encrypted
    for (const secret of ['Dela Cruz', 'adviser@test.ph', '$argon2']) expect(body.includes(Buffer.from(secret))).toBe(false);

    const logged = await prisma.auditLog.findMany({ where: { entityType: 'backup' }, orderBy: { id: 'asc' } });
    expect(logged.map((l) => l.action)).toEqual(['create', 'download']);
    const audit = expectStatus(await adviser.get('/audit?entityType=backup'), 200).body.items;
    expect(audit.map((a: { summary: string }) => a.summary)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Maria Santos made a backup of the system/), expect.stringMatching(/^Maria Santos downloaded the backup of /)]),
    );
  });

  it('makes one automatic backup a day and keeps the last 14', async () => {
    expect(await runScheduledBackup()).toMatchObject({ created: true });
    expect(await runScheduledBackup()).toEqual({ created: false });
    expect(await runScheduledBackup(new Date(Date.now() + 21 * 3600_000))).toMatchObject({ created: true });

    // older automatic backups beyond the limit are deleted, manual ones are kept
    for (let i = 0; i < KEEP_AUTOMATIC + 3; i++) {
      await prisma.systemBackup.create({
        data: { kind: 'automatic', storageDriver: 'local', storageKey: `backups/old-${i}`, sizeBytes: 1, sha256: '0'.repeat(64), tableCount: 1, rowCount: 1, migration: 'x', createdByName: 'System', createdAt: new Date(Date.now() - (i + 2) * 86_400_000) },
      });
    }
    const manual = expectStatus(await adviser.post('/backups', {}), 201).body;
    await runScheduledBackup(new Date(Date.now() + 48 * 3600_000));
    expect(await prisma.systemBackup.count({ where: { kind: 'automatic' } })).toBe(KEEP_AUTOMATIC);
    expect(await prisma.systemBackup.findUnique({ where: { id: manual.id } })).not.toBeNull();
    // the newest ones are the ones kept
    const kept = await prisma.systemBackup.findMany({ where: { kind: 'automatic' }, orderBy: { createdAt: 'desc' } });
    expect(kept.filter((b) => b.storageKey.startsWith('backups/old-'))).toHaveLength(KEEP_AUTOMATIC - 3);
  });

  it('runs from the daily scheduled call only with the secret', async () => {
    expect((await request(app).get('/api/cron/backup')).status).toBe(404);
    expect((await request(app).get('/api/cron/backup').set('Authorization', 'Bearer wrong')).status).toBe(404);
  });

  it('deletes a backup and its file', async () => {
    const made = expectStatus(await adviser.post('/backups', {}), 201).body;
    const { storageKey } = await prisma.systemBackup.findUniqueOrThrow({ where: { id: made.id } });
    expect((await collector.delete(`/backups/${made.id}`)).status).toBe(403);
    expectStatus(await adviser.delete(`/backups/${made.id}`), 204);
    expect(await prisma.systemBackup.count()).toBe(0);
    await expect(storage.get(storageKey)).rejects.toThrow();
  });
});

describe('restoring a backup', () => {
  it('puts every record back exactly as it was, and everyone signs in again', async () => {
    // a payment, a student who left after paying, other income that was voided (it points at itself)
    const stays = await addStudent('Bautista');
    await pay(stays.id, 200_00);
    const leaves = await addStudent('Garcia');
    await pay(leaves.id, 150_00);
    expectStatus(await adviser.post(`/students/${leaves.id}/deactivate`, { reason: 'Transferred' }), 200);
    const inc = expectStatus(
      await collector.post('/income', { fundId, source: 'donation', payerName: 'Alumni', description: 'Donation for the party', amount: 300_00, receivedAt: new Date().toISOString() }),
      201,
    ).body;
    expectStatus(await adviser.post(`/income/${inc.id}/void`, { reason: 'Recorded twice by mistake' }), 200);

    // the backup holds the log up to the moment it was made (its own entry is written just after)
    const auditBefore = await prisma.auditLog.count();
    const made = expectStatus(await adviser.post('/backups', {}), 201).body;
    const before = await fingerprint(CHANGED_BY_RESTORE);

    // life goes on: more students and payments, a void, a new member
    const later = await addStudent('Mendoza');
    const p = await pay(later.id);
    expectStatus(await adviser.post(`/payments/${p.id}/void`, { reason: 'Wrong student' }), 200);
    await pay(stays.id, 50_00);
    expect(await fingerprint(CHANGED_BY_RESTORE)).not.toEqual(before);

    const res = expectStatus(await adviser.post(`/backups/${made.id}/restore`, { password: PASSWORD, confirm: 'RESTORE' }), 200).body;
    expect(res.records).toBeGreaterThan(10);
    expect(res.safetyBackupId).toEqual(expect.any(String));

    expect(await fingerprint(CHANGED_BY_RESTORE)).toEqual(before);
    // the log is as it was, plus the restore itself, which says what was restored
    const audit = await prisma.auditLog.findMany({ orderBy: { id: 'asc' } });
    expect(audit).toHaveLength(auditBefore + 1);
    expect(audit.at(-1)).toMatchObject({ action: 'restore', entityType: 'backup', actorName: 'Maria Santos' });

    // everyone, the adviser included, is signed out
    expect((await adviser.get('/backups')).status).toBe(401);
    expect((await collector.get('/students')).status).toBe(401);
    const again = await signInAgain();
    // the backups list survives a restore: the one restored, and the copy made just before
    const list = expectStatus(await again.get('/backups'), 200).body.items;
    expect(list.map((b: { kind: string }) => b.kind).sort()).toEqual(['before_restore', 'manual']);
    // numbering carries on: new audit entries (the sign-in above) and payments still save
    expect(await prisma.auditLog.count()).toBeGreaterThan(auditBefore + 1);
    const summaries = expectStatus(await again.get('/audit?entityType=backup'), 200).body.items.map((a: { summary: string }) => a.summary);
    expect(summaries).toContainEqual(expect.stringMatching(/^Maria Santos restored the system from the backup of /));
  });

  it('can be undone with the backup made just before it', async () => {
    const s = await addStudent('Bautista');
    const made = expectStatus(await adviser.post('/backups', {}), 201).body;
    await pay(s.id);
    const now = await fingerprint(CHANGED_BY_RESTORE);

    const { safetyBackupId } = expectStatus(await adviser.post(`/backups/${made.id}/restore`, { password: PASSWORD, confirm: 'restore' }), 200).body;
    expect(await prisma.payment.count()).toBe(0);

    const again = await signInAgain();
    expectStatus(await again.post(`/backups/${safetyBackupId}/restore`, { password: PASSWORD, confirm: 'RESTORE' }), 200);
    expect(await fingerprint(CHANGED_BY_RESTORE)).toEqual(now);
    expect(await prisma.payment.count()).toBe(1);
  });

  it('restores from a downloaded file', async () => {
    await addStudent('Bautista');
    const made = expectStatus(await adviser.post('/backups', {}), 201).body;
    const file = (
      await adviser
        .get(`/backups/${made.id}/download`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
    ).body as Buffer;
    await addStudent('Mendoza');
    expect(await prisma.student.count()).toBe(2);

    const res = await adviser.agent
      .post('/api/backups/restore-file')
      .set('X-CSRF-Token', (adviser as unknown as { csrf: string }).csrf)
      .field('password', PASSWORD)
      .field('confirm', 'RESTORE')
      .attach('file', file, { filename: 'fundtracker-backup.sftbak' });
    expectStatus(res, 200);
    expect(await prisma.student.count()).toBe(1);
  });

  it('turns down a wrong password, a missing confirmation, and changed or foreign files, touching nothing', async () => {
    await addStudent('Bautista');
    const made = expectStatus(await adviser.post('/backups', {}), 201).body;
    await addStudent('Mendoza');
    const csrf = (adviser as unknown as { csrf: string }).csrf;

    expect((await adviser.post(`/backups/${made.id}/restore`, { password: 'Wrong-password-1', confirm: 'RESTORE' })).body.error.code).toBe('WRONG_PASSWORD');
    expect((await adviser.post(`/backups/${made.id}/restore`, { password: PASSWORD, confirm: 'yes' })).status).toBe(400);
    expect((await collector.post(`/backups/${made.id}/restore`, { password: PASSWORD, confirm: 'RESTORE' })).status).toBe(403);

    const { storageKey } = await prisma.systemBackup.findUniqueOrThrow({ where: { id: made.id } });
    const real = await storage.get(storageKey);
    const changed = Buffer.from(real);
    changed[changed.length - 5] ^= 0xff;
    const files: [string, Buffer][] = [
      ['a picture', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])],
      ['a changed backup', changed],
      ['a cut-off backup', real.subarray(0, real.length - 40)],
      ['a fake one', Buffer.concat([Buffer.from('SFTBACKUP1\n'), Buffer.alloc(200, 7)])],
    ];
    for (const [, data] of files) {
      const res = await adviser.agent.post('/api/backups/restore-file').set('X-CSRF-Token', csrf).field('password', PASSWORD).field('confirm', 'RESTORE').attach('file', data, { filename: 'x.sftbak' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('BAD_BACKUP');
    }
    expect(await prisma.student.count()).toBe(2);
    // nothing was restored, so no copy was made either
    expect(await prisma.systemBackup.count()).toBe(1);
    expectStatus(await adviser.get('/backups'), 200);
  });

  it('refuses a backup made by a newer version of the system', async () => {
    await prisma.$executeRaw`INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES (${randomUUID()}, ${'0'.repeat(64)}, '29991231000000_future', now(), now(), 1)`;
    let made: { id: string };
    try {
      made = expectStatus(await adviser.post('/backups', {}), 201).body;
    } finally {
      await prisma.$executeRaw`DELETE FROM _prisma_migrations WHERE migration_name = '29991231000000_future'`;
    }
    const res = await adviser.post(`/backups/${made.id}/restore`, { password: PASSWORD, confirm: 'RESTORE' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('BACKUP_TOO_NEW');
  });
});
