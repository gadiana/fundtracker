import type { User } from '@prisma/client';
import type { Actor } from './lib/audit';
import type { AyContext } from './middleware/ay';

declare global {
  namespace Express {
    interface Request {
      user?: User;
      sessionId?: string;
      ctx?: AyContext;
      /** Set on backup routes: the current AY and the adviser acting in it. */
      backupCtx?: { ayId: string; actor: Actor };
    }
  }
}

export {};
