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

  it('reuses runtime session context for archive and processing decisions inside the cache window', async () => {
    let now = 1_000;
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a', {
      sessionContextCacheTtlMs: 1_000,
      now: () => now
    });

    await expect(service.shouldArchiveMessage(message({ id: 'message-1' }))).resolves.toBe(true);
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

function routingDbFixture(input: { duplicateReceipt?: boolean | undefined } = {}) {
  return {
    whatsAppSession: {
      findUnique: vi.fn(async () => ({
        id: 'session-a',
        whatsAppAccountId: 'account-a',
        role: WhatsAppSessionRole.ACTIVE_ROUTED
      }))
    },
    runtimeBinding: {
      findFirst: vi.fn(async () => ({ whatsAppAccountId: 'account-a' }))
    },
    whatsAppAccountArchiveReceipt: {
      create: vi.fn(async () => ({}))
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
    mentionedWids: input.mentionedWids ?? []
  };
}
