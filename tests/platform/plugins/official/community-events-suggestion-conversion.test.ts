import { bindHostPluginJobs } from './testUtils';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { CommunityGroupSuggestion } from '../../../../src/platform/transport/transportTypes';
import {
  eventsDatabases,
  EVENTS_PLUGIN_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import { eventsDatabase } from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  getEventSuggestionConversion
} from '../../../../.cache/official-plugin-tests/community-events/src/suggestionConversionStore';
import {
  handleEventSuggestionReconcileJob,
  recoverEventSuggestionConversionJobs,
  reconcileEventSuggestionsForScope
} from '../../../../.cache/official-plugin-tests/community-events/src/suggestionConversion';
import type {
  AutomaticEventCreationStartInput
} from '../../../../.cache/official-plugin-tests/community-events/src/eventCreationFlowStarter';

describe('official.community-events subgroup suggestion conversion', () => {
  let rootDir: string;
  let registry: PluginDatabaseRegistry;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-event-suggestion-flow-'));
    const options = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...options,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    registry = createPluginDatabaseRegistry(options);
  });

  afterEach(async () => {
    registry.closeAll();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('starts a blank identity-owned event flow before rejecting the exact suggestion', async () => {
    const suggestion = exactSuggestion();
    const harness = runtimeHarness(registry, [suggestion]);
    const startAutomatic = vi.fn(async (_input: AutomaticEventCreationStartInput) => ({
      kind: 'started' as const,
      flowSessionId: 'flow-1',
      usedPrivateDeliveryFallback: false
    }));

    const result = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      now: new Date('2026-08-05T10:00:00.000Z'),
      starter: { startAutomatic }
    });

    expect(startAutomatic).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      actorIdentityId: 'identity-creator',
      externalIdempotencyKey:
        'official.community-events:suggestion:scope-1:community@g.us:suggested@g.us:creator@lid',
      origin: { chatId: 'community@g.us', context: 'group' },
      includeSuggestionRefusalNotice: true
    });
    expect(startAutomatic.mock.calls[0]?.[0]).not.toHaveProperty('prefill');
    expect(startAutomatic.mock.calls[0]?.[0]).not.toHaveProperty('title');
    expect(harness.reject).toHaveBeenCalledWith(suggestion, 'joined-child@g.us');
    expect(startAutomatic.mock.invocationCallOrder[0]).toBeLessThan(
      harness.reject.mock.invocationCallOrder[0]!
    );
    expect(result).toMatchObject({ flowsStarted: 1, rejected: 1, failed: 0 });
    expect(getEventSuggestionConversion(eventsDatabase(registry), conversionKey())).toMatchObject({
      creatorIdentityId: 'identity-creator',
      flowSessionId: 'flow-1',
      status: 'completed'
    });
  });

  it('leaves the native suggestion pending when a private flow cannot start', async () => {
    const harness = runtimeHarness(registry, [exactSuggestion()]);
    const startAutomatic = vi.fn(async (_input: AutomaticEventCreationStartInput) => ({
      kind: 'unavailable' as const,
      reason: 'active_private_flow' as const,
      flowSessionId: 'unrelated-flow'
    }));

    const result = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      starter: { startAutomatic }
    });

    expect(harness.reject).not.toHaveBeenCalled();
    expect(result.deferred).toBe(1);
    expect(getEventSuggestionConversion(eventsDatabase(registry), conversionKey())).toMatchObject({
      status: 'observed',
      lastError: 'event flow unavailable: active_private_flow'
    });
  });

  it('rejects the exact suggestion after recovering a completed duplicate whose delivered start was not ledgered', async () => {
    const suggestion = exactSuggestion();
    const harness = runtimeHarness(registry, [suggestion]);
    const startAutomatic = vi.fn<(
      input: AutomaticEventCreationStartInput
    ) => Promise<{
      kind: 'started';
      flowSessionId: string;
      usedPrivateDeliveryFallback: boolean;
      deduplicated?: boolean;
    }>>()
      .mockRejectedValueOnce(new Error(
        'process exited after initial prompt delivery but before conversion ledger update'
      ))
      .mockResolvedValueOnce({
        kind: 'started',
        flowSessionId: 'completed-flow',
        usedPrivateDeliveryFallback: false,
        deduplicated: true
      });

    const interrupted = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      now: new Date('2026-08-05T10:00:00.000Z'),
      starter: { startAutomatic }
    });

    expect(interrupted).toMatchObject({ flowsStarted: 0, rejected: 0, failed: 1 });
    expect(harness.reject).not.toHaveBeenCalled();
    expect(getEventSuggestionConversion(eventsDatabase(registry), conversionKey())).toMatchObject({
      status: 'observed',
      creatorIdentityId: 'identity-creator'
    });

    const recovered = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      now: new Date('2026-08-05T10:01:00.000Z'),
      starter: { startAutomatic }
    });

    expect(recovered).toMatchObject({ flowsStarted: 1, rejected: 1, failed: 0 });
    expect(startAutomatic).toHaveBeenCalledTimes(2);
    expect(startAutomatic.mock.calls[1]?.[0]).toMatchObject({
      externalIdempotencyKey:
        'official.community-events:suggestion:scope-1:community@g.us:suggested@g.us:creator@lid',
      includeSuggestionRefusalNotice: true
    });
    expect(harness.reject).toHaveBeenCalledOnce();
    expect(harness.reject).toHaveBeenCalledWith(suggestion, 'joined-child@g.us');
    expect(startAutomatic.mock.invocationCallOrder[1]).toBeLessThan(
      harness.reject.mock.invocationCallOrder[0]!
    );
    expect(getEventSuggestionConversion(eventsDatabase(registry), conversionKey())).toMatchObject({
      status: 'completed',
      flowSessionId: 'completed-flow'
    });
  });

  it('settles an uncertain rejection by authoritative absence without duplicating the flow', async () => {
    const suggestion = exactSuggestion();
    const harness = runtimeHarness(registry, [suggestion]);
    harness.reject.mockRejectedValueOnce(new Error('connection closed after write'));
    const startAutomatic = vi.fn(async (_input: AutomaticEventCreationStartInput) => ({
      kind: 'started' as const,
      flowSessionId: 'flow-1',
      usedPrivateDeliveryFallback: false
    }));

    const first = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      starter: { startAutomatic }
    });
    expect(first).toMatchObject({ flowsStarted: 1, failed: 1, rejected: 0 });
    expect(getEventSuggestionConversion(eventsDatabase(registry), conversionKey())).toMatchObject({
      status: 'reject_outcome_unknown',
      flowSessionId: 'flow-1'
    });

    harness.setCurrentCommunityJid('replacement-community@g.us');
    harness.setSuggestions([]);
    harness.context.resolveIdentityAddress = vi.fn(async () => {
      throw new Error('identity provider temporarily unavailable');
    });
    const second = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      starter: { startAutomatic }
    });
    expect(second.rejected).toBe(1);
    expect(startAutomatic).toHaveBeenCalledTimes(1);
    expect(harness.context.resolveIdentityAddress).not.toHaveBeenCalled();
    expect(harness.resolveTarget).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      communityJid: 'community@g.us'
    });
    expect(getEventSuggestionConversion(eventsDatabase(registry), conversionKey())).toMatchObject({
      status: 'completed',
      flowSessionId: 'flow-1'
    });
  });

  it('does not enumerate or mutate suggestions while the scoped policy is off', async () => {
    const harness = runtimeHarness(registry, [exactSuggestion()], 'off');
    const result = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      starter: { startAutomatic: vi.fn(async (_input: AutomaticEventCreationStartInput) => ({
        kind: 'unavailable' as const,
        reason: 'plugin_disabled' as const
      })) }
    });
    expect(result.listed).toBe(0);
    expect(harness.list).not.toHaveBeenCalled();
    expect(harness.reject).not.toHaveBeenCalled();
  });

  it('keeps a low-cost reconciler heartbeat seeded while conversion is off', async () => {
    const harness = runtimeHarness(registry, [], 'off');
    const add = vi.fn(async () => undefined);
    harness.context.queue = { add } as never;

    await expect(recoverEventSuggestionConversionJobs(
      harness.context,
      new Date('2026-08-05T10:00:00.000Z')
    )).resolves.toBe(1);
    expect(add).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({
        type: 'plugin.job',
        payload: expect.objectContaining({
          pluginId: EVENTS_PLUGIN_ID,
          jobName: 'event.suggestionReconcile',
          scopeId: 'scope-1'
        })
      }),
      expect.objectContaining({
        jobId: expect.stringContaining('event.suggestionReconcile%3Ascope-1%3A')
      })
    );
  });

  it('reschedules the heartbeat without listing suggestions while conversion stays off', async () => {
    const harness = runtimeHarness(registry, [], 'off');
    const add = vi.fn(async () => undefined);
    harness.context.queue = { add } as never;

    await handleEventSuggestionReconcileJob(harness.context, {
      pluginId: EVENTS_PLUGIN_ID,
      scopeId: 'scope-1',
      jobName: 'event.suggestionReconcile',
      payload: {},
      runAt: new Date('2026-08-05T08:00:00.000Z'),
      receivedAt: new Date('2026-08-05T10:00:00.000Z')
    });

    expect(harness.list).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledOnce();
  });

  it('advances beyond completed records when more suggestions exist than the per-run limit', async () => {
    const suggestions = Array.from({ length: 11 }, (_, index) => exactSuggestion({
      childGroupJid: `suggested-${index + 1}@g.us`
    }));
    const harness = runtimeHarness(registry, suggestions);
    const startAutomatic = vi.fn(async (input: AutomaticEventCreationStartInput) => ({
      kind: 'started' as const,
      flowSessionId: `flow-${input.externalIdempotencyKey.split(':').at(-1)}`,
      usedPrivateDeliveryFallback: false
    }));

    const first = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      starter: { startAutomatic }
    });
    const second = await reconcileEventSuggestionsForScope(harness.context, {
      scopeId: 'scope-1',
      starter: { startAutomatic }
    });

    expect(first.flowsStarted).toBe(10);
    expect(second.flowsStarted).toBe(1);
    expect(startAutomatic).toHaveBeenCalledTimes(11);
    expect(harness.reject).toHaveBeenCalledTimes(11);
    expect(getEventSuggestionConversion(eventsDatabase(registry), {
      scopeId: 'scope-1',
      communityJid: 'community@g.us',
      suggestedGroupJid: 'suggested-11@g.us',
      suggestionCreatorJid: 'creator@lid'
    })).toMatchObject({ status: 'completed' });
  });
});

function runtimeHarness(
  databases: PluginDatabaseRegistry,
  suggestions: CommunityGroupSuggestion[],
  policy: 'off' | 'auto_convert' = 'auto_convert'
) {
  let currentSuggestions = suggestions;
  let currentCommunityJid = 'community@g.us';
  const list = vi.fn(async (communityJid: string) =>
    currentSuggestions.filter((suggestion) => suggestion.communityJid === communityJid));
  const reject = vi.fn(async () => ({ status: 'rejected' as const }));
  const resolveTarget = vi.fn(async (input: { scopeId: string; communityJid?: string }) => {
    const communityJid = input.communityJid ?? currentCommunityJid;
    return {
      communityJid,
      joinedSubgroupHintJid: communityJid === 'community@g.us'
        ? 'joined-child@g.us'
        : `joined-${communityJid}`
    };
  });
  const audit = { record: vi.fn(async () => undefined) };
  const context = bindHostPluginJobs({
    pluginId: EVENTS_PLUGIN_ID,
    manifest: {} as never,
    config: {} as never,
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as never,
    audit,
    dataStore: memoryDataStore(),
    ephemeralStore: {} as never,
    databases,
    queue: {} as never,
    i18n: {} as never,
    flowEngine: {} as never,
    configFor: vi.fn(async () => ({
      enabled: true,
      timezone: 'Europe/Lisbon',
      subgroupSuggestionConversion: { policy }
    })),
    enabledFor: vi.fn(async () => true),
    resolveCommunitySuggestionTarget: resolveTarget,
    communityAnnouncementGroupWidForScope: vi.fn(async () => 'announcements@g.us'),
    botCapabilitiesFor: vi.fn(async () => ({
      botIsMember: true,
      botIsAdmin: true,
      botIsSuperAdmin: false,
      canSend: true,
      canChangeInfo: true,
      canAddMembers: true,
      canRemoveMembers: true,
      canPromoteDemote: true,
      canDeleteMessages: true,
      canApproveMembers: true,
      canManageInvite: true,
      canSetSubject: true,
      canSetDescription: true
    })),
    listCommunityGroupSuggestions: list,
    rejectCommunityGroupSuggestion: reject,
    resolveIdentityAddress: vi.fn(async () => stableCreator()),
    resolveStableIdentityById: vi.fn(async () => stableCreator()),
    explainPermission: vi.fn(async () => ({ allowed: true, reasons: [] }))
  }) as unknown as PluginRuntimeContext;
  return {
    context,
    list,
    reject,
    audit,
    resolveTarget,
    setSuggestions(next: CommunityGroupSuggestion[]) {
      currentSuggestions = next;
    },
    setCurrentCommunityJid(next: string) {
      currentCommunityJid = next;
    }
  };
}

function exactSuggestion(
  overrides: Partial<CommunityGroupSuggestion> = {}
): CommunityGroupSuggestion {
  return {
    communityJid: 'community@g.us',
    childGroupJid: 'suggested@g.us',
    creatorJid: 'creator@lid',
    creatorPnJid: '351900000000@s.whatsapp.net',
    ...overrides
  };
}

function stableCreator() {
  return {
    identityId: 'identity-creator',
    originalWid: 'creator@lid',
    deliveryChatId: 'creator@lid',
    canonicalWid: '351900000000@c.us',
    mentionWid: 'creator@lid',
    addressBookWid: '351900000000@c.us',
    phoneWid: '351900000000@c.us',
    phoneNumber: '351900000000',
    lidWid: 'creator@lid',
    phoneWids: ['351900000000@c.us'],
    lidWids: ['creator@lid'],
    aliases: ['creator@lid', '351900000000@c.us'],
    dedupeKey: 'identity:identity-creator'
  };
}

function conversionKey() {
  return {
    scopeId: 'scope-1',
    communityJid: 'community@g.us',
    suggestedGroupJid: 'suggested@g.us',
    suggestionCreatorJid: 'creator@lid'
  };
}

function memoryDataStore() {
  const values = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    list: async () => [],
    accountScopeIds: async () => ['scope-1'],
    set: async (key: string, value: unknown) => {
      values.set(key, value);
    },
    delete: async (key: string) => values.delete(key) ? 1 : 0
  };
}
