import { createHmac } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import type { StoredFile } from '@prisma/client';
import { MAX_UPLOAD_BYTES } from '@sft/shared';
import { config } from '../../config';
import { prisma } from '../../db';
import { safeEqual } from '../../lib/crypto';
import { canSeeConfidential, canSeeIncome } from '../../lib/confidential';
import { badRequest, forbidden, HttpError, notFound, uuidParam } from '../../lib/http';
import { storage } from '../../lib/storage';
import { finishDirectUpload, newUploadKey, receiveFile, saveUpload, sendStoredFile } from '../../lib/uploads';
import { requireAuth } from '../../middleware/auth';
import { ayContext, ctxOf, requireMember, requireOpenAy } from '../../middleware/ay';
import { canViewRequest } from '../fund-requests/service';

/**
 * Uploaded files of the selected AY.
 * - An attachment can be opened by whoever may see its fund request (requestor, approvers,
 *   adviser), and never by people who may not see a confidential fund.
 * - A file not attached to anything yet can only be opened by the person who uploaded it.
 */
export const filesRouter = Router();
filesRouter.use(requireAuth, ayContext, requireMember);

async function assertCanView(req: Request, file: StoredFile) {
  const { ay, perms } = ctxOf(req);
  const userId = req.user!.id;
  const links = await prisma.attachment.findMany({
    where: { fileId: file.id },
    include: { fundRequest: { include: { fund: true } }, liquidationReceipt: { include: { fundRequest: { include: { fund: true } } } } },
  });
  const proofOf = await prisma.liquidationReceipt.findFirst({ where: { settlementFileId: file.id }, include: { fundRequest: { include: { fund: true } } } });
  if (proofOf && (await canViewRequest(ay.id, { userId, perms }, proofOf.fundRequest))) return;
  const releaseOf = await prisma.fundRequest.findFirst({ where: { releaseFileId: file.id }, include: { fund: true } });
  if (releaseOf && (await canViewRequest(ay.id, { userId, perms }, releaseOf))) return;
  // a receipt or deed for other income: whoever may see the income list (and that fund)
  const incomeOf = await prisma.otherIncome.findFirst({ where: { fileId: file.id } });
  if (incomeOf) {
    const fund = await prisma.fund.findUnique({ where: { id: incomeOf.fundId } });
    const confidential = fund?.isConfidential || incomeOf.isConfidential;
    if (canSeeIncome(perms) && (!confidential || canSeeConfidential(perms))) return;
    throw notFound('File not found.');
  }
  if (links.length === 0 && !proofOf && !releaseOf) {
    const isLogo = await prisma.aySetting.count({ where: { academicYearId: ay.id, OR: [{ logoFileId: file.id }, { receiptLogoFileId: file.id }] } });
    if (isLogo || file.uploadedById === userId) return;
    throw notFound('File not found.');
  }
  for (const link of links) {
    const request = link.fundRequest ?? link.liquidationReceipt?.fundRequest;
    if (request && (await canViewRequest(ay.id, { userId, perms }, request))) return;
  }
  throw notFound('File not found.');
}

filesRouter.get('/:id', async (req, res) => {
  const { db } = ctxOf(req);
  const file = await db.storedFile.findUnique({ where: { id: uuidParam(req.params.id) } });
  if (!file) throw notFound('File not found.');
  await assertCanView(req, file);
  await sendStoredFile(res, file);
});

/** Upload one attachment (photo or PDF of a document or receipt). Attach it when submitting the request. */
export const uploadsRouter = Router();
uploadsRouter.use(requireAuth, ayContext, requireMember, requireOpenAy);

function assertCanUpload(perms: readonly string[]) {
  if (!perms.includes('file_requests') && !perms.includes('manage') && !perms.includes('collect')) throw forbidden('Your position cannot upload request documents.');
}

/** The AY's upload rules: which file types, and how large. */
async function uploadRules(academicYearId: string) {
  const settings = await prisma.aySetting.findUnique({ where: { academicYearId } });
  const allowed = (Array.isArray(settings?.uploadAllowedMime) ? settings.uploadAllowedMime : ['image/jpeg', 'image/png', 'application/pdf']) as string[];
  return { allowed, maxBytes: Math.min(settings?.uploadMaxBytes ?? 10 * 1024 * 1024, MAX_UPLOAD_BYTES) };
}

const toJson = (stored: StoredFile) => ({ id: stored.id, name: stored.originalName, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes, url: `/api/files/${stored.id}` });

uploadsRouter.post('/', async (req, res) => {
  const { ay, actor, perms } = ctxOf(req);
  assertCanUpload(perms);
  const { allowed, maxBytes } = await uploadRules(ay.id);
  const file = await receiveFile(req, res, maxBytes);
  const stored = await saveUpload(prisma, { academicYearId: ay.id, file, allowedMimes: allowed, actor });
  res.status(201).json(toJson(stored));
});

/*
 * Direct uploads, for hosts that cap request sizes (Vercel: 4.5 MB). The browser asks for a
 * one-file token, sends the file straight to storage, then hands back the signed ticket so the
 * file is checked and recorded exactly like one sent through POST /.
 */
const TICKET_TTL_MS = 30 * 60_000;
const directStartSchema = z.object({ name: z.string().trim().min(1).max(255), size: z.number().int().positive() });
const directFinishSchema = z.object({ ticket: z.string().min(1).max(2000) });
const ticketSchema = z.object({ k: z.string(), a: z.string(), u: z.string(), n: z.string(), e: z.number() });

const sign = (payload: string) => createHmac('sha256', config.JWT_SECRET).update(`upload-ticket:${payload}`).digest('base64url');

uploadsRouter.post('/direct', async (req, res) => {
  const { ay, perms } = ctxOf(req);
  assertCanUpload(perms);
  // stored locally there is no size cap to get around: the browser uses POST / instead
  if (!storage.uploadToken) return void res.json({ direct: false });
  const { name, size } = directStartSchema.parse(req.body);
  const { maxBytes } = await uploadRules(ay.id);
  if (size > maxBytes) throw new HttpError(413, 'FILE_TOO_LARGE', `The file is too large. The limit is ${(maxBytes / 1024 / 1024).toFixed(1)} MB.`);
  const key = newUploadKey(ay.id);
  const token = await storage.uploadToken(key, maxBytes);
  const payload = Buffer.from(JSON.stringify({ k: key, a: ay.id, u: req.user!.id, n: name, e: Date.now() + TICKET_TTL_MS })).toString('base64url');
  res.json({ direct: true, pathname: key, token, ticket: `${payload}.${sign(payload)}` });
});

uploadsRouter.post('/direct/finish', async (req, res) => {
  const { ay, actor, perms } = ctxOf(req);
  assertCanUpload(perms);
  const { ticket } = directFinishSchema.parse(req.body);
  const [payload = '', mac = ''] = ticket.split('.');
  // signed by us, so the JSON is ours; anything else is turned down before it's read
  const parsed = safeEqual(mac, sign(payload)) ? ticketSchema.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))) : null;
  const t = parsed?.success ? parsed.data : null;
  if (!t || t.a !== ay.id || t.u !== req.user!.id || t.e < Date.now()) throw badRequest('UPLOAD_ERROR', 'The upload expired or could not be read. Please upload the file again.');
  const { allowed, maxBytes } = await uploadRules(ay.id);
  const stored = await finishDirectUpload(prisma, { academicYearId: ay.id, key: t.k, name: t.n, maxBytes, allowedMimes: allowed, actor });
  res.status(201).json(toJson(stored));
});
