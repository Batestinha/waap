import { type FlowContinuation, type FlowSession, type PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivateFlowContinuations, owedPrompt } from '../src/platform/governance/crews/privateFlowContinuations';

const now = new Date('2026-12-10T18:00:00Z');
const minute = 60_000;
const source = 'source-binding';
const peer = 'peer-binding';
const identity = 'recipient';
const origin = '100-100@g.us';
const originalChat = '123@s.whatsapp.net';
const targetChat = '456@lid';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

describe('crew private flow continuation', () => {
  it.each(['wrong-profile', 'no-membership', 'no-private-history', 'source-hold'] as const)('leaves the source in place with %s', async restriction => {
    const fixture = setup();
    if (restriction === 'wrong-profile') fixture.groups[1]!.coverage[0]!.botProfileId = 'other-profile';
    if (restriction === 'no-membership') fixture.groups[1]!.accessRecords = [];
    if (restriction === 'no-private-history') fixture.targetHistory = false;
    if (restriction === 'source-hold') fixture.sourceHold = true;

    await fixture.service.scan();

    expect(fixture.db.outboxMessage.create).not.toHaveBeenCalled();
    expect(fixture.db.flowSession.updateMany).not.toHaveBeenCalled();
  });

  it('moves an unsent prompt after the intended recipient replies in the invited chat', async () => {
    const fixture = setup();
    await fixture.service.scan();
    const invitation = fixture.offer()!;
    expect(invitation).toMatchObject({ inviteBindingId: peer, targetBindingId: peer, chatId: targetChat, targetChatId: targetChat });
    expect(fixture.db.outboxMessage.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      chatId: targetChat,
      deliveryClass: 'INTERACTIVE',
      payloadJson: expect.objectContaining({ deliverBy: fixture.session.expiresAt.toISOString(), continuationOfferId: invitation.id })
    }) });
    const text = '/continue ' + invitation.id;
    expect(await fixture.service.maySend(invitation.id, targetChat)).toBe(true);
    expect(await fixture.service.answer(text, 'someone-else', targetChat, now, now)).toBe(false);
    expect(await fixture.service.answer(text, identity, originalChat, now, now)).toBe(false);
    expect(await fixture.service.answer(text, identity, targetChat, now, now)).toBe(true);
    expect(fixture.db.flowSession.create).not.toHaveBeenCalled();

    fixture.receipt = { status: 'SENT', providerMessageId: 'invitation', runtimeBindingId: peer, chatId: targetChat, sentAt: now };
    expect(await fixture.service.answer(text, identity, targetChat, now, new Date(+now - minute))).toBe(true);
    expect(fixture.db.flowSession.create).not.toHaveBeenCalled();

    await Promise.all([fixture.service.answer(text, identity, targetChat, now, now), fixture.service.answer(text, identity, targetChat, now, now)]);
    expect(fixture.db.flowSession.create).toHaveBeenCalledOnce();
    expect(fixture.answerState()!.status).toBe('ACCEPTED');
    const resumed = fixture.resumed()!;
    expect(resumed).toMatchObject({ conversationChatId: targetChat, chatId: targetChat,
      runtimeBindingId: peer, identityId: identity, unitId: 'profile', expiresAt: fixture.session.expiresAt });
    expect(resumed.stateJson).toMatchObject({
      data: { answer: 'preserved' },
      promptDelivery: { status: 'pending', deliveryKey: 'continued/' + resumed.id + '/step' },
      initialPromptDelivery: { deliveryKey: 'continued/' + resumed.id + '/step' }
    });
    expect(resumed.stateJson).not.toHaveProperty('data.__privateDeliveryFallback');
    expect(resumed.stateJson).not.toHaveProperty('data.__commandConversationId');
    expect(fixture.resume).toHaveBeenCalledExactlyOnceWith(resumed.id);
    expect(await fixture.service.mayUseResumed(resumed.id, targetChat, identity)).toBe(true);
    expect(await fixture.service.mayUseResumed(resumed.id, originalChat, identity)).toBe(false);
    fixture.groups[1]!.accessRecords = [];
    expect(await fixture.service.mayUseResumed(resumed.id, targetChat, identity)).toBe(false);
  });

  it.each(['busy-alias', 'native-receipt', 'source-won'] as const)('keeps the original when acceptance races with %s', async race => {
    const fixture = setup();
    await fixture.service.scan();
    fixture.receipt = { status: 'SENT', providerMessageId: 'invitation', runtimeBindingId: peer, chatId: targetChat, sentAt: now };
    if (race === 'busy-alias') fixture.db.flowSession.findFirst.mockResolvedValue({ id: 'existing' });
    if (race === 'native-receipt') fixture.db.flowPrompt.findFirst.mockResolvedValue({ id: 'source-prompt' });
    if (race === 'source-won') fixture.db.flowSession.updateMany.mockResolvedValue({ count: 0 });

    await fixture.service.answer('/continue ' + fixture.offer()!.id, identity, targetChat, now, now);

    expect(fixture.db.flowSession.findFirst).toHaveBeenCalledWith({ where: expect.objectContaining({
      identityId: identity, runtimeBindingId: peer, conversationContext: 'PRIVATE'
    }), select: { id: true } });
    expect(fixture.db.flowSession.findFirst.mock.calls[0]?.[0].where).not.toHaveProperty('conversationChatId');
    expect(fixture.db.flowSession.create).not.toHaveBeenCalled();
    expect(fixture.answerState()!.status).toBe('CANCELLED');
    expect(fixture.resume).not.toHaveBeenCalled();
  });

  it('finds unfinished accepted work before applying the recovery limit and keeps going after one failed resume', async () => {
    const fixture = setup();
    fixture.db.flowSession.findMany.mockResolvedValueOnce([{ id: 'first' }, { id: 'second' }]);
    fixture.resume.mockRejectedValueOnce(new Error('transient'));
    await expect(fixture.service.scan()).rejects.toThrow('transient');
    expect(fixture.resume.mock.calls).toEqual([['first'], ['second']]);
    expect(fixture.db.flowSession.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { resumedContinuation: { is: { targetBindingId: peer, status: 'ACCEPTED' } },
        OR: ['pending', 'dispatching'].map(status => ({ stateJson: { path: ['promptDelivery', 'status'], equals: status } })) }
    });
  });

  it('never offers an already started prompt', () => {
    const fixture = setup();
    const state = fixture.stateJson;
    expect(owedPrompt(fixture.session, +now)).toBe('original-step');
    for (const evidence of [{ status: 'dispatching' }, { prefaceDeliveredAt: now.toISOString() }, { introduction: null }]) {
      expect(owedPrompt({ ...fixture.session, stateJson: { ...state, promptDelivery: { ...state.promptDelivery, ...evidence } } }, +now)).toBeUndefined();
    }
  });
});

function setup() {
  const stateJson = {
    currentStepId: 'step', history: [],
    data: { answer: 'preserved', __commandConversationId: 'source-only',
      __privateDeliveryFallback: { chatId: origin, mentionedWids: [] } },
    promptDelivery: { status: 'pending', deliveryKey: 'original-step', stepId: 'step' },
    initialPromptDelivery: { status: 'pending', deliveryKey: 'original-step', stepId: 'step' }
  };
  const session: FlowSession & { stateJson: typeof stateJson } = {
    id: 'original-flow', runtimeBindingId: source, ownerPluginId: 'test.plugin', unitId: 'profile', flowType: 'test.flow',
    identityId: identity, chatId: originalChat, conversationChatId: originalChat, conversationContext: 'PRIVATE', status: 'ACTIVE',
    originChatId: origin, originContext: 'GROUP', continuationMinutes: 10, updatedAt: new Date(+now - 20 * minute),
    createdAt: new Date(+now - 20 * minute), expiresAt: new Date(+now + 10 * minute),
    externalIdempotencyKey: null, commandConversationId: 'source-only', stateJson
  };
  const groups = [source, peer].map(runtimeBindingId => ({ runtimeBindingId, chatId: origin, managementMode: 'MANAGE',
    communityMetadata: null, accessRecords: [{ runtimeBindingId }], coverage: [{ botProfileId: 'profile' }],
    capabilitySnapshots: [{ botIsMember: true, botIsAdmin: true, canSend: true }] }));
  let offer: FlowContinuation | undefined;
  let resumed: FlowSession | undefined;
  const controls = {
    receipt: null as { status: string; providerMessageId: string; runtimeBindingId: string; chatId: string; sentAt: Date } | null,
    targetHistory: true,
    sourceHold: false
  };
  const db = {
    $executeRaw: vi.fn(),
    $transaction: vi.fn(async (fn: (tx: PrismaClient) => unknown) => fn(db as unknown as PrismaClient)),
    crewRoster: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) => ({
      valueJson: where.key === 'platform.profiles.v2' ? { enabled: true }
        : { crews: [{ id: 'crew', employerBindingId: source, workers: [{ bindingId: peer, duties: [] }] }] }
    })) },
    unitAuthority: { findUnique: async () => ({ crewId: 'crew', defaultProfileId: 'profile' }) },
    unitChat: { findMany: vi.fn(async () => [{ chatId: origin }]) },
    groupRegistry: { findMany: vi.fn(async () => groups) },
    operationalAssignment: { findMany: vi.fn(async () => [{ targetId: origin, targetKind: 'group', profileId: 'profile' }]) },
    dismantledChat: { findMany: vi.fn(async () => []) },
    pluginInstance: { findMany: vi.fn(async () => [{ botProfileId: 'profile' }]) },
    waIdentity: { findUnique: vi.fn(async () => ({ wid: originalChat, aliases: [{ wid: targetChat }] })) },
    runtimeBinding: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => [source, peer].filter(id => where.id.in.includes(id))
        .map(id => ({ id, whatsAppAccountId: 'account-' + id, displayName: id, desiredRunning: id === peer, whatsAppSession: { state: 'READY' } })))
    },
    waMessage: { findFirst: vi.fn(async ({ where }: { where: { runtimeBindingId: string } }) =>
      where.runtimeBindingId === source ? { chatId: originalChat } : controls.targetHistory ? { chatId: targetChat } : null) },
    flowSession: {
      findMany: vi.fn(async (query: { where: { resumedContinuation?: unknown } }): Promise<Array<{ id: string }>> => query.where.resumedContinuation ? [] : [session]),
      findUniqueOrThrow: vi.fn(async () => session),
      findFirst: vi.fn(async (_query: { where: object }) => null as { id: string } | null),
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async ({ data }: { data: FlowSession }) => { resumed = { ...data, status: 'ACTIVE' }; return resumed; })
    },
    flowPrompt: { findFirst: vi.fn(async () => null as { id: string } | null) },
    flowContinuation: {
      createMany: vi.fn(async ({ data }: { data: FlowContinuation[] }) => {
        if (offer) return { count: 0 };
        offer = { ...data[0]!, status: 'OFFERED' };
        return { count: 1 };
      }),
      findFirst: vi.fn(async ({ where }: { where: Partial<FlowContinuation> }) => {
        if (!offer || Object.entries(where).some(([field, value]) => offer![field as keyof FlowContinuation] !== value)) return null;
        return { ...offer, session };
      }),
      findUnique: vi.fn(async ({ where }: { where: Partial<FlowContinuation> }) => {
        if (!offer || Object.entries(where).some(([field, value]) => offer![field as keyof FlowContinuation] !== value)) return null;
        return { ...offer, session, resumedSession: resumed };
      }),
      updateMany: vi.fn(async ({ data }: { data: Partial<FlowContinuation> }) => {
        if (!offer || offer.status !== 'OFFERED') return { count: 0 };
        offer = { ...offer, ...data };
        return { count: 1 };
      }),
      update: vi.fn(async ({ data }: { data: Partial<FlowContinuation> }) => { offer = { ...offer!, ...data }; return offer; })
    },
    outboxMessage: {
      create: vi.fn(async (_query: object) => ({})),
      findUnique: vi.fn(async () => controls.receipt)
    }
  };
  const resume = vi.fn(async (_id: string) => true);
  const service = new PrivateFlowContinuations(db as unknown as PrismaClient, peer, {
    outlook: async (account, _kind, _count, at) => ({ queued: 0, startAt: at, doneAt: at + minute,
      ...(account === 'account-' + source && controls.sourceHold ? { pausedUntil: at + minute } : {}) }),
    wake: async () => undefined,
    resume,
    portable: async () => true,
    invitation: async (_identity, _scope, _source, _target, id) => id
  });
  return { db, session, stateJson, groups, service, resume, resumed: () => resumed, offer: () => offer, answerState: () => offer,
    set receipt(value: typeof controls.receipt) { controls.receipt = value; },
    set targetHistory(value: boolean) { controls.targetHistory = value; },
    set sourceHold(value: boolean) { controls.sourceHold = value; } };
}
