import type { Prisma, PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { recentComposerStickers } from '../src/platform/operatorConsole/recentComposerStickers';
import { retainRecentComposerSticker } from '../src/platform/operatorConsole/composerStickerRetention';

const day = 24 * 60 * 60 * 1000;
const start = new Date('2026-12-19T10:00:00Z').getTime();
const account = { whatsAppAccountId: 'account', runtimeBindingId: 'binding' };
const otherAccount = { whatsAppAccountId: 'other-account', runtimeBindingId: 'other-binding' };

function attachment(id: string, sha256 = id, runtimeBindingId = account.runtimeBindingId) {
  return {
    id, sha256, filename: id + '.webp', mimeType: 'image/webp', sizeBytes: 120, runtimeBindingId,
    createdAt: new Date(start), expiresAt: new Date(start + day),
  };
}

function database(files: ReturnType<typeof attachment>[]) {
  const rows = new Map(files.map(file => [file.id, file]));
  const settings = new Map<string, unknown>();
  const outbox = vi.fn(async (_query: unknown): Promise<unknown[]> => []);
  const attachmentQueries = {
    findFirst: async ({ where }: { where: { id: string; runtimeBindingId: string } }) => {
      const { id, runtimeBindingId } = where;
      const row = rows.get(id);
      return row?.runtimeBindingId === runtimeBindingId ? { id, sha256: row.sha256 } : null;
    },
    findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string; id: { in: string[] }; expiresAt?: { gt: Date } } }) =>
      [...rows.values()].filter(row => row.runtimeBindingId === where.runtimeBindingId && where.id.in.includes(row.id) &&
        (!where.expiresAt || row.expiresAt > where.expiresAt.gt))),
    updateMany: vi.fn(async ({ where, data }: { where: { id: string; runtimeBindingId: string; expiresAt: Date | { lt: Date } }; data: { expiresAt: Date } }) => {
      const row = rows.get(where.id);
      if (row?.runtimeBindingId !== where.runtimeBindingId) return { count: 0 };
      const matches = where.expiresAt instanceof Date ? +row.expiresAt === +where.expiresAt : row.expiresAt < where.expiresAt.lt;
      if (matches) row.expiresAt = data.expiresAt;
      return { count: Number(matches) };
    }),
  };
  const db = {
    $queryRaw: vi.fn(),
    outboxMessage: { findMany: outbox },
    runtimeBinding: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        [account, otherAccount].find(value => value.runtimeBindingId === where.id) ?? null,
    },
    runtimeSetting: {
      findUnique: vi.fn(async ({ where }: { where: { whatsAppAccountId_key: { whatsAppAccountId: string } } }) => {
        const valueJson = settings.get(where.whatsAppAccountId_key.whatsAppAccountId);
        return valueJson ? { valueJson } : null;
      }),
      upsert: async ({ create }: { create: { whatsAppAccountId: string; valueJson: unknown } }) => {
        settings.set(create.whatsAppAccountId, create.valueJson);
      },
    },
    operatorConsoleAttachment: attachmentQueries,
  };
  const keep = (id: string, operator = 'operator', at = start, runtime = account.runtimeBindingId) =>
    retainRecentComposerSticker(db as unknown as Prisma.TransactionClient, runtime, operator, id, new Date(at));
  const list = (at = start, operator = 'operator', selected = account) =>
    recentComposerStickers(db as unknown as PrismaClient, selected, operator, new Date(at));
  return { db, keep, list, outbox, rows };
}

describe('recent composer stickers', () => {
  it('keeps 20 distinct images for 90 days from their latest send and releases evicted attachments', async () => {
    const files = Array.from({ length: 22 }, (_, index) => attachment(String(index)));
    const alias = attachment('alias', '2');
    const { db, keep, list, outbox } = database([...files, alias]);
    for (const [index, file] of files.entries()) await keep(file.id, 'operator', start + index);
    await keep(alias.id, 'operator', start + 22);

    expect(await list(start + 2 * day)).toHaveLength(20);
    const recent = await list(start + 90 * day + 3);
    expect(recent.map(item => item.id)).toEqual(['alias', ...files.slice(4).reverse().map(file => file.id)]);
    expect(recent[0]).not.toHaveProperty('sha256');
    expect(await list(start + 90 * day + 22)).toEqual([]);
    expect([files[0]!, files[1]!, files[2]!].map(file => +file.expiresAt)).toEqual(Array(3).fill(start + day));
    expect(+alias.expiresAt).toBe(start + 90 * day + 22);
    expect(outbox).not.toHaveBeenCalled();
    expect(db.runtimeSetting.findUnique).toHaveBeenLastCalledWith({
      where: { whatsAppAccountId_key: { whatsAppAccountId: 'account', key: 'operatorConsole.recentComposerStickers' } },
      select: { valueJson: true },
    });
  });

  it('isolates operators and accounts and preserves an attachment another operator still uses', async () => {
    const shared = attachment('shared');
    const files = Array.from({ length: 20 }, (_, index) => attachment(String(index)));
    const other = attachment('other', 'shared', otherAccount.runtimeBindingId);
    const { keep, list } = database([shared, other, ...files]);
    await keep('shared');
    await keep('shared', 'second', start + 1);
    await keep('other', 'operator', start, otherAccount.runtimeBindingId);
    for (const [index, file] of files.entries()) await keep(file.id, 'operator', start + index + 2);

    expect((await list(start + 2 * day)).map(item => item.id)).not.toContain('shared');
    expect((await list(start + 2 * day, 'second')).map(item => item.id)).toEqual(['shared']);
    expect((await list(start + 2 * day, 'operator', otherAccount)).map(item => item.id)).toEqual(['other']);
    expect(+shared.expiresAt).toBe(start + 1 + 90 * day);
  });

  it('reads a bounded tail for older sends and omits repeats, missing attachments and other operators', async () => {
    const files = [attachment('old'), attachment('repeat'), attachment('alias', 'repeat'), attachment('foreign')];
    for (const file of files) file.expiresAt = new Date(start + 3 * day);
    const { db, list, outbox } = database(files);
    outbox.mockResolvedValue(['missing', 'repeat', 'alias', 'foreign', 'old'].map((attachmentId, index) => ({
      operatorPrincipalId: attachmentId === 'foreign' ? 'second' : 'operator',
      deliveryClass: 'INTERACTIVE',
      sentAt: new Date(start - index),
      payloadJson: { kind: 'operator-message', content: { kind: 'sticker', attachmentId } },
    })));
    const now = new Date(start + 2 * day);
    expect((await list(+now)).map(item => item.id)).toEqual(['repeat', 'old']);
    expect(outbox).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId: account.runtimeBindingId, status: 'SENT' }, orderBy: { createdAt: 'desc' }, take: 100,
    }));
    expect(db.operatorConsoleAttachment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ expiresAt: { gt: now }, runtimeBindingId: account.runtimeBindingId }),
    }));
  });
});
