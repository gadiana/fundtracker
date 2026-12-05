import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import multer from 'multer';
import type { Prisma, StoredFile } from '@prisma/client';
import { MAX_UPLOAD_BYTES } from '@sft/shared';
import type { Actor } from './audit';
import { sha256 } from './crypto';
import { badRequest, HttpError } from './http';
import { storage } from './storage';

interface FileKind {
  mime: string;
  ext: string;
  label: string;
  matches: (b: Buffer) => boolean;
}

/** Types are decided by the file's first bytes, never by its name or the browser's claim. */
const FILE_KINDS: FileKind[] = [
  {
    mime: 'image/png',
    ext: 'png',
    label: 'PNG',
    matches: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  { mime: 'image/jpeg', ext: 'jpg', label: 'JPEG', matches: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'image/webp',
    ext: 'webp',
    label: 'WebP',
    matches: (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  },
  { mime: 'application/pdf', ext: 'pdf', label: 'PDF', matches: (b) => b.length > 5 && b.subarray(0, 5).toString('latin1') === '%PDF-' },
];

export const sniffFileKind = (buffer: Buffer) => FILE_KINDS.find((k) => k.matches(buffer)) ?? null;

const labelsFor = (mimes: readonly string[]) =>
  FILE_KINDS.filter((k) => mimes.includes(k.mime))
    .map((k) => k.label)
    .join(', ');

/**
 * Keeps only a harmless display name; the stored file always gets a random name. Letters of any
 * language stay ("Peñafrancia OR.png"); symbols, quotes and control characters become "_".
 */
export function displayName(original: string) {
  const name = basename(original.normalize('NFC').replace(/\\/g, '/'))
    .replace(/[^\p{L}\p{M}\p{N}_.\- ()]/gu, '_')
    .trim();
  return (name || 'file').slice(-200);
}

/** A Content-Disposition value safe for any name: a plain-ASCII fallback plus the UTF-8 name. */
function dispositionFor(name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** Reads one multipart file field ("file") into memory, enforcing the size limit. */
export function receiveFile(req: Request, res: Response, maxBytes: number): Promise<Express.Multer.File> {
  const limit = Math.min(maxBytes, MAX_UPLOAD_BYTES);
  // browsers send file names as UTF-8; multer would read them as Latin-1 and garble "ñ"
  // (multer 2 has the option; its type definitions don't list it yet)
  const options: multer.Options & { defParamCharset: string } = { storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: limit, files: 1, fields: 5 } };
  const upload = multer(options).single('file');
  return new Promise((resolvePromise, reject) => {
    upload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          reject(new HttpError(413, 'FILE_TOO_LARGE', `The file is too large. The limit is ${(limit / 1024 / 1024).toFixed(1)} MB.`));
        } else reject(badRequest('UPLOAD_ERROR', 'The upload could not be read.'));
        return;
      }
      if (err) return reject(err);
      if (!req.file) return reject(badRequest('NO_FILE', 'Choose a file to upload.'));
      resolvePromise(req.file);
    });
  });
}

interface SaveOptions {
  academicYearId: string;
  file: Express.Multer.File;
  allowedMimes: readonly string[];
  actor: Actor;
}

type FileClient = Pick<Prisma.TransactionClient, 'storedFile'>;

function checkKind(buffer: Buffer, allowedMimes: readonly string[]) {
  const kind = sniffFileKind(buffer);
  if (!kind || !allowedMimes.includes(kind.mime)) {
    throw badRequest('FILE_TYPE', `That file type isn't allowed. Allowed: ${labelsFor(allowedMimes)}.`);
  }
  return kind;
}

/** Where a new upload of the AY goes: a random name, so names never collide or leak. */
export const newUploadKey = (academicYearId: string, ext?: string) =>
  `${academicYearId}/${new Date().getUTCFullYear()}/${randomUUID()}${ext ? `.${ext}` : ''}`;

/** Checks the real file type, writes it under a random name and records it. */
export async function saveUpload(db: FileClient, { academicYearId, file, allowedMimes, actor }: SaveOptions): Promise<StoredFile> {
  const kind = checkKind(file.buffer, allowedMimes);
  const key = newUploadKey(academicYearId, kind.ext);
  await storage.put(key, file.buffer);
  return db.storedFile.create({
    data: {
      academicYearId,
      storageDriver: storage.driver,
      storageKey: key,
      originalName: displayName(file.originalname),
      mimeType: kind.mime,
      sizeBytes: file.size,
      sha256: sha256(file.buffer),
      uploadedById: actor.id,
      uploadedByName: actor.name,
    },
  });
}

interface DirectUpload {
  academicYearId: string;
  key: string;
  name: string;
  maxBytes: number;
  allowedMimes: readonly string[];
  actor: Actor;
}

/**
 * Records a file the browser uploaded straight to storage, with the same checks as an upload
 * through the API. A file that fails them is deleted again.
 */
export async function finishDirectUpload(db: FileClient, { academicYearId, key, name, maxBytes, allowedMimes, actor }: DirectUpload): Promise<StoredFile> {
  const already = await db.storedFile.findFirst({ where: { storageKey: key, storageDriver: storage.driver } });
  if (already) {
    if (already.academicYearId !== academicYearId || already.uploadedById !== actor.id) throw badRequest('UPLOAD_ERROR', 'The upload could not be read.');
    return already;
  }
  let data: Buffer;
  try {
    data = await storage.get(key);
  } catch {
    throw badRequest('NO_FILE', 'The upload did not arrive. Please try again.');
  }
  try {
    if (data.length > maxBytes) throw new HttpError(413, 'FILE_TOO_LARGE', `The file is too large. The limit is ${(maxBytes / 1024 / 1024).toFixed(1)} MB.`);
    if (data.length === 0) throw badRequest('NO_FILE', 'Choose a file to upload.');
    const kind = checkKind(data, allowedMimes);
    return await db.storedFile.create({
      data: {
        academicYearId,
        storageDriver: storage.driver,
        storageKey: key,
        originalName: displayName(name),
        mimeType: kind.mime,
        sizeBytes: data.length,
        sha256: sha256(data),
        uploadedById: actor.id,
        uploadedByName: actor.name,
      },
    });
  } catch (err) {
    await storage.discard?.(key).catch(() => undefined);
    throw err;
  }
}

/** Sends a stored file with headers that stop browsers from running anything in it. */
export async function sendStoredFile(res: Response, file: StoredFile, { publicCache = false } = {}) {
  // streamed, so a large file never sits in memory (and stays under hosts' response caps)
  const body = await storage.open(file.storageKey);
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(file.sizeBytes),
    'Content-Disposition': dispositionFor(file.originalName),
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    'Cache-Control': publicCache ? 'public, max-age=300' : 'private, max-age=300',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  await pipeline(body, res);
}
