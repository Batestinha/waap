import { describe, expect, it, vi } from 'vitest';
import { Prisma, WhatsAppSessionRole } from '@prisma/client';
import { WhatsAppAccountRoutingService } from '../src/platform/whatsapp/accountRouting';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('WhatsAppAccountRoutingService', () => {
  it('processes messages for the owning WhatsApp account', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.shouldProcessMessage(message({ body: '/gallery upload' }))).resolves.toMatchObject({
      handle: true,
      accountId: 'account-a'
    });
    expect(db.whatsAppAccountProcessingReceipt.create).toHaveBeenCalledOnce();
  });

  it('skips messages for a different WhatsApp account', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-b', 'binding-b', 'session-a');

    await expect(service.shouldProcessMessage(message({ body: '/gallery upload' }))).resolves.toMatchObject({
      handle: false,
      reason: 'different-account'
    });
    expect(db.whatsAppAccountProcessingReceipt.create).not.toHaveBeenCalled();
  });

  it('skips duplicate account processing receipts', async () => {
    const db = routingDbFixture({ duplicateReceipt: true });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.shouldProcessMessage(message({ body: 'hello' }))).resolves.toMatchObject({
      handle: false,
      accountId: 'account-a',
      reason: 'duplicate-account-message'
    });
    expect(db.whatsAppAccountProcessingReceipt.create).toHaveBeenCalledOnce();
  });

  it('skips a session whose observed WhatsApp WID is owned by another account', async () => {
    const db = routingDbFixture({
      session: {
        id: 'operator-console',
        whatsAppAccountId: 'operator-console',
        role: WhatsAppSessionRole.ACTIVE_ROUTED,
        wid: '351920121402@c.us',
        account: { wid: null }
      },
      widOwnerAccountId: 'managed-magnelson'
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'operator-console', 'operator-console', 'operator-console');

    await expect(service.shouldProcessMessage(message({ body: '/event' }))).resolves.toMatchObject({
      handle: false,
      accountId: 'operator-console',
      reason: 'session-wid-owned-by-different-account'
    });
    expect(db.whatsAppAccountProcessingReceipt.create).not.toHaveBeenCalled();
  });

  it('reuses runtime session context for processing decisions inside the cache window', async () => {
    let now = 1_000;
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a', {
      sessionContextCacheTtlMs: 1_000,
      now: () => now
    });

    await expect(service.shouldProcessMessage(message({ id: 'message-1' }))).resolves.toMatchObject({
      handle: true,
      accountId: 'account-a'
    });
    expect(db.whatsAppSession.findUnique).toHaveBeenCalledTimes(1);

    now = 2_001;
    await expect(service.shouldProcessMessage(message({ id: 'message-2' }))).resolves.toMatchObject({
      handle: true,
      accountId: 'account-a'
    });
    expect(db.whatsAppSession.findUnique).toHaveBeenCalledTimes(2);
  });
});

function routingDbFixture(input: {
  duplicateReceipt?: boolean | undefined;
  session?: {
    id: string;
    whatsAppAccountId: string;
    role: WhatsAppSessionRole;
    wid?: string | null | undefined;
    account?: { wid?: string | null | undefined } | null | undefined;
  } | undefined;
  widOwnerAccountId?: string | null | undefined;
} = {}) {
  const session = input.session ?? {
    id: 'session-a',
    whatsAppAccountId: 'account-a',
    role: WhatsAppSessionRole.ACTIVE_ROUTED,
    wid: null,
    account: { wid: null }
  };
  return {
    whatsAppSession: {
      findUnique: vi.fn(async () => session)
    },
    whatsAppAccount: {
      findFirst: vi.fn(async () => (
        input.widOwnerAccountId ? { id: input.widOwnerAccountId } : null
      ))
    },
    runtimeBinding: {
      findFirst: vi.fn(async () => ({ whatsAppAccountId: 'account-a' }))
    },
    whatsAppAccountProcessingReceipt: {
      create: vi.fn(async () => {
        if (input.duplicateReceipt) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: 'test'
          });
        }
        return {};
      })
    }
  };
}

function message(input: Partial<NormalizedMessage>): NormalizedMessage {
  return {
    id: input.id ?? 'message-1',
    chatId: input.chatId ?? 'chat-1@g.us',
    authorWid: input.authorWid ?? 'user@c.us',
    senderWid: input.senderWid ?? 'user@c.us',
    senderDisplayName: input.senderDisplayName,
    fromMe: input.fromMe ?? false,
    timestamp: input.timestamp ?? new Date('2026-07-01T12:00:00Z'),
    type: input.type ?? 'chat',
    body: input.body ?? '',
    hasMedia: input.hasMedia ?? false,
    context: input.context ?? 'group',
    links: input.links ?? [],
    mentions: input.mentions ?? []
  };
}
