import { vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

export function commandConversationDatabase() {
  const rows = new Map<string, any>();
  const commandConversation = {
    upsert: vi.fn(async ({ where, create }) => {
      if (!rows.has(where.id)) rows.set(where.id, { groupPromptKeysJson: [], privateStarted: false, noticeDeliveredAt: null, ...create });
      return rows.get(where.id);
    }),
    findUnique: vi.fn(async ({ where }) => rows.get(where.id)),
    findUniqueOrThrow: vi.fn(async ({ where }) => { if (!rows.has(where.id)) throw new Error('missing'); return rows.get(where.id); }),
    update: vi.fn(async ({ where, data }) => Object.assign(rows.get(where.id), data)),
    updateMany: vi.fn(async ({ where, data }) => {
      const row = rows.get(where.id);
      if (!row || (where.noticeDeliveredAt === null && row.noticeDeliveredAt)) return { count: 0 };
      Object.assign(row, data); return { count: 1 };
    })
  };
  const db: any = { commandConversation, $queryRaw: vi.fn(async () => [...rows.values()]) };
  db.$transaction = (work: (tx: any) => Promise<unknown>) => work(db);
  return db as PrismaClient;
}
