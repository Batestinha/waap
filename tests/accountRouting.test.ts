import { readFileSync } from 'node:fs';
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
  it('has no downstream raw-address account matching path', () => {
    const source = readFileSync('src/platform/whatsapp/accountRouting.ts', 'utf8');

    expect(source).toContain('resolveStableIdentity');
    expect(source).not.toContain('normalizedIdentityAddress');
    expect(source).not.toContain('accountWid !== sessionWid');
    expect(source).not.toContain('sessionIdentity.aliases');
  });

  it('classifies active routed content without claiming it', async () => {
    const db = routingDbFixture();
    const service = routingService(db);

    await expect(service.classifyMessage(observation('content', message({ body: '/gallery upload' })))).resolves.toEqual({
      disposition: 'process-candidate',
      accountId: 'account-a'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('claims classified content immediately before processing', async () => {
    const db = routingDbFixture();
    const service = routingService(db);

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

  it('claims device-qualified and bare group senders under the same canonical message id', async () => {
    const db = routingDbFixture();
    const service = routingService(db);

    await service.claimMessageProcessing(message({
      id: 'false_chat-1@g.us_stanza-1_user:12@lid'
    }), 'account-a');
    await service.claimMessageProcessing(message({
      id: 'false_chat-1@g.us_stanza-1_user@lid'
    }), 'account-a');

    expect(db.whatsAppAccountProcessingReceipt.createMany).toHaveBeenNthCalledWith(1, {
      data: [{
        whatsAppAccountId: 'account-a',
        waMsgId: 'false_chat-1@g.us_stanza-1_user@lid',
        chatId: 'chat-1@g.us',
        firstRuntimeBindingId: 'binding-a'
      }],
      skipDuplicates: true
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).toHaveBeenNthCalledWith(2, {
      data: [{
        whatsAppAccountId: 'account-a',
        waMsgId: 'false_chat-1@g.us_stanza-1_user@lid',
        chatId: 'chat-1@g.us',
        firstRuntimeBindingId: 'binding-a'
      }],
      skipDuplicates: true
    });
  });

  it('reports a duplicate content claim without processing it', async () => {
    const db = routingDbFixture({ duplicateReceipt: true });
    const service = routingService(db);

    await expect(service.claimMessageProcessing(message({ body: 'hello' }), 'account-a')).resolves.toEqual({
      claimed: false,
      accountId: 'account-a',
      reason: 'duplicate-account-message'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).toHaveBeenCalledOnce();
  });

  it('releases only the current runtime binding processing claim after handling fails', async () => {
    const db = routingDbFixture();
    const service = routingService(db);

    await expect(service.releaseMessageProcessing(message({
      id: 'false_chat-1@g.us_stanza-1_user:12@lid'
    }), 'account-a')).resolves.toBe(true);
    expect(db.whatsAppAccountProcessingReceipt.deleteMany).toHaveBeenCalledWith({
      where: {
        whatsAppAccountId: 'account-a',
        waMsgId: 'false_chat-1@g.us_stanza-1_user@lid',
        firstRuntimeBindingId: 'binding-a'
      }
    });
  });

  it.each(['update', 'system'] as const)('routes active %s observations to archive only without claiming them', async (kind) => {
    const db = routingDbFixture();
    const service = routingService(db);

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
    const service = routingService(db);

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
    const service = routingService(db);

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'disabled'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed for a different WhatsApp account', async () => {
    const db = routingDbFixture();
    const service = routingService(db, { accountId: 'account-b' });

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'different-account'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed when the configured runtime binding is missing', async () => {
    const db = routingDbFixture({ binding: null });
    const service = routingService(db);

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      reason: 'missing-runtime-binding'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed when the configured WhatsApp session is missing', async () => {
    const db = routingDbFixture({ session: null });
    const service = routingService(db);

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
    const service = routingService(db);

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
    const service = routingService(db);

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-b',
      reason: 'different-account'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('fails closed when the observed WhatsApp WID is owned by another account', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ wid: '351999000101@c.us' }),
      widOwnerAccountId: 'other-managed-account'
    });
    const service = routingService(db);

    await expect(service.classifyMessage(observation('content', message({ body: '/event' })))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'session-wid-owned-by-different-account'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'device-qualified phone address',
      sessionWid: '351999000101:17@c.us',
      accountWid: '351999000101@c.us'
    },
    {
      label: 'LID address',
      sessionWid: '118000720031768@lid',
      accountWid: '351999000101@c.us'
    }
  ])('routes a $label as the same account only when the platform identity agrees', async ({ sessionWid, accountWid }) => {
    const db = routingDbFixture({
      session: sessionFixture({ wid: sessionWid, account: { wid: accountWid } })
    });
    const service = routingService(db, {
      identities: identityAddressesFixture({
        [sessionWid]: 'identity:bot',
        [accountWid]: 'identity:bot'
      })
    });

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'process-candidate',
      accountId: 'account-a'
    });
  });

  it('fails closed when session and account addresses resolve to different stable identities', async () => {
    const db = routingDbFixture({
      session: sessionFixture({
        wid: '118000720031768@lid',
        account: { wid: '351999000101@c.us' }
      })
    });
    const service = routingService(db, {
      identities: identityAddressesFixture({
        '118000720031768@lid': 'identity:other',
        '351999000101@c.us': 'identity:bot'
      })
    });

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'session-wid-mismatch'
    });
  });

  it('fails closed when authoritative session identity resolution is unavailable', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ wid: '118000720031768@lid' })
    });
    const service = routingService(db, {
      identities: {
        resolveStableIdentity: async () => {
          throw new Error('identity service unavailable');
        }
      }
    });

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'session-identity-unavailable'
    });
  });

  it('fails closed when authoritative account ownership cannot be checked', async () => {
    const db = routingDbFixture({
      session: sessionFixture({ wid: '351999000101@c.us' }),
      ownerLookupError: true
    });
    const service = routingService(db);

    await expect(service.classifyMessage(observation('content'))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'account-identity-ownership-unavailable'
    });
  });

  it('claims poll votes only for an active routed, bound session', async () => {
    const db = routingDbFixture();
    const service = routingService(db);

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
    const service = routingService(db);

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
    const service = routingService(db);

    await expect(service.routePollVote(pollVote())).resolves.toEqual({
      disposition: 'archive-only',
      accountId: 'account-a',
      reason: 'archive_only'
    });
    expect(db.whatsAppAccountProcessingReceipt.createMany).not.toHaveBeenCalled();
  });

  it('deduplicates the same poll update message while admitting a distinct update message', async () => {
    const db = routingDbFixture();
    const service = routingService(db);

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
    const service = routingService(db);

    await expect(service.routePollVote(pollVote({ pollChatId: undefined }))).resolves.toEqual({
      disposition: 'ignore',
      accountId: 'account-a',
      reason: 'missing-poll-chat-id'
    });
  });

  it('routes mutable object state from the active session without claiming command processing', async () => {
    const db = routingDbFixture();
    const service = routingService(db);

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
    const service = routingService(db);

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
    const service = routingService(db, {
      options: {
        sessionContextCacheTtlMs: 1_000,
        now: () => now
      }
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
  ownerLookupError?: boolean | undefined;
} = {}) {
  const session = input.session === undefined ? sessionFixture() : input.session;
  const binding = input.binding === undefined ? bindingFixture() : input.binding;
  return {
    whatsAppSession: {
      findUnique: vi.fn(async () => session)
    },
    whatsAppAccount: {
      findMany: vi.fn(async () => {
        if (input.ownerLookupError) {
          throw new Error('owner lookup unavailable');
        }
        return input.widOwnerAccountId
          ? [{ id: input.widOwnerAccountId, wid: session?.wid ?? '351999000101@c.us' }]
          : [];
      })
    },
    runtimeBinding: {
      findUnique: vi.fn(async () => binding)
    },
    whatsAppAccountProcessingReceipt: {
      createMany: vi.fn(async (_claim: { data: Array<{ waMsgId: string }> }) => ({
        count: input.duplicateReceipt ? 0 : 1
      })),
      deleteMany: vi.fn(async () => ({ count: 1 }))
    }
  };
}

function routingService(
  db: ReturnType<typeof routingDbFixture>,
  input: {
    accountId?: string | undefined;
    identities?: ReturnType<typeof identityAddressesFixture> | {
      resolveStableIdentity(wid: string): Promise<never>;
    } | undefined;
    options?: { sessionContextCacheTtlMs?: number; now?: () => number } | undefined;
  } = {}
) {
  return new WhatsAppAccountRoutingService(
    db as never,
    input.accountId ?? 'account-a',
    'binding-a',
    'session-a',
    (input.identities ?? identityAddressesFixture()) as never,
    input.options
  );
}

function identityAddressesFixture(identityIds: Record<string, string> = {}) {
  return {
    resolveStableIdentity: vi.fn(async (wid: string) => {
      const identityId = identityIds[wid] ?? `identity:${wid.replace(/:\d+@/, '@')}`;
      const aliases = [...new Set([
        wid,
        ...Object.entries(identityIds)
          .filter(([, candidateIdentityId]) => candidateIdentityId === identityId)
          .map(([alias]) => alias)
      ])];
      return {
        identityId,
        originalWid: wid,
        aliases
      } as never;
    })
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
