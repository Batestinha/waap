import { describe, expect, it, vi } from 'vitest';
import { WhatsAppSessionRole } from '@prisma/client';
import { WhatsAppAccountRoutingService } from '../src/platform/whatsapp/accountRouting';
import type {
  NormalizedMessage,
  ObjectStateUpdate,
  PollVoteEvent,
  TransportMessageObservation
} from '../src/platform/transport/transportTypes';

describe('WhatsAppAccountRoutingService', () => {
  it('classifies active routed content without claiming it', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content', message({ body: '/gallery upload' })))).resolves.toEqual({
      disposition: 'process-candidate',
      accountId: 'account-a'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('claims classified content immediately before processing', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.claimMessageProcessing(message({}), 'account-a')).resolves.toEqual({
      claimed: true,
      accountId: 'account-a'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).toHaveBeenCalledWith({
      data: [{
        whatsAppAccountId: 'account-a',
        waMsgId: 'message-1',
        chatId: 'chat-1@g.us',
        firstRuntimeBindingId: 'binding-a'
      }],
      skipDuplicates: true
    });
  });

  it('reports a duplicate content claim without processing it', async () => {
    const db = routingDbFixture({ duplicateReceipt: true });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.claimMessageProcessing(message({ body: 'hello' }), 'account-a')).resolves.toEqual({
      claimed: false,
      accountId: 'account-a',
      reason: 'duplicate-account-message'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).toHaveBeenCalledOnce();
  });

  it.each(['update', 'system'] as const)('routes active %s observations to archive only without claiming them', async (kind) => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation(kind))).resolves.toEqual({
      disposition: 'archive-only',
      accountId: 'account-a',
      reason: `${kind}-event`
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('routes archive-only session content to the archive without claiming it', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ role: WhatsAppSessionRole.ARCHIVE_ONLY })
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'archive-only',
      accountId: 'account-a',
      reason: 'archive_only'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed for disabled sessions', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ role: WhatsAppSessionRole.DISABLED })
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'disabled'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed for a different WhatsApp account', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-b', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'different-account'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed when the configured runtime binding is missing', async () => {
    const db = routingDbFixture({ binding: null });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      reason: 'missing-runtime-binding'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed when the configured WhatsApp session is missing', async () => {
    const db = routingDbFixture({ session: null });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      reason: 'missing-whatsapp-session'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed when the binding points at another session', async () => {
    const db = routingDbFixture({
      binding: bindingFixture({ whatsAppSessionId: 'session-b' })
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'runtime-binding-session-mismatch'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed when the session belongs to another account', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ whatsAppAccountId: 'account-b' })
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-b',
      reason: 'different-account'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed when the observed WhatsApp WID is owned by another account', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ wid: '351920121402@c.us' }),
      widOwnerAccountId: 'managed-magnelson'
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.classifyMessage(observation('content', message({ body: '/event' })))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'session-wid-owned-by-different-account'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('claims poll votes only for an active routed, bound session', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.routePollVote(pollVote())).resolves.toEqual({
      disposition: 'process',
      accountId: 'account-a'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).toHaveBeenCalledWith({
      data: [{
        whatsAppAccountId: 'account-a',
        waMsgId: 'false_chat-1@g.us_vote-1_user@c.us',
        chatId: 'chat-1@g.us',
        firstRuntimeBindingId: 'binding-a'
      }],
      skipDuplicates: true
    });
  });

  it('routes duplicate poll votes away from processing', async () => {
    const db = routingDbFixture({ duplicateReceipt: true });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.routePollVote(pollVote({
      interactedAt: new Date('2026-07-31T09:37:40.000Z')
    }))).resolves.toEqual({
      disposition: 'archive-only',
      accountId: 'account-a',
      reason: 'duplicate-account-message'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({
        waMsgId: 'false_chat-1@g.us_vote-1_user@c.us'
      })]
    }));
  });

  it('archives poll votes observed by an archive-only session without operational handling', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ role: WhatsAppSessionRole.ARCHIVE_ONLY })
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.routePollVote(pollVote())).resolves.toEqual({
      disposition: 'archive-only',
      accountId: 'account-a',
      reason: 'archive_only'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('deduplicates the same poll update message while admitting a distinct update message', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await service.routePollVote(pollVote({ selectedOptionIds: ['option-a'] }));
    await service.routePollVote(pollVote({ selectedOptionIds: ['option-a'] }));
    await service.routePollVote(pollVote({
      sourceWaMsgId: 'false_chat-1@g.us_vote-2_user@c.us',
      selectedOptionIds: ['option-b']
    }));

    const keys = db.whatsAppAccountProcessingReceipt.createMany.mock.calls.map(
      ([input]) => input.data[0]!.waMsgId
    );
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('ignores poll votes without a chat id instead of using a legacy session path', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.routePollVote(pollVote({ pollChatId: undefined }))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'missing-poll-chat-id'
    });
  });

  it('routes mutable object state from the active session without claiming command processing', async () => {
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.routeObjectStateUpdate(objectStateUpdate())).resolves.toEqual({
      disposition: 'process',
      accountId: 'account-a'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('keeps mutable object state archival enabled for an archive-only session', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ role: WhatsAppSessionRole.ARCHIVE_ONLY })
    });
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a');

    await expect(service.routeObjectStateUpdate(objectStateUpdate())).resolves.toEqual({
      disposition: 'archive-only',
      accountId: 'account-a',
      reason: 'archive_only'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('reuses runtime binding and session context inside the cache window', async () => {
    let now = 1_000;
    const db = routingDbFixture();
    const service = new WhatsAppAccountRoutingService(db as never, 'account-a', 'binding-a', 'session-a', {
      sessionContextCacheTtlMs: 1_000,
      now: () => now
    });

    await expect(service.classifyMessage(observation('content', message({ id: 'message-1' })))).resolves.toMatchObject({
      disposition: 'process-candidate',
      accountId: 'account-a'
    });
    expect(db.runtimeBinding.findUnique).toHaveBeenCalledTimes(1);
    expect(db.whatsAppSession.findUnique).toHaveBeenCalledTimes(1);

    now = 2_001;
    await expect(service.classifyMessage(observation('content', message({ id: 'message-2' })))).resolves.toMatchObject({
      disposition: 'process-candidate',
      accountId: 'account-a'
    });
    expect(db.runtimeBinding.findUnique).toHaveBeenCalledTimes(2);
    expect(db.whatsAppSession.findUnique).toHaveBeenCalledTimes(2);
  });
});

function objectStateUpdate(overrides: Partial<ObjectStateUpdate> = {}): ObjectStateUpdate {
  return {
    sourceWaMsgId: 'event-response-1',
    targetWaMsgId: 'event-1',
    chatId: 'chat-1@g.us',
    actorWid: 'user@c.us',
    occurredAt: new Date('2026-08-01T10:00:00.000Z'),
    removed: false,
    payload: {
      version: 1,
      kind: 'event_response',
      response: 'going',
      guestCount: 1
    },
    ...overrides
  };
}

interface FixtureSession {
  id: string;
  whatsAppAccountId: string;
  role: WhatsAppSessionRole;
  wid: string | null;
  account: { wid: string | null };
}

interface FixtureBinding {
  id: string;
  whatsAppAccountId: string;
  whatsAppSessionId: string;
}

function routingDbFixture(input: {
  duplicateReceipt?: boolean | undefined;
  session?: FixtureSession | null | undefined;
  binding?: FixtureBinding | null | undefined;
  widOwnerAccountId?: string | null | undefined;
} = {}) {
  const session = input.session === undefined ? sessionFixture() : input.session;
  const binding = input.binding === undefined ? bindingFixture() : input.binding;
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
      findUnique: vi.fn(async () => binding)
    },
    whatsAppAccountProcessingReceipt: {
      createMany: vi.fn(async (_claim: { data: Array<{ waMsgId: string }> }) => ({
        count: input.duplicateReceipt ? 0 : 1
      }))
    }
  };
}

function sessionFixture(overrides: Partial<FixtureSession> = {}): FixtureSession {
  return {
    id: 'session-a',
    whatsAppAccountId: 'account-a',
    role: WhatsAppSessionRole.ACTIVE_ROUTED,
    wid: null,
    account: { wid: null },
    ...overrides
  };
}

function bindingFixture(overrides: Partial<FixtureBinding> = {}): FixtureBinding {
  return {
    id: 'binding-a',
    whatsAppAccountId: 'account-a',
    whatsAppSessionId: 'session-a',
    ...overrides
  };
}

function observation(
  kind: TransportMessageObservation['kind'],
  observedMessage: NormalizedMessage = message({})
): TransportMessageObservation {
  return {
    sourceEventId: `source-${observedMessage.id}`,
    kind,
    message: observedMessage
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

function pollVote(overrides: Partial<PollVoteEvent> = {}): PollVoteEvent {
  return {
    sourceWaMsgId: 'false_chat-1@g.us_vote-1_user@c.us',
    pollWaMsgId: 'poll-1',
    pollChatId: 'chat-1@g.us',
    voterWid: 'user@c.us',
    fromMe: false,
    selectedOptions: [],
    selectedOptionIds: [],
    selectedOptionNames: [],
    selectedOptionNumbers: [],
    ...overrides
  };
}
