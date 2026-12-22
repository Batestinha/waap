import { FlowSessionStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { HistoricalI18n as I18nService } from '../../../fixtures/historicalHost';
import {
  EventCreationFlowStarter,
  eventDraftKey,
  registerEventCreationFlowDefinitionResolver,
  type EventDraft
} from '../../../../.cache/official-plugin-tests/community-events/src/eventCreationFlowStarter';
import { eventsManifest, EVENTS_PLUGIN_ID } from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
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
        schemaVersion: 2,
        actorIdentityId: 'identity-creator',
        prefill: { answers: {} },
        initialData: { profile: 'climbing' }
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
    expect(startInput.initialData).toEqual({ __eventFlowVersion: 2, profile: 'climbing' });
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
    expect(fixture.ensureDefinitionForSession).not.toHaveBeenCalled();
    expect(fixture.ensureInitialPromptDelivered).toHaveBeenCalledWith('existing-flow');
  });

  it('keeps a duplicate automatic trigger pending until its durable initial prompt is delivered', async () => {
    const fixture = createFixture({
      inspectResult: {
        kind: 'duplicate',
        session: sessionSnapshot('existing-flow')
      },
      initialPromptDelivered: false
    });

    await expect(fixture.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'scope-member:transition-1',
      origin: { chatId: 'announce@g.us', context: 'group' },
      includeSuggestionRefusalNotice: true
    })).resolves.toEqual({
      kind: 'unavailable',
      reason: 'flow_recovery_unavailable',
      flowSessionId: 'existing-flow'
    });
    expect(fixture.ensureInitialPromptDelivered).toHaveBeenCalledWith('existing-flow');
  });

  it('also waits for durable initial delivery when session creation loses an idempotency race', async () => {
    const startFlowForIdentity = vi.fn(async () => ({
      flowSessionId: 'raced-flow',
      deduplicated: true
    }));
    const fixture = createFixture({
      startFlowForIdentity,
      initialPromptDelivered: false
    });

    await expect(fixture.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'scope-member:raced-transition',
      origin: { chatId: 'announce@g.us', context: 'group' },
      includeSuggestionRefusalNotice: true
    })).resolves.toEqual({
      kind: 'unavailable',
      reason: 'flow_recovery_unavailable',
      flowSessionId: 'raced-flow'
    });
    expect(fixture.ensureDefinitionForSession).not.toHaveBeenCalled();
    expect(fixture.ensureInitialPromptDelivered).toHaveBeenCalledWith('raced-flow');
  });

  it('accepts exact delivered duplicates without requiring a recoverable definition', async () => {
    const fixture = createFixture({
      inspectResult: {
        kind: 'duplicate',
        session: sessionSnapshot('existing-flow')
      },
      recoveredDefinition: undefined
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
    expect(fixture.ensureDefinitionForSession).not.toHaveBeenCalled();
    expect(fixture.ensureInitialPromptDelivered).toHaveBeenCalledWith('existing-flow');
  });

  it('accepts an inactive duplicate only when its durable initial delivery is proven', async () => {
    const fixture = createFixture({
      inspectResult: {
        kind: 'duplicate',
        session: {
          ...sessionSnapshot('completed-flow'),
          status: FlowSessionStatus.COMPLETED
        }
      }
    });

    await expect(fixture.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'scope-member:transition-completed',
      origin: { chatId: 'announce@g.us', context: 'group' }
    })).resolves.toEqual({
      kind: 'started',
      flowSessionId: 'completed-flow',
      deduplicated: true,
      usedPrivateDeliveryFallback: false
    });
    expect(fixture.ensureDefinitionForSession).not.toHaveBeenCalled();
    expect(fixture.ensureInitialPromptDelivered).toHaveBeenCalledWith('completed-flow');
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

  it('freezes the configured refusal notice only for opted-in suggestion starts', async () => {
    const fixture = createFixture({
      config: {
        enabled: true,
        timezone: 'Europe/Lisbon',
        subgroupSuggestionConversion: {
          policy: 'auto_convert',
          preFlowNotice: {
            enabled: true,
            template: 'This suggestion will be refused; create the event here instead.'
          }
        }
      }
    });

    await fixture.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'suggestion:with-notice',
      origin: { chatId: 'announce@g.us', context: 'group' },
      includeSuggestionRefusalNotice: true
    });
    await fixture.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'automatic:without-notice',
      origin: { chatId: 'announce@g.us', context: 'group' }
    });

    expect(fixture.startFlowForIdentity.mock.calls[0]?.[0]).toMatchObject({
      initialPromptPreface: 'This suggestion will be refused; create the event here instead.'
    });
    const prefacedDefinition = fixture.startFlowForIdentity.mock.calls[0]?.[0].definition;
    expect(prefacedDefinition.initialStepId).toBe('event-span');
    expect(prefacedDefinition.steps[prefacedDefinition.initialStepId]).toMatchObject({
      kind: 'choice'
    });
    expect(fixture.startFlowForIdentity.mock.calls[1]?.[0]).not.toHaveProperty(
      'initialPromptPreface'
    );
  });

  it('localizes and renders conditional suggestion notices, including intentional suppression', async () => {
    const localized = createFixture({
      config: {
        enabled: true,
        timezone: 'Europe/Lisbon',
        subgroupSuggestionConversion: {
          policy: 'auto_convert',
          preFlowNotice: { enabled: true }
        }
      }
    });
    const english = localized.i18n.translator('en');
    vi.spyOn(localized.i18n, 'resolveIdentityLocale').mockResolvedValue({
      locale: 'pt-PT',
      source: 'DEFAULT',
      languagePackScopes: []
    });
    vi.spyOn(localized.i18n, 'translator').mockReturnValue((key, params) =>
      key === 'official.community-events.subgroupSuggestionConversion.preFlowNotice.template'
        ? '{{#if creatorDisplayName}}Olá {creatorDisplayName}. Vamos criar o evento.{{/if}}'
        : english(key, params)
    );

    await localized.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'suggestion:localized-notice',
      origin: { chatId: 'announce@g.us', context: 'group' },
      includeSuggestionRefusalNotice: true
    });
    expect(localized.startFlowForIdentity.mock.calls[0]?.[0]).toMatchObject({
      initialPromptPreface: 'Olá Alice. Vamos criar o evento.'
    });

    const suppressed = createFixture({
      config: {
        enabled: true,
        timezone: 'Europe/Lisbon',
        subgroupSuggestionConversion: {
          policy: 'auto_convert',
          preFlowNotice: {
            enabled: true,
            template: '{{#if creatorDisplayName}}{{/if}}'
          }
        }
      }
    });
    await suppressed.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'suggestion:suppressed-notice',
      origin: { chatId: 'announce@g.us', context: 'group' },
      includeSuggestionRefusalNotice: true
    });
    expect(suppressed.startFlowForIdentity.mock.calls[0]?.[0]).not.toHaveProperty('initialPromptPreface');
  });

  it('reconstructs an exact event definition and completion handlers from a durable draft', async () => {
    const dataStore = new MemoryPluginDataStore();
    const startFlowForIdentity = vi.fn(async (input: any) => {
      await input.onSessionCreated({
        id: 'flow-session-recovered',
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
      return { flowSessionId: 'flow-session-recovered' };
    });
    const fixture = createFixture({ dataStore, startFlowForIdentity });
    await fixture.starter.startAutomatic({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey: 'scope-member:transition-recovered',
      origin: { chatId: 'announce@g.us', context: 'group' }
    });
    const draft = await dataStore.get<EventDraft>(
      eventDraftKey('scope-1', 'flow-session-recovered')
    );
    expect(draft).toBeDefined();

    let registration: any;
    const recoveringFlowEngine = {
      registerDefinitionResolver: vi.fn((input: any) => {
        registration = input;
      })
    };
    const completionHandlers = vi.fn();
    registerEventCreationFlowDefinitionResolver({
      flowEngine: recoveringFlowEngine as never,
      dataStore,
      i18n: fixture.i18n
    }, completionHandlers);

    const recovered = await registration.resolve({
      ...sessionSnapshot('flow-session-recovered'),
      flowType: draft!.flowType
    });
    expect(recoveringFlowEngine.registerDefinitionResolver).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: EVENTS_PLUGIN_ID,
        flowTypePrefix: 'official.community-events.create.'
      })
    );
    expect(recovered).toMatchObject({
      flowType: draft!.flowType,
      initialStepId: 'event-span'
    });
    expect(completionHandlers).toHaveBeenCalledWith(
      draft!.flowType,
      draft!.profiles,
      expect.any(Function)
    );

    await expect(registration.resolve({
      ...sessionSnapshot('flow-session-recovered'),
      flowType: draft!.flowType,
      identityId: 'identity-other'
    })).rejects.toThrow(/does not match its session/i);
  });
});

function createFixture(options: {
  dataStore?: MemoryPluginDataStore | undefined;
  startFlowForIdentity?: ReturnType<typeof vi.fn> | undefined;
  inspectResult?: Record<string, unknown> | undefined;
  recoveredDefinition?: Record<string, unknown> | undefined;
  initialPromptDelivered?: boolean | undefined;
  config?: Record<string, unknown> | undefined;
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
  const ensureDefinitionForSession = vi.fn(async () => options.recoveredDefinition === undefined
    && Object.prototype.hasOwnProperty.call(options, 'recoveredDefinition')
    ? undefined
    : options.recoveredDefinition ?? { flowType: 'official.community-events.create.recovered' });
  const ensureInitialPromptDelivered = vi.fn(async () => options.initialPromptDelivered ?? true);
  const registerCompletionHandlers = vi.fn();
  const starter = new EventCreationFlowStarter({
    flowEngine: {
      inspectIdentityFlowStart,
      startFlowForIdentity,
      ensureDefinitionForSession,
      ensureInitialPromptDelivered
    } as never,
    dataStore,
    i18n,
    configFor: vi.fn(async () => options.config ?? ({ enabled: true, timezone: 'Europe/Lisbon' })),
    enabledFor: vi.fn(async () => true),
    resolveStableIdentityById: vi.fn(async () => actor),
    communityAnnouncementGroupWidForScope: vi.fn(async () => 'announce@g.us'),
    explainPermission
  }, registerCompletionHandlers);
  return {
    starter,
    i18n,
    dataStore,
    explainPermission,
    inspectIdentityFlowStart,
    startFlowForIdentity,
    ensureDefinitionForSession,
    ensureInitialPromptDelivered,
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
    expiresAt: new Date(Date.now() + 30 * 60_000)
  };
}
