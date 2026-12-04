import type { IncomingMessage, ServerResponse } from 'node:http';
import { waitUntil } from '@vercel/functions';
import { createApp } from './app';
import { productionWarnings } from './config';
import { applyBranding } from './lib/branding';
import { retryDueEmails } from './lib/mailer';

/**
 * The API as a Vercel Function. There is no long-running server there, so the start-up work runs
 * once per instance, and failed emails are retried after requests (at most once a minute) instead
 * of on a timer. A daily scheduled call (see vercel.json) covers quiet days.
 */
const app = createApp();
for (const w of productionWarnings()) console.warn(`[config] ${w}`);

let branded: Promise<void> | undefined;
let lastRetry = 0;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  // the organization's name and logos come from src/branding.ts
  branded ??= applyBranding().catch((err) => console.error('[branding] could not apply src/branding.ts:', err instanceof Error ? err.message : err));
  await branded;
  if (Date.now() - lastRetry > 60_000) {
    lastRetry = Date.now();
    waitUntil(retryDueEmails().catch((err) => console.error('[mail] retry run failed', err)));
  }
  return app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}
