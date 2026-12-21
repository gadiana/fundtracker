import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Request } from 'express';
import type { BackupKind, Prisma, SystemBackup } from '@prisma/client';
import { z } from 'zod';
import { config, isTest } from '../config';
import { prisma } from '../db';
import { SYSTEM_ACTOR, writeAudit, type Actor } from './audit';
import { sha256 } from './crypto';
import { badRequest, conflict } from './http';
import { invalidateSecurityCache } from './settings';
import { storage } from './storage';

/**
 * Backup and recovery of the whole system: every record of every school year in one file.
 *
 * - A backup is taken in one consistent snapshot, compressed, and encrypted with a key derived
 *   from JWT_SECRET (AES-256-GCM). It holds password hashes and personal data, so a downloaded
 *   copy is unreadable outside this system, and a file that was changed or made elsewhere is
 *   turned down before anything is touched.
 * - Uploaded files (receipts, photos) are not copied: storage never deletes or overwrites them,
 *   and the restored records point at them by their storage key.
 * - A restore replaces every record in one transaction: it either all happens or nothing does.
 *   A backup of the data as it was is taken first, so a restore can itself be undone.
 */

const MAGIC = Buffer.from('SFTBACKUP1\n');
const FORMAT = 'fundtracker-backup';
/** Never saved and never touched by a restore: the database's own bookkeeping and this list. */
const KEPT = new Set(['_prisma_migrations', 'system_backups']);
/** Wiped by a restore but never saved: one-time email links must not come back to life. */
const NOT_SAVED = new Set(['user_tokens']);
/** Automatic backups kept; older ones are deleted. Manual ones stay until someone deletes them. */
export const KEEP_AUTOMATIC = 14;
/** How old the last automatic backup may be before the daily run makes a new one. */
const DAILY_GAP_MS = 20 * 60 * 60_000;
/** Big enough for any organization this system is for; protects the server from a huge upload. */
export const MAX_BACKUP_BYTES = 4 * 1024 * 1024;

type Db = Prisma.TransactionClient | typeof prisma;

interface TableInfo {
  name: string;
  columns: string[];
  rows: number;
}

const headerSchema = z.object({
  format: z.literal(FORMAT),
  version: z.literal(1),
  createdAt: z.string(),
  kind: z.enum(['automatic', 'manual', 'before_restore']),
  createdByName: z.string(),
  migration: z.string().min(1),
  tables: z.array(z.object({ name: z.string().regex(/^[a-z_][a-z0-9_]*$/), columns: z.array(z.string().regex(/^[a-z_][a-z0-9_]*$/)), rows: z.number().int().min(0) })),
});
export type BackupHeader = z.infer<typeof headerSchema>;

const q = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;
const key = () => Buffer.from(hkdfSync('sha256', config.JWT_SECRET, 'sft-backup-salt', 'system backups v1', 32));
const badBackup = (message: string) => badRequest('BAD_BACKUP', message);

function seal(plain: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

function unseal(file: Buffer) {
  if (file.length < MAGIC.length + 28 || !file.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw badBackup('This is not a Fund Tracker backup file.');
  }
  const iv = file.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = file.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(file.subarray(MAGIC.length + 28)), decipher.final()]);
  } catch {
    throw badBackup('This backup was not made by this system, or the file is damaged.');
  }
}

/** Every table of the app with its columns, in order, except the ones a backup never holds. */
async function tablesOf(db: Db) {
  const rows = await db.$queryRaw<{ table_name: string; column_name: string }[]>`
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
    ORDER BY c.table_name, c.ordinal_position`;
  const tables = new Map<string, string[]>();
  for (const r of rows) {
    if (KEPT.has(r.table_name)) continue;
    tables.set(r.table_name, [...(tables.get(r.table_name) ?? []), r.column_name]);
  }
  return tables;
}

async function latestMigration(db: Db) {
  const [m] = await db.$queryRaw<{ name: string }[]>`
    SELECT migration_name AS name FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
    ORDER BY migration_name DESC LIMIT 1`;
  return m?.name ?? '';
}

interface ForeignKey {
  table: string;
  ref: string;
  cols: string[];
  refCols: string[];
}

async function foreignKeys(db: Db): Promise<ForeignKey[]> {
  return db.$queryRaw<ForeignKey[]>`
    SELECT c.conrelid::regclass::text AS "table", c.confrelid::regclass::text AS ref,
      array(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.i) AS cols,
      array(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.i) AS "refCols"
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.contype = 'f' AND n.nspname = 'public'`;
}

async function primaryKey(db: Db, table: string) {
  const rows = await db.$queryRaw<{ col: string }[]>`
    SELECT a.attname::text AS col FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE i.indrelid = ${table}::regclass AND i.indisprimary`;
  return rows.map((r) => r.col);
}

/** Tables in an order where every table comes after the ones it points to. */
function insertOrder(tables: string[], fks: ForeignKey[]) {
  const needs = new Map(tables.map((t) => [t, new Set(fks.filter((f) => f.table === t && f.ref !== t && tables.includes(f.ref)).map((f) => f.ref))]));
  const order: string[] = [];
  while (needs.size) {
    const ready = [...needs].filter(([, refs]) => [...refs].every((r) => !needs.has(r))).map(([t]) => t).sort();
    if (!ready.length) throw new Error(`Tables point at each other: ${[...needs.keys()].join(', ')}`);
    for (const t of ready) {
      order.push(t);
      needs.delete(t);
    }
  }
  return order;
}

/** Reads every record in one snapshot and returns the encrypted backup file. */
async function buildBackup(kind: BackupKind, createdByName: string) {
  return prisma.$transaction(
    async (tx) => {
      const tables = await tablesOf(tx);
      const migration = await latestMigration(tx);
      const infos: TableInfo[] = [];
      const lines: string[] = [];
      for (const [name, columns] of tables) {
        if (NOT_SAVED.has(name)) continue;
        // jsonb text never holds a raw line break, so each table fits on one line
        const [r] = await tx.$queryRawUnsafe<{ data: string; n: number }[]>(
          `SELECT COALESCE(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text AS data, count(*)::int AS n FROM ${q(name)} t`,
        );
        infos.push({ name, columns, rows: r.n });
        lines.push(`${name}\t${r.data}`);
      }
      const header: BackupHeader = { format: FORMAT, version: 1, createdAt: new Date().toISOString(), kind, createdByName, migration, tables: infos };
      const file = seal(gzipSync(Buffer.from([JSON.stringify(header), ...lines].join('\n'), 'utf8')));
      return { header, file };
    },
    { isolationLevel: 'RepeatableRead', timeout: 120_000, maxWait: 15_000 },
  );
}

/** Opens a backup file and checks it is whole, made by this system, and in a known format. */
export function readBackup(file: Buffer) {
  const plain = unseal(file);
  let text: string;
  try {
    text = gunzipSync(plain).toString('utf8');
  } catch {
    throw badBackup('The backup file is damaged.');
  }
  const lines = text.split('\n');
  let header: BackupHeader;
  try {
    header = headerSchema.parse(JSON.parse(lines[0]));
  } catch {
    throw badBackup('The backup file is damaged or from an unknown version.');
  }
  const data = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const tab = line.indexOf('\t');
    data.set(line.slice(0, tab), line.slice(tab + 1));
  }
  if (header.tables.some((t) => !data.has(t.name))) throw badBackup('The backup file is incomplete.');
  return { header, data };
}

export const backupJson = (b: SystemBackup) => ({
  id: b.id,
  kind: b.kind,
  createdAt: b.createdAt,
  createdByName: b.createdByName,
  sizeBytes: b.sizeBytes,
  tableCount: b.tableCount,
  rowCount: b.rowCount,
  note: b.note,
});

/** "Dec 21, 2026, 2:00 AM", the way backups are named to people. */
export const backupLabel = (at: Date | string) =>
  new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at));

export async function createBackup({ kind, actor, note, ayId, req }: { kind: BackupKind; actor: Actor; note?: string | null; ayId?: string | null; req?: Request }) {
  const { header, file } = await buildBackup(kind, actor.name);
  const stamp = header.createdAt.replace(/[-:]/g, '').replace(/\..*/, '');
  const storageKey = `backups/${stamp}-${kind}-${randomBytes(6).toString('hex')}.sftbak`;
  await storage.put(storageKey, file);
  const backup = await prisma.systemBackup.create({
    data: {
      kind,
      storageDriver: storage.driver,
      storageKey,
      sizeBytes: file.length,
      sha256: sha256(file),
      tableCount: header.tables.length,
      rowCount: header.tables.reduce((n, t) => n + t.rows, 0),
      migration: header.migration,
      note: note || null,
      createdById: actor.id,
      createdByName: actor.name,
      createdAt: new Date(header.createdAt),
    },
  });
  if (kind === 'manual') {
    await writeAudit(prisma, { ayId, actor, action: 'create', entityType: 'backup', entityId: backup.id, after: { backup: backupLabel(backup.createdAt), note: note || null }, req });
  }
  if (kind === 'automatic') await pruneAutomatic();
  return backup;
}

async function discardFile(storageKey: string) {
  await storage.discard?.(storageKey).catch((err) => console.error('[backup] could not delete the file', storageKey, err));
}

async function pruneAutomatic() {
  const old = await prisma.systemBackup.findMany({ where: { kind: 'automatic' }, orderBy: { createdAt: 'desc' }, skip: KEEP_AUTOMATIC });
  for (const b of old) {
    await prisma.systemBackup.delete({ where: { id: b.id } });
    await discardFile(b.storageKey);
  }
}

export async function deleteBackup(backup: SystemBackup) {
  await prisma.systemBackup.delete({ where: { id: backup.id } });
  await discardFile(backup.storageKey);
}

export async function backupFile(backup: SystemBackup) {
  const file = await storage.get(backup.storageKey);
  if (sha256(file) !== backup.sha256) throw badBackup('The stored backup file is damaged.');
  return file;
}

/**
 * Replaces every record with the ones in the backup. Backups from an earlier version of the app
 * restore too: columns added since get their default values. A backup from a newer version is
 * turned down, since this version wouldn't know where to put its data.
 */
export async function restoreBackup(file: Buffer, { actor, req }: { actor: Actor; req?: Request }) {
  const { header, data } = readBackup(file);
  const current = await latestMigration(prisma);
  if (header.migration > current) {
    throw conflict('BACKUP_TOO_NEW', 'This backup was made by a newer version of Fund Tracker. Update the system first, then restore it.');
  }

  const restored = await prisma.$transaction(
    async (tx) => {
      // one restore at a time
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(74210431)`;
      // payments are put back as recorded, also those of students who have left since (see the migration)
      await tx.$queryRaw`SELECT set_config('app.restoring', 'on', true)`;

      const tables = await tablesOf(tx);
      const unknown = header.tables.filter((t) => !tables.has(t.name)).map((t) => t.name);
      if (unknown.length) throw badBackup(`The backup holds data this version doesn't have a place for (${unknown.join(', ')}).`);

      // TRUNCATE skips the row triggers that keep ledgers and logs append-only: a restore is the one
      // time every record is replaced at once
      await tx.$executeRawUnsafe(`TRUNCATE ${[...tables.keys()].map(q).join(', ')} RESTART IDENTITY`);

      const fks = await foreignKeys(tx);
      let total = 0;
      for (const name of insertOrder([...tables.keys()], fks)) {
        const info = header.tables.find((t) => t.name === name);
        if (!info || info.rows === 0) continue;
        const have = tables.get(name)!;
        const cols = info.columns.filter((c) => have.includes(c));
        const into = `INSERT INTO ${q(name)} (${cols.map(q).join(', ')}) SELECT ${cols.map((c) => `s.${q(c)}`).join(', ')} FROM jsonb_populate_recordset(NULL::${q(name)}, $1::jsonb) s`;
        const json = data.get(name)!;
        const selfRefs = fks.filter((f) => f.table === name && f.ref === name);
        if (!selfRefs.length) {
          const n = await tx.$executeRawUnsafe(into, json);
          if (n !== info.rows) throw badBackup('The backup file is damaged.');
          total += n;
          continue;
        }
        // rows that point at other rows of the same table (a copy, a reversal) go in after them
        const pk = await primaryKey(tx, name);
        const notYet = `NOT EXISTS (SELECT 1 FROM ${q(name)} x WHERE ${pk.map((c) => `x.${q(c)} = s.${q(c)}`).join(' AND ')})`;
        const parentIn = selfRefs
          .map((f) => `(${f.cols.map((c) => `s.${q(c)} IS NULL`).join(' OR ')} OR EXISTS (SELECT 1 FROM ${q(name)} p WHERE ${f.cols.map((c, i) => `p.${q(f.refCols[i])} = s.${q(c)}`).join(' AND ')}))`)
          .join(' AND ');
        let done = 0;
        while (done < info.rows) {
          const n = await tx.$executeRawUnsafe(`${into} WHERE ${notYet} AND ${parentIn}`, json);
          if (n === 0) throw badBackup('The backup file is damaged.');
          done += n;
        }
        total += done;
      }

      // numbered ids carry on after the restored ones
      const serials = await tx.$queryRaw<{ t: string; c: string }[]>`
        SELECT table_name AS t, column_name AS c FROM information_schema.columns
        WHERE table_schema = 'public' AND column_default LIKE 'nextval(%'`;
      for (const { t, c } of serials) {
        if (!tables.has(t)) continue;
        await tx.$queryRawUnsafe(`SELECT setval(pg_get_serial_sequence('${q(t)}', '${c}'), COALESCE(MAX(${q(c)}), 0) + 1, false) FROM ${q(t)}`);
      }

      // everyone signs in again, with the passwords they had at the time of the backup
      await tx.userSession.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } });
      // emails that were waiting then may have gone out since: never send them twice
      await tx.emailOutbox.updateMany({
        where: { status: { in: ['queued', 'sending'] } },
        data: { status: 'failed', lastError: 'Not sent: the system was restored from a backup made before it went out.' },
      });

      const ay = await tx.academicYear.findFirst({ where: { isCurrent: true } });
      await writeAudit(tx, {
        ayId: ay?.id ?? null,
        actor,
        action: 'restore',
        entityType: 'backup',
        after: { backup: backupLabel(header.createdAt), madeBy: header.createdByName, kind: header.kind, records: total },
        req,
      });
      return { records: total };
    },
    { timeout: 300_000, maxWait: 15_000 },
  );
  invalidateSecurityCache();
  return { ...restored, backupCreatedAt: header.createdAt };
}

/** Makes the day's automatic backup, unless one was made in the last 20 hours. */
export async function runScheduledBackup(now = new Date()) {
  const last = await prisma.systemBackup.findFirst({ where: { kind: 'automatic' }, orderBy: { createdAt: 'desc' } });
  if (last && now.getTime() - last.createdAt.getTime() < DAILY_GAP_MS) return { created: false };
  const backup = await createBackup({ kind: 'automatic', actor: SYSTEM_ACTOR });
  return { created: true, id: backup.id };
}

/** While the API runs as a server (not on Vercel, which calls /api/cron/backup daily). */
export function startBackupWorker(everyMs = 60 * 60_000) {
  if (isTest) return undefined;
  const run = () => runScheduledBackup().catch((err) => console.error('[backup] automatic backup failed', err));
  const first = setTimeout(run, 60_000);
  first.unref();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return timer;
}
