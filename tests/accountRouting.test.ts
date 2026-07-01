import { describe, expect, it, vi } from 'vitest';
import { Prisma, WhatsAppAccountRouteKind, WhatsAppSessionRole } from '@prisma/client';
import { WhatsAppAccountRoutingService } from '../src/platform/whatsapp/accountRouting';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('WhatsAppAccountRoutingService', () => {
  it('routes command-prefix messages to the configured bot preset', async () => {
    const db = routingDbFixture({
      routes: [{
        kind: WhatsAppAccountRouteKind.COMMAND_PREFIX,
        matchValue: '/gallery',
        botProfileId: 'gallery-profile'
      }]
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'gallery-profile', 'binding-gallery', 'session-a');

    await expect(service.shouldProcessMessage(message({ body: '/gallery upload' }))).resolves.toMatchObject({
      handle: true,
      accountId: 'account-a',
      routedBotProfileId: 'gallery-profile'
    });
    expect(db.whatsAppAccountProcessingReceipt.create).toHaveBeenCalledOnce();
  });

  it('skips messages routed to a different bot preset', async () => {
    const db = routingDbFixture({
      routes: [{
        kind: WhatsAppAccountRouteKind.COMMAND_PREFIX,
        matchValue: '/gallery',
        botProfileId: 'gallery-profile'
      }]
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'events-profile', 'binding-events', 'session-a');

    await expect(service.shouldProcessMessage(message({ body: '/gallery upload' }))).resolves.toMatchObject({
      handle: false,
      routedBotProfileId: 'gallery-profile',
      reason: 'routed-to-another-profile'
    });
    expect(db.whatsAppAccountProcessingReceipt.create).not.toHaveBeenCalled();
  });

  it('skips same-preset processing when the account workflow lease is held', async () => {
    const db = routingDbFixture({
      routes: [{
        kind: WhatsAppAccountRouteKind.DEFAULT,
        matchValue: '',
        botProfileId: 'gallery-profile'
      }],
      leaseHeld: true
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'gallery-profile', 'binding-gallery', 'session-a');

    await expect(service.shouldProcessMessage(message({ body: 'hello' }))).resolves.toMatchObject({
      handle: false,
      routedBotProfileId: 'gallery-profile',
      reason: 'workflow-lease-held'
    });
    expect(db.whatsAppAccountProcessingReceipt.create).not.toHaveBeenCalled();
  });
});

function routingDbFixture(input: {
  routes: Array<{ kind: WhatsAppAccountRouteKind; matchValue: string; botProfileId: string }>;
  leaseHeld?: boolean | undefined;
}) {
  const uniqueError = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test'
  });
  return {
    whatsAppSession: {
      findUnique: vi.fn(async () => ({
        id: 'session-a',
        whatsAppAccountId: 'account-a',
        role: WhatsAppSessionRole.ACTIVE_ROUTED
      }))
    },
    whatsAppAccountRoute: {
      findMany: vi.fn(async () => input.routes.map((route, index) => ({
        ...route,
        id: `route-${index}`,
        createdAt: new Date(index)
      })))
    },
    runtimeBinding: {
      findFirst: vi.fn(async () => ({ botProfileId: 'fallback-profile' }))
    },
    runtimeLease: {
      create: vi.fn(async () => {
        if (input.leaseHeld) {
          throw uniqueError;
        }
        return {};
      }),
      updateMany: vi.fn(async () => ({ count: input.leaseHeld ? 0 : 1 }))
    },
    whatsAppAccountProcessingReceipt: {
      create: vi.fn(async () => ({}))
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
