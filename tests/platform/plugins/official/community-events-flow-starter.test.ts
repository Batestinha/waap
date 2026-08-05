import { FlowSessionStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { I18nService } from '../../../../src/platform/i18n';
import {
  EventCreationFlowStarter,
  eventDraftKey
} from '../../../../src/plugins/official/community-events/eventCreationFlowStarter';
import { eventsManifest, EVENTS_PLUGIN_ID } from '../../../../src/plugins/official/community-events/manifest';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import { MemoryPluginDataStore } from './testUtils';

describe('community-events creation flow starter', () => {
  it('preflights an automatic trigger against profile permission and active-flow state', async () => {
    const fixture = createFixture();

    await expect(fixture.starter.preflightAutomatic({
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'announce@g.us',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'scope-member:transition-1'
    })).resolves.toMatchObject({
      kind: 'ready',
      actor: { identityId: 'identity-creator' },
      profiles: [{ id: 'climbing' }],
      defaultAnnouncementGroupWid: 'announce@g.us'
    });

    expect(fixture.explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-creator',
      action: 'events.create.climbing',
      scopeId: 'scope-1',
      requiresCurrentManagedGroupMembership: true,
      currentManagedGroupMembershipMode: 'effective_scope'
    }));
    expect(fixture.inspectIdentityFlowStart).toHaveBeenCalledWith({
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'scope-member:transition-1'
    });
  });

  it('persists a blank event draft before the first prompt can be sent', async () => {
    const dataStore = new MemoryPluginDataStore();
    let firstPromptObserved = false;
    const startFlowForIdentity = vi.fn(async (input: any) => {
      await input.onSessionCreated({
        id: 'flow-session-1',
        flowType: input.definition.flowType,
        status: FlowSessionStatus.ACTIVE,
        chatId: 'creator@c.us',
        originChatId: input.origin.chatId,
        conversationChatId: 'creator@c.us',
        identityId: input.actorIdentityId,
        scopeId: input.scopeId,
        state: { currentStepId: input.definition.initialStepId, history: [], data: input.initialData },
        expiresAt: new Date('2026-08-05T12:30:00.000Z')
      });
      expect(await dataStore.get(eventDraftKey('scope-1', 'flow-session-1'))).toMatchObject({
        actorIdentityId: 'identity-creator',
        prefill: { answers: {} }
      });
      firstPromptObserved = true;
      return { flowSessionId: 'flow-session-1' };
    });
    const fixture = createFixture({ dataStore, startFlowForIdentity });

    await expect(fixture.starter.startAutomatic({
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'announce@g.us',
      actorIdentityId: 'identity-creator',
      actorLabel: 'Alice',
      externalIdempotencyKey: 'scope-member:transition-1',
      origin: { chatId: 'announce@g.us', context: 'group' }
    })).resolves.toMatchObject({
      kind: 'started',
      flowSessionId: 'flow-session-1',
      usedPrivateDeliveryFallback: false
    });

    expect(firstPromptObserved).toBe(true);
    const startInput = startFlowForIdentity.mock.calls[0]![0];
    expect(startInput.actorIdentityId).toBe('identity-creator');
    expect(startInput).not.toHaveProperty('message');
    expect(startInput.initialData).toEqual({ profile: 'climbing' });
    expect(fixture.registerCompletionHandlers).toHaveBeenCalledOnce();
  });

  it('returns the original session for a duplicate automatic trigger without starting again', async () => {
    const fixture = createFixture({
      inspectResult: {
        kind: 'duplicate',
        session: sessionSnapshot('existing-flow')
      }
    });

    await expect(fixture.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'scope-member:transition-1',
      origin: { chatId: 'announce@g.us', context: 'group' }
    })).resolves.toEqual({
      kind: 'started',
      flowSessionId: 'existing-flow',
      deduplicated: true,
      usedPrivateDeliveryFallback: false
    });
    expect(fixture.startFlowForIdentity).not.toHaveBeenCalled();
  });

  it('defers an automatic trigger when an unrelated private flow is active', async () => {
    const fixture = createFixture({
      inspectResult: {
        kind: 'conflict',
        session: sessionSnapshot('unrelated-flow')
      }
    });

    await expect(fixture.starter.preflightAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'scope-member:transition-2'
    })).resolves.toEqual({
      kind: 'unavailable',
      reason: 'active_private_flow',
      flowSessionId: 'unrelated-flow'
    });
    expect(fixture.startFlowForIdentity).not.toHaveBeenCalled();
  });
});

function createFixture(options: {
  dataStore?: MemoryPluginDataStore | undefined;
  startFlowForIdentity?: ReturnType<typeof vi.fn> | undefined;
  inspectResult?: Record<string, unknown> | undefined;
} = {}) {
  const dataStore = options.dataStore ?? new MemoryPluginDataStore();
  const i18n = new I18nService();
  i18n.registerDefaultCatalog('en', eventsManifest.messageNamespace, eventsManifest.defaultMessages);
  const actor = identityAddressResolution(
    'creator@c.us',
    ['creator@c.us', 'creator@lid'],
    'creator@c.us',
    'Alice',
    'identity-creator'
  );
  const inspectIdentityFlowStart = vi.fn(async () => options.inspectResult ?? { kind: 'available' });
  const startFlowForIdentity = options.startFlowForIdentity ?? vi.fn(async () => ({
    flowSessionId: 'flow-session-1'
  }));
  const explainPermission = vi.fn(async () => ({ allowed: true, reasons: [] }));
  const registerCompletionHandlers = vi.fn();
  const starter = new EventCreationFlowStarter({
    flowEngine: {
      inspectIdentityFlowStart,
      startFlowForIdentity
    } as never,
    dataStore,
    i18n,
    configFor: vi.fn(async () => ({ enabled: true, timezone: 'Europe/Lisbon' })),
    enabledFor: vi.fn(async () => true),
    resolveStableIdentityById: vi.fn(async () => actor),
    communityAnnouncementGroupWidForScope: vi.fn(async () => 'announce@g.us'),
    explainPermission
  }, registerCompletionHandlers);
  return {
    starter,
    dataStore,
    explainPermission,
    inspectIdentityFlowStart,
    startFlowForIdentity,
    registerCompletionHandlers
  };
}

function sessionSnapshot(id: string) {
  return {
    id,
    flowType: 'test.flow',
    status: FlowSessionStatus.ACTIVE,
    chatId: 'creator@c.us',
    conversationChatId: 'creator@c.us',
    identityId: 'identity-creator',
    scopeId: 'scope-1',
    state: { currentStepId: 'step', history: [], data: {} },
    expiresAt: new Date('2026-08-05T12:30:00.000Z')
  };
}
