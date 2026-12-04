/**
 * Sample transactions for the seeded AY 2026-2027: payments (one of them voided), and fund requests
 * in every stage, from pending to cleared, with their liquidations and settlements.
 *
 * They are made through the API itself, as the AY's adviser, so they pass the same checks and
 * leave the same receipts, balances, notifications and activity log as when done in the app.
 * Run it after `npm run db:seed` and after the adviser has signed up. Running it again finishes what
 * an interrupted run left and adds nothing twice; it does nothing in an AY that has payments or
 * fund requests of its own.
 *
 * No email is sent: the mail server is switched off for this run, and the emails it would have
 * sent are not kept.
 */
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

process.env.SMTP_HOST = '';
// run from a build server, every query may cross an ocean: give transactions time
process.env.DB_TRANSACTION_TIMEOUT_MS ||= '60000';

const { createApp } = await import('../src/app');
const { prisma } = await import('../src/db');
const { COOKIES, signAccessToken } = await import('../src/lib/session');

const AY_START_YEAR = 2026;

/** The same key for the same sample payment on every run, so a second run finds it instead of paying twice. */
function sampleKey(ayId: string, label: string) {
  const h = createHash('sha256').update(`sample-payment:${ayId}:${label}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** [label, student number, amount in centavos, notes]; 'wrong' is voided after it is posted. */
const PAYMENTS: [string, string, number, string?][] = [
  ...['1001', '1003', '1004', '1005', '1008', '1009', '1010'].map((n): [string, string, number] => [n, n, 95_000]),
  ['1011', '1011', 50_000, 'Will pay the rest next week'],
  ['1012', '1012', 30_000],
  ['wrong', '1007', 95_000],
  ['1006', '1006', 95_000, 'Paid by the parent'],
  ['1007', '1007', 60_000],
];

const PURPOSES = {
  assembly: 'Snacks and water for the general assembly',
  palaro: 'Tarpaulin and banners for the Palaro',
  books: 'Down payment for the yearbook print run',
  party: 'Decorations for the Christmas party',
  jackets: 'Jackets for the officers',
};

/** A one-page PDF with a bold title and some lines, standing in for a scanned document. */
function samplePdf(title: string, lines: string[]) {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const text = [
    `BT /F2 16 Tf 72 720 Td (${esc(title)}) Tj ET`,
    ...lines.map((l, i) => `BT /F1 11 Tf 72 ${690 - i * 18} Td (${esc(l)}) Tj ET`),
    'BT /F1 9 Tf 72 72 Td (Sample document) Tj ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    `<< /Length ${Buffer.byteLength(text, 'latin1')} >>\nstream\n${text}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** Today in Philippine time, yyyy-mm-dd. */
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const useAt = (days: number) => new Date(`${today}T12:00:00+08:00`).getTime() + days * 86_400_000;

async function main() {
  const ay = await prisma.academicYear.findUnique({ where: { startYear: AY_START_YEAR } });
  if (!ay) return console.info('Sample transactions skipped: run the seed first.');
  if (ay.status !== 'open') return console.info(`Sample transactions skipped: AY ${ay.label} is closed.`);
  const adviser = await prisma.userAyRole.findFirst({ where: { academicYearId: ay.id, role: 'adviser', status: 'active' } });
  if (!adviser) return console.info(`Sample transactions skipped: AY ${ay.label} has no adviser yet. Sign up first, then run this again.`);

  // Payments without one of the sample keys are the AY's own, unless they are exactly the start of
  // the sample list, made by the adviser (an earlier version of this script used random keys).
  const keys = PAYMENTS.map(([label]) => sampleKey(ay.id, label));
  const others = await prisma.payment.findMany({
    where: { academicYearId: ay.id, idempotencyKey: { notIn: keys } },
    orderBy: { createdAt: 'asc' },
    select: { studentNumberSnapshot: true, amount: true, processedById: true, status: true },
  });
  const earlierRun = others.every(
    (p, i) => PAYMENTS[i]?.[0] !== 'wrong' && p.studentNumberSnapshot === PAYMENTS[i]?.[1] && Number(p.amount) === PAYMENTS[i]?.[2] && p.processedById === adviser.userId && p.status === 'posted',
  );
  const ownRequests = await prisma.fundRequest.count({ where: { academicYearId: ay.id, purpose: { notIn: Object.values(PURPOSES) } } });
  if (!earlierRun || ownRequests) return console.info(`Sample transactions skipped: AY ${ay.label} already has payments or fund requests of its own.`);
  const alreadyPaid = others.length;
  // a short session of the adviser's own, removed again at the end
  const session = await prisma.userSession.create({
    data: { userId: adviser.userId, refreshTokenHash: randomBytes(32).toString('hex'), userAgent: 'Sample data', expiresAt: new Date(Date.now() + 15 * 60_000) },
  });
  const startedAt = new Date();
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const csrf = randomBytes(24).toString('base64url');
  const headers = {
    cookie: `${COOKIES.access}=${signAccessToken({ userId: adviser.userId, sessionId: session.id })}; ${COOKIES.csrf}=${csrf}`,
    'X-CSRF-Token': csrf,
    'X-AY-Id': ay.id,
  };

  async function call<T = Record<string, unknown>>(method: string, path: string, body?: object | FormData): Promise<T> {
    const isForm = body instanceof FormData;
    const res = await fetch(`${base}${path}`, {
      method,
      headers: isForm ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${JSON.stringify(data)}`);
    return data as T;
  }

  const upload = async (name: string, title: string, lines: string[]) => {
    const form = new FormData();
    form.append('file', new Blob([samplePdf(title, lines)], { type: 'application/pdf' }), name);
    return (await call<{ id: string }>('POST', '/uploads', form)).id;
  };

  try {
    const students = await prisma.student.findMany({ where: { academicYearId: ay.id }, orderBy: { studentNumber: 'asc' } });
    const byNumber = (n: string) => students.find((s) => s.studentNumber === n)!;
    const funds = await prisma.fund.findMany({ where: { academicYearId: ay.id } });
    const fund = (name: string) => funds.find((f) => f.name === name)!.id;

    // payments: amounts in centavos, applied to the funds in their priority order
    // (one already made by an earlier run is returned, not paid again)
    for (const [label, n, amount, notes] of PAYMENTS.slice(alreadyPaid)) {
      const { receipt } = await call<{ receipt: { id: string } }>('POST', '/payments', { idempotencyKey: sampleKey(ay.id, label), studentId: byNumber(n).id, amount, notes });
      if (label === 'wrong' && (await prisma.payment.findUniqueOrThrow({ where: { id: receipt.id } })).status !== 'voided') {
        await call('POST', `/payments/${receipt.id}/void`, { reason: 'Posted to the wrong student; the payment was from Carlo Bautista.' });
      }
    }
    // each request is made whole or, when an earlier run made it, left alone
    const made = new Set((await prisma.fundRequest.findMany({ where: { academicYearId: ay.id }, select: { purpose: true } })).map((r) => r.purpose));

    const file = (fundName: string, amount: number, purpose: string, days: number, letter: string[]) =>
      upload('Request letter.pdf', 'Request for Funds', [purpose, ...letter]).then((doc) =>
        call<{ id: string; requestNo: string }>('POST', '/fund-requests', { fundId: fund(fundName), amount, purpose, useAt: new Date(useAt(days)).toISOString(), attachmentIds: [doc] }),
      );
    const latestLiquidation = async (requestId: string) => (await prisma.liquidationReceipt.findFirstOrThrow({ where: { fundRequestId: requestId }, orderBy: { version: 'desc' } })).id;
    const receipt = async (usedFor: string, payee: string, receiptNo: string, items: [string, number, number][]) => ({
      usedFor,
      payee,
      receiptNo,
      receiptDate: today,
      items: items.map(([description, quantity, unitCost]) => ({ description, quantity, unitCost })),
      attachmentIds: [await upload(`OR ${receiptNo}.pdf`, `Official Receipt No. ${receiptNo}`, [payee, ...items.map(([d, q, c]) => `${q} x ${d} @ PHP ${(c / 100).toFixed(2)}`)])],
    });

    // 1. cleared: approved, cash released, liquidated with change, and the change returned
    if (!made.has(PURPOSES.assembly)) {
      const r = await file('Student Fee', 150_000, PURPOSES.assembly, 0, ['Attendees: about 120 students', 'Venue: CICS Function Hall']);
      await call('POST', `/fund-requests/${r.id}/approve`);
      await call('POST', `/fund-requests/${r.id}/release`, { method: 'cash', reference: 'CV-0001', note: 'Cash voucher signed by the requestor.' });
      await call('POST', `/fund-requests/${r.id}/liquidations`, {
        receipts: [
          await receipt('Snacks', 'Mang Inasal Catering', '004512', [['Packed snacks', 120, 1_100]]),
          await receipt('Drinking water', 'Aqua Haus Refilling Station', '118230', [['5-gallon water', 6, 1_000], ['Paper cups (pack of 50)', 3, 2_000]]),
        ],
        remarks: 'The change of PHP 60.00 was returned to the treasurer.',
      });
      await call('POST', `/fund-requests/${r.id}/liquidations/${await latestLiquidation(r.id)}/approve`, {});
      await call('POST', `/fund-requests/${r.id}/settle`, { note: 'Change of PHP 60.00 received.' });
    }

    // 2. spent more than approved: the fund reimburses the requestor (left for the treasurer to pay)
    if (!made.has(PURPOSES.palaro)) {
      const r = await file('Palaro', 60_000, PURPOSES.palaro, 0, ['One 4 x 8 ft tarpaulin and two banners']);
      await call('POST', `/fund-requests/${r.id}/approve`);
      await call('POST', `/fund-requests/${r.id}/release`, { method: 'gcash', reference: '1009 552 7781' });
      await call('POST', `/fund-requests/${r.id}/liquidations`, {
        receipts: [await receipt('Printing', 'PrintHub Zamboanga', '20931', [['Tarpaulin 4 x 8 ft', 1, 48_000], ['Banner 2 x 6 ft', 2, 8_500]])],
      });
      await call('POST', `/fund-requests/${r.id}/liquidations/${await latestLiquidation(r.id)}/approve`, { overAmount: 'reimburse' });
    }

    // 3. approved, waiting for the treasurer to release the cash
    if (!made.has(PURPOSES.books)) {
      const r = await file('Books', 100_000, PURPOSES.books, 7, ['Printer: ZC Press', 'Balance due on delivery']);
      await call('POST', `/fund-requests/${r.id}/approve`);
    }

    // 4. still waiting for approval
    if (!made.has(PURPOSES.party)) await file('Student Fee', 80_000, PURPOSES.party, 10, ['Lights, garlands and table covers']);

    // 5. rejected
    if (!made.has(PURPOSES.jackets)) {
      const r = await file('Student Fee', 200_000, PURPOSES.jackets, 14, ['15 pieces, with the CICS logo']);
      await call('POST', `/fund-requests/${r.id}/reject`, { comment: 'Not covered by the Student Fee. Please use personal funds.' });
    }

    console.info(`Sample transactions added to AY ${ay.label}: 12 payments (1 voided) and 5 fund requests.`);
  } finally {
    server.close();
    await prisma.userSession.delete({ where: { id: session.id } }).catch(() => undefined);
    // the emails this run would have sent; none were delivered
    await prisma.emailOutbox.deleteMany({ where: { createdAt: { gte: startedAt }, status: 'failed', lastError: { startsWith: 'Not delivered' } } });
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
