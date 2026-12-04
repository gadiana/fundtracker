import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AcademicYear } from '@prisma/client';
import { prisma } from '../src/db';
import { storage } from '../src/lib/storage';
import { createAy, expectStatus, pngBuffer, registerAndLogin, resetDb, type Client } from './helpers';

/**
 * Direct uploads (Vercel): the browser gets a one-file token, puts the file straight into storage,
 * then the API checks and records it. Here the local storage stands in for the Blob store, and
 * the test writes the file where the browser would have.
 */
let ay: AcademicYear;
let adviser: Client;

const directStorage = storage as typeof storage & { uploadToken?: (key: string, maxBytes: number) => Promise<string> };

beforeEach(async () => {
  await resetDb();
  ay = (await createAy(2026)).ay;
  adviser = await registerAndLogin('adviser@test.ph');
  adviser.ayId = ay.id;
});

afterEach(() => {
  delete directStorage.uploadToken;
});

async function start(client: Client, name = 'receipt.png', size = 2048) {
  return expectStatus(await client.post('/uploads/direct', { name, size }), 200).body as { direct: true; pathname: string; token: string; ticket: string };
}

describe('direct uploads', () => {
  it('are not offered when files are stored on the server itself', async () => {
    expect(expectStatus(await adviser.post('/uploads/direct', { name: 'a.png', size: 10 }), 200).body).toEqual({ direct: false });
  });

  describe('with a storage that takes them', () => {
    beforeEach(() => {
      directStorage.uploadToken = async (key) => `token-for-${key}`;
    });

    it('records a checked file under a fresh key of the AY', async () => {
      const s = await start(adviser);
      expect(s.direct).toBe(true);
      expect(s.pathname.startsWith(`${ay.id}/`)).toBe(true);
      expect(s.token).toBe(`token-for-${s.pathname}`);

      await storage.put(s.pathname, pngBuffer());
      const done = expectStatus(await adviser.post('/uploads/direct/finish', { ticket: s.ticket }), 201).body;
      expect(done).toMatchObject({ name: 'receipt.png', mimeType: 'image/png', sizeBytes: 2048 });
      const row = await prisma.storedFile.findUniqueOrThrow({ where: { id: done.id } });
      expect(row).toMatchObject({ storageKey: s.pathname, academicYearId: ay.id });

      // finishing twice gives the same file, not a second record
      expect(expectStatus(await adviser.post('/uploads/direct/finish', { ticket: s.ticket }), 201).body.id).toBe(done.id);
      // and it opens like any upload
      const opened = expectStatus(await adviser.get(`/files/${done.id}`), 200);
      expect(opened.headers['content-type']).toBe('image/png');
      expect(Buffer.compare(opened.body as Buffer, pngBuffer())).toBe(0);
    });

    it('turns down a file of a type the AY does not allow', async () => {
      const s = await start(adviser, 'notes.txt');
      await storage.put(s.pathname, Buffer.from('just some text'));
      expect(expectStatus(await adviser.post('/uploads/direct/finish', { ticket: s.ticket }), 400).body.error.code).toBe('FILE_TYPE');
      expect(await prisma.storedFile.count()).toBe(0);
    });

    it('turns down a file larger than the limit, before and after the upload', async () => {
      await prisma.aySetting.update({ where: { academicYearId: ay.id }, data: { uploadMaxBytes: 102_400 } });
      expectStatus(await adviser.post('/uploads/direct', { name: 'big.png', size: 200_000 }), 413);
      // the browser said it was small, but it wasn't
      const s = await start(adviser, 'big.png', 100);
      await storage.put(s.pathname, pngBuffer(200_000));
      expectStatus(await adviser.post('/uploads/direct/finish', { ticket: s.ticket }), 413);
      expect(await prisma.storedFile.count()).toBe(0);
    });

    it('needs the file to have arrived', async () => {
      const s = await start(adviser);
      expect(expectStatus(await adviser.post('/uploads/direct/finish', { ticket: s.ticket }), 400).body.error.code).toBe('NO_FILE');
    });

    it('only takes an untouched ticket from the person it was given to', async () => {
      const s = await start(adviser);
      await storage.put(s.pathname, pngBuffer());
      const [payload, mac] = s.ticket.split('.') as [string, string];
      const forged = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      forged.k = `${ay.id}/2026/someone-elses-file.png`;
      const tampered = `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${mac}`;
      expectStatus(await adviser.post('/uploads/direct/finish', { ticket: tampered }), 400);
      expectStatus(await adviser.post('/uploads/direct/finish', { ticket: 'garbage' }), 400);

      const other = await registerAndLogin('other@test.ph', ay.id);
      const pending = (await adviser.get('/members?status=pending')).body.items[0];
      const president = await prisma.designation.findFirstOrThrow({ where: { academicYearId: ay.id, name: 'President' } });
      expectStatus(await adviser.post(`/members/${pending.id}/approve`, { designationId: president.id }), 200);
      expectStatus(await other.post('/uploads/direct/finish', { ticket: s.ticket }), 400);
      expect(await prisma.storedFile.count()).toBe(0);
    });
  });
});
