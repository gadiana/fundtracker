import { Router, type Request, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../../db';
import { actorFrom, writeAudit } from '../../lib/audit';
import { backupFile, backupJson, backupLabel, createBackup, deleteBackup, KEEP_AUTOMATIC, MAX_BACKUP_BYTES, readBackup, restoreBackup } from '../../lib/backup';
import { verifyPassword } from '../../lib/crypto';
import { badRequest, forbidden, HttpError, notFound, unauthorized, uuidParam } from '../../lib/http';
import { clearAuthCookies } from '../../lib/session';
import { getCurrentAy, twoFactorModeFor } from '../../lib/settings';
import { requireAuth } from '../../middleware/auth';
import { loginLimiter } from '../../middleware/rate-limit';

/**
 * Backup and recovery. A backup holds every school year, so only an adviser of the current
 * school year may make, download, delete or restore one, whatever year they are looking at.
 */
export const backupsRouter = Router();

const requireSystemAdviser: RequestHandler = async (req, _res, next) => {
  const ay = await getCurrentAy();
  const membership = ay
    ? await prisma.userAyRole.findUnique({ where: { academicYearId_userId: { academicYearId: ay.id, userId: req.user!.id } }, include: { designation: true } })
    : null;
  if (!ay || membership?.status !== 'active' || membership.role !== 'adviser') {
    throw forbidden('Only an adviser of the current school year can manage backups.');
  }
  if (!req.user!.totpEnabled && (await twoFactorModeFor(ay.id)) === 'required') {
    throw forbidden(`AY ${ay.label} requires two-factor sign-in. Set it up in your profile to continue.`, 'TWO_FACTOR_SETUP_REQUIRED');
  }
  req.backupCtx = { ayId: ay.id, actor: actorFrom(req.user!, membership) };
  next();
};

backupsRouter.use(requireAuth, requireSystemAdviser);

const ctx = (req: Request) => req.backupCtx!;

backupsRouter.get('/', async (_req, res) => {
  const items = await prisma.systemBackup.findMany({ orderBy: { createdAt: 'desc' } });
  res.json({ items: items.map(backupJson), keepAutomatic: KEEP_AUTOMATIC, maxUploadBytes: MAX_BACKUP_BYTES });
});

const createSchema = z.object({ note: z.string().trim().max(200).optional() });

backupsRouter.post('/', async (req, res) => {
  const { note } = createSchema.parse(req.body ?? {});
  const backup = await createBackup({ kind: 'manual', note, ...ctx(req), req });
  res.status(201).json(backupJson(backup));
});

async function loadBackup(req: Request) {
  const backup = await prisma.systemBackup.findUnique({ where: { id: uuidParam(req.params.id) } });
  if (!backup) throw notFound('Backup not found.');
  return backup;
}

const fileName = (at: Date) => `fundtracker-backup-${at.toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-')}.sftbak`;

backupsRouter.get('/:id/download', async (req, res) => {
  const backup = await loadBackup(req);
  const file = await backupFile(backup);
  const { ayId, actor } = ctx(req);
  await writeAudit(prisma, { ayId, actor, action: 'download', entityType: 'backup', entityId: backup.id, after: { backup: backupLabel(backup.createdAt) }, req });
  res.set({
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(file.length),
    'Content-Disposition': `attachment; filename="${fileName(backup.createdAt)}"`,
    'Cache-Control': 'no-store',
  });
  res.end(file);
});

backupsRouter.delete('/:id', async (req, res) => {
  const backup = await loadBackup(req);
  await deleteBackup(backup);
  const { ayId, actor } = ctx(req);
  await writeAudit(prisma, { ayId, actor, action: 'delete', entityType: 'backup', entityId: backup.id, before: { backup: backupLabel(backup.createdAt) }, req });
  res.status(204).end();
});

/*
 * Restoring replaces every record of every school year, so it asks for the adviser's password and
 * for the word RESTORE typed out, and first makes a backup of the data as it is now.
 */
const confirmSchema = z.object({
  password: z.string().min(1, 'Enter your password.').max(200),
  confirm: z.string().refine((v) => v.trim().toUpperCase() === 'RESTORE', 'Type RESTORE to confirm.'),
});

async function checkPassword(req: Request, password: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (!(await verifyPassword(user.passwordHash, password))) throw unauthorized('WRONG_PASSWORD', 'That password is not correct.');
}

async function restoreFrom(req: Request, file: Buffer) {
  // check the file before anything else happens
  readBackup(file);
  const { actor, ayId } = ctx(req);
  const safety = await createBackup({ kind: 'before_restore', actor, ayId, note: 'Made automatically before a restore' });
  const result = await restoreBackup(file, { actor, req });
  return { ...result, safetyBackupId: safety.id };
}

backupsRouter.post('/:id/restore', loginLimiter, async (req, res) => {
  const { password } = confirmSchema.parse(req.body);
  await checkPassword(req, password);
  const backup = await loadBackup(req);
  const result = await restoreFrom(req, await backupFile(backup));
  clearAuthCookies(res);
  res.json(result);
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BACKUP_BYTES, files: 1, fields: 3 } }).single('file');

backupsRouter.post('/restore-file', loginLimiter, async (req, res) => {
  await new Promise<void>((resolve, reject) =>
    upload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        reject(new HttpError(413, 'FILE_TOO_LARGE', `The backup file is too large. The limit is ${MAX_BACKUP_BYTES / 1024 / 1024} MB.`));
      } else if (err) reject(badRequest('UPLOAD_ERROR', 'The backup file could not be read. Please try again.'));
      else resolve();
    }),
  );
  const { password } = confirmSchema.parse(req.body);
  if (!req.file) throw badRequest('NO_FILE', 'Choose a backup file.');
  await checkPassword(req, password);
  const result = await restoreFrom(req, req.file.buffer);
  clearAuthCookies(res);
  res.json(result);
});
