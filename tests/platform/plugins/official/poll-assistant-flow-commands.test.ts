import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowSessionSnapshot } from '../../../../src/adminBot/flows/flowEngine';
import type { FlowState } from '../../../../src/adminBot/flows/flowTypes';
import type { CommandContext, CommandHandler } from '../../../../src/adminBot/router/commandRouter';
import type { StableIdentityAddressResolution } from '../../../../src/platform/identity/identityAddressService';
import type { TranslateFn } from '../../../../src/platform/i18n';
import type { PluginDataStore } from '../../../../src/platform/pluginRuntime/manager/pluginDataStore';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabase,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginCommandContext } from '../../../../src/platform/pluginRuntime/types';
import type { TransportAdapter } from '../../../../src/platform/transport/transportTypes';
import {
  POLL_CREATION_CANCELLATION_WORKFLOW_ID,
  registerPollAssistantCancellations,
  registerPollAssistantCommands
} from '../../../../src/plugins/official/poll-assistant/commands';
import {
  POLL_ASSISTANT_PLUGIN_ID,
  pollAssistantDatabases
} from '../../../../src/plugins/official/poll-assistant/database';
import {
  createPollCreationFlowDefinition,
  pollDefinitionFromCreationAnswers,
  restorePollCreationFlowDefinition,
  type PollCreationAnswers,
  type PollCreationFlowPreferences
} from '../../../../src/plugins/official/poll-assistant/flow';
import {
  pollCreationDraftKey,
  pollCreationDraftSchema,
  type PollCreationDraft
} from '../../../../src/plugins/official/poll-assistant/flowStarter';
import {
  createPoll,
  getPollAggregate,
  getPollDelivery,
  pollsDatabase
} from '../../../../src/plugins/official/poll-assistant/store';

const SCOPE_ID = 'scope-1';
const GROUP_ID = 'group-stable-1';
const GROUP_WID = 'group-1@g.us';
const CREATOR_ID = 'identity-creator';
const CREATED_AT = '2026-08-10T09:00:00.000Z';

const preferences: PollCreationFlowPreferences = {
  timezone: 'Europe/Lisbon',
  maxDeadlineMinutes: 31 * 24 * 60,
  defaultClosing: { kind: 'deadline', durationMinutes: 60 },
  defaultQuorum: { kind: 'none' }
};

describe('official.poll-assistant guided flow', () => {
  it('restores a deterministic recipe, rejects rendered wire-label collisions, and materializes stable IDs', () => {
    const definition = createPollCreationFlowDefinition({
      t: keyTranslator,
      preferences,
      flowInstanceId: 'poll-stable',
      initialData: {}
    });
    const restored = restorePollCreationFlowDefinition({
      flowType: definition.flowType,
      t: keyTranslator,
      preferences,
      initialData: {}
    });

    expect(restored.flowType).toBe(definition.flowType);
    expect(restored.initialStepId).toBe(definition.initialStepId);
    expect(restored.steps.purpose?.prompt).toBe(definition.steps.purpose?.prompt);

    const optionStep = restored.steps['decide-options'];
    expect(optionStep?.resolveInput?.({
      definition: restored,
      step: optionStep,
      state: emptyState('decide-options'),
      input: '2) A\nA'
    })).toEqual({
      status: 'error',
      reply: 'official.poll-assistant.flow.options.invalid'
    });

    const answers: PollCreationAnswers = {
      purpose: 'decide',
      question: 'Which route?',
      options: [{ label: 'North' }, { label: 'South' }],
      rule: { purpose: 'decide', kind: 'plurality' },
      closing: { kind: 'after_publish_duration', durationMinutes: 60 },
      quorum: { kind: 'percentage', minimumTurnoutBasisPoints: 5_000 },
      tiePolicy: 'no_decision'
    };
    const first = pollDefinitionFromCreationAnswers({ pollId: 'poll-stable', answers });
    const retry = pollDefinitionFromCreationAnswers({ pollId: 'poll-stable', answers });
    expect(retry).toEqual(first);
    expect(first.options.map((option) => option.id)).toEqual([
      'poll-stable:option:1',
      'poll-stable:option:2'
    ]);
    expect(first.closing).toEqual({
      kind: 'deadline',
      deadline: { mode: 'after_publish', durationMinutes: 60 }
    });
  });
});

describe('official.poll-assistant command durability and authorization', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('dispatches bare /poll to creation and applies current member-creation policy at completion', async () => {
    const database = await openDatabase(roots, registries);
    const harness = commandHarness(database.registry);
    harness.explainPermission.mockImplementation(async (input) => ({
      allowed: input.allowCurrentManagedGroupMember === true,
      reason: input.allowCurrentManagedGroupMember ? 'member-allowed' : 'member-disabled'
    }));
    registerPollAssistantCommands(harness.context);

    const response = await requiredRoute(harness, 'poll:*')(commandContext(CREATOR_ID));
    expect(response).toEqual({
      handled: true,
      text: 'actor:official.poll-assistant.startedPrivate'
    });
    expect(harness.flowEngine.startFlowForIdentity).toHaveBeenCalledOnce();

    harness.currentConfig = { enabled: true, allowMemberCreation: false };
    harness.setConfirmedSnapshot();
    const draft = harness.draft()!;
    const handled = await harness.completionHandler()(
      completionLock(harness.snapshot!.id),
      harness.transport as unknown as TransportAdapter
    );

    expect(handled).toBe(true);
    expect(harness.explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      action: 'polls.create'
    }));
    expect(harness.explainPermission.mock.calls[0]?.[0]).not.toHaveProperty(
      'allowCurrentManagedGroupMember'
    );
    expect(getPollAggregate(database.db, draft.pollId)).toBeUndefined();
    expect(harness.transport.sendText).toHaveBeenCalledWith(
      expect.any(String),
      'actor:official.poll-assistant.permissionDenied',
      expect.any(Object)
    );
  });

  it('reuses the committed aggregate and identical publish job after enqueue failure', async () => {
    const database = await openDatabase(roots, registries);
    const harness = commandHarness(database.registry);
    harness.queue.add
      .mockRejectedValueOnce(new Error('queue unavailable'))
      .mockResolvedValueOnce(undefined);
    registerPollAssistantCommands(harness.context);
    await requiredRoute(harness, 'poll:*')(commandContext(CREATOR_ID));
    harness.setConfirmedSnapshot();
    const draft = harness.draft()!;
    const handler = harness.completionHandler();
    const lock = completionLock(harness.snapshot!.id);

    await expect(handler(lock, harness.transport as unknown as TransportAdapter))
      .rejects.toThrow('queue unavailable');
    const committed = getPollAggregate(database.db, draft.pollId);
    expect(committed).toMatchObject({
      poll: {
        id: draft.pollId,
        groupId: GROUP_ID,
        creatorIdentityId: CREATOR_ID,
        creatorWid: 'creator@s.whatsapp.net'
      },
      rounds: [{ id: draft.roundId, status: 'publish_pending' }]
    });

    harness.currentConfig = { enabled: false, allowMemberCreation: false };
    harness.explainPermission.mockResolvedValue({ allowed: false, reason: 'disabled' });
    await expect(handler(lock, harness.transport as unknown as TransportAdapter)).resolves.toBe(true);

    expect(getPollAggregate(database.db, draft.pollId)).toEqual(committed);
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
    expect(harness.queue.add.mock.calls[1]).toEqual(harness.queue.add.mock.calls[0]);
    expect(harness.queue.add.mock.calls[1]?.[1]).toMatchObject({
      payload: {
        pluginId: POLL_ASSISTANT_PLUGIN_ID,
        jobName: 'poll.publish',
        groupId: GROUP_ID,
        groupWid: GROUP_WID,
        payload: { pollId: draft.pollId, roundId: draft.roundId }
      }
    });
    expect(harness.queue.add.mock.calls[1]?.[2]).toMatchObject({
      jobId: `poll.publish%3A${draft.roundId.replaceAll(':', '%3A')}%3A1`
    });
    expect(harness.explainPermission).toHaveBeenCalledOnce();
    expect(harness.transport.getGroupCapabilities).toHaveBeenCalledOnce();
    expect(harness.flowEngine.acknowledgePromptLock).toHaveBeenCalledOnce();
    expect(harness.draft()).toBeUndefined();
  });

  it('cleans only authoritative Poll creation recipes for cancelled core flows', async () => {
    const harness = commandHarness();
    const matching = pollCreationDraftSchema.parse({
      schemaVersion: 1,
      flowSessionId: 'flow-cancelled',
      flowType: 'official.poll-assistant.create.poll-cancelled',
      pollId: 'poll-cancelled',
      roundId: 'round-cancelled',
      scopeId: SCOPE_ID,
      originGroupId: GROUP_ID,
      originGroupWid: GROUP_WID,
      originChatId: GROUP_WID,
      actorIdentityId: CREATOR_ID,
      actorWid: 'creator@s.whatsapp.net',
      actorLabel: 'Creator',
      locale: 'en',
      languagePackScopes: [],
      preferences,
      initialData: {},
      createdAt: CREATED_AT
    });
    const unrelated = { ...matching, flowSessionId: 'flow-other', pollId: 'poll-other' };
    await harness.dataStore.set(pollCreationDraftKey(SCOPE_ID, matching.flowSessionId), matching);
    await harness.dataStore.set(pollCreationDraftKey(SCOPE_ID, unrelated.flowSessionId), unrelated);
    const registration = registerPollAssistantCancellations(harness.context)[0]!;

    const result = await registration.cancel({
      actorIdentityId: CREATOR_ID,
      actorWid: matching.actorWid,
      scopeIds: [SCOPE_ID],
      cancelledFlows: [flowSnapshot(matching.flowSessionId, matching.flowType, CREATOR_ID)],
      message: commandContext(CREATOR_ID).message,
      actor: commandContext(CREATOR_ID).actor!
    });

    expect(result).toEqual({
      workflowId: POLL_CREATION_CANCELLATION_WORKFLOW_ID,
      cancelled: true
    });
    expect(await harness.dataStore.get(pollCreationDraftKey(SCOPE_ID, matching.flowSessionId)))
      .toBeUndefined();
    expect(await harness.dataStore.get(pollCreationDraftKey(SCOPE_ID, unrelated.flowSessionId)))
      .toEqual(unrelated);
  });

  it('allows creators and authorized managers while persisting group-localized deliveries', async () => {
    const database = await openDatabase(roots, registries);
    createStoredPoll(database.db, 'poll-creator', CREATOR_ID);
    createStoredPoll(database.db, 'poll-manager', 'identity-other');
    createStoredPoll(database.db, 'poll-denied', 'identity-other');
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);
    const cancel = requiredRoute(harness, 'poll:cancel');

    await expect(cancel(commandContext(CREATOR_ID, ['poll-creator', '--confirm'])))
      .resolves.toMatchObject({ handled: true });
    expect(harness.explainPermission).not.toHaveBeenCalled();
    expect(getPollDelivery(database.db, 'poll-assistant:cancel:poll-creator')?.text)
      .toBe('group:official.poll-assistant.delivery.cancelled');
    expect(harness.queue.add).toHaveBeenLastCalledWith(
      'plugin.job',
      expect.any(Object),
      expect.objectContaining({
        jobId: 'poll.deliver%3Apoll-assistant%3Acancel%3Apoll-creator%3A1'
      })
    );

    harness.explainPermission.mockResolvedValueOnce({ allowed: true, reason: 'manager' });
    await expect(cancel(commandContext('identity-manager', ['poll-manager', '--confirm'])))
      .resolves.toMatchObject({ handled: true });
    expect(harness.explainPermission).toHaveBeenLastCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-manager',
      action: 'polls.manage'
    }));
    expect(getPollDelivery(database.db, 'poll-assistant:cancel:poll-manager')?.text)
      .toBe('group:official.poll-assistant.delivery.cancelled');

    harness.explainPermission.mockResolvedValueOnce({ allowed: false, reason: 'denied' });
    const denied = await cancel(commandContext('identity-denied', ['poll-denied', '--confirm']));
    expect(denied.text).toBe('actor:official.poll-assistant.lifecyclePermissionDenied');
    expect(getPollAggregate(database.db, 'poll-denied')?.poll.status).toBe('active');
  });
});

function keyTranslator(key: string): string {
  return key;
}

function emptyState(currentStepId: string): FlowState {
  return { currentStepId, history: [], data: {} };
}

function stableIdentity(identityId: string): StableIdentityAddressResolution {
  const local = identityId === CREATOR_ID ? 'creator' : identityId.replace(/^identity-/, '');
  const wid = `${local}@s.whatsapp.net`;
  return {
    identityId,
    originalWid: wid,
    deliveryChatId: wid,
    canonicalWid: wid,
    mentionWid: wid,
    addressBookWid: wid,
    phoneWids: [wid],
    lidWids: [],
    aliases: [wid],
    dedupeKey: identityId,
    displayName: local
  };
}

function commandContext(identityId: string, args: string[] = []): CommandContext {
  const identity = stableIdentity(identityId);
  return {
    command: {
      namespace: 'poll',
      args,
      rawArgs: args.join(' '),
      mentions: [],
      rawBody: `/poll ${args.join(' ')}`.trim()
    },
    remainingArgs: args,
    message: {
      id: `message-${identityId}-${args.join('-') || 'create'}`,
      chatId: GROUP_WID,
      authorWid: identity.canonicalWid,
      senderWid: identity.canonicalWid,
      senderDisplayName: identity.displayName,
      fromMe: false,
      timestamp: new Date(CREATED_AT),
      type: 'text',
      body: '/poll',
      hasMedia: false,
      links: [],
      mentions: [],
      context: 'group'
    },
    transport: {} as TransportAdapter,
    actor: { wid: identity.canonicalWid, identityAddress: identity, fromMe: false },
    scopeId: SCOPE_ID,
    groupId: GROUP_ID,
    groupWid: GROUP_WID,
    locale: 'en',
    t: actorTranslator,
    targets: {}
  };
}

function actorTranslator(key: string): string {
  return `actor:${key}`;
}

function groupTranslator(key: string): string {
  return `group:${key}`;
}

function confirmedState(): FlowState {
  return {
    currentStepId: 'confirm',
    history: [],
    data: {
      purpose: ['decide'],
      'decide-question': 'Which route?',
      'decide-options': [{ label: 'North' }, { label: 'South' }],
      'decide-rule': ['plurality'],
      'decide-closing': ['duration'],
      'decide-duration': 60,
      'decide-quorum': ['none'],
      'decide-tie-policy': ['no_decision'],
      confirm: ['yes']
    }
  };
}

function flowSnapshot(id: string, flowType: string, identityId: string): FlowSessionSnapshot {
  return {
    id,
    flowType,
    status: 'ACTIVE',
    chatId: stableIdentity(identityId).canonicalWid,
    originChatId: GROUP_WID,
    conversationChatId: stableIdentity(identityId).canonicalWid,
    identityId,
    scopeId: SCOPE_ID,
    state: emptyState('purpose'),
    expiresAt: new Date('2026-08-10T10:00:00.000Z')
  };
}

function completionLock(flowSessionId: string) {
  return {
    flowPromptId: 'prompt-confirm',
    purpose: 'poll-completion',
    flowSessionId,
    stepId: 'confirm',
    voterIdentityId: CREATOR_ID,
    voterWid: 'creator@s.whatsapp.net',
    selectedOptions: [],
    selectionRule: 'SINGLE' as const
  };
}

function requiredRoute(harness: CommandHarness, key: string): CommandHandler {
  const handler = harness.routes.get(key);
  if (!handler) {
    throw new Error(`Missing test route ${key}`);
  }
  return handler;
}

interface CommandHarness {
  context: PluginCommandContext;
  routes: Map<string, CommandHandler>;
  dataStore: PluginDataStore;
  data: Map<string, unknown>;
  currentConfig: Record<string, unknown>;
  snapshot?: FlowSessionSnapshot | undefined;
  flowEngine: {
    startFlowForIdentity: ReturnType<typeof vi.fn>;
    acknowledgePromptLock: ReturnType<typeof vi.fn>;
  };
  queue: { add: ReturnType<typeof vi.fn> };
  transport: {
    getGroupCapabilities: ReturnType<typeof vi.fn>;
    sendText: ReturnType<typeof vi.fn>;
  };
  explainPermission: ReturnType<typeof vi.fn>;
  setConfirmedSnapshot(): void;
  completionHandler(): (lock: ReturnType<typeof completionLock>, transport: TransportAdapter) => Promise<boolean | void>;
  draft(): PollCreationDraft | undefined;
}

function commandHarness(registry?: PluginDatabaseRegistry): CommandHarness {
  const routes = new Map<string, CommandHandler>();
  const promptHandlers = new Map<string, (
    lock: ReturnType<typeof completionLock>,
    transport: TransportAdapter
  ) => Promise<boolean | void>>();
  const data = new Map<string, unknown>();
  const dataStore: PluginDataStore = {
    async get<T = unknown>(key: string) { return data.get(key) as T | undefined; },
    async list() { return []; },
    async set(key, value) { data.set(key, value); },
    async delete(key) { return data.delete(key) ? 1 : 0; }
  };
  const queue = { add: vi.fn().mockResolvedValue(undefined) };
  const transport = {
    getGroupCapabilities: vi.fn().mockResolvedValue({ botIsAdmin: true, canSend: true }),
    sendText: vi.fn().mockResolvedValue({ messageId: 'sent-1' })
  };
  const explainPermission = vi.fn().mockResolvedValue({ allowed: true, reason: 'allowed' });
  const harness = {
    routes,
    dataStore,
    data,
    currentConfig: { enabled: true, allowMemberCreation: true, maxActivePollsPerChat: 20 },
    snapshot: undefined as FlowSessionSnapshot | undefined,
    queue,
    transport,
    explainPermission,
    flowEngine: undefined as unknown as CommandHarness['flowEngine'],
    context: undefined as unknown as PluginCommandContext,
    setConfirmedSnapshot() {
      if (!harness.snapshot) throw new Error('No flow snapshot was started.');
      harness.snapshot = { ...harness.snapshot, state: confirmedState() };
    },
    completionHandler() {
      const handler = [...promptHandlers.values()][0];
      if (!handler) throw new Error('No completion handler was registered.');
      return handler;
    },
    draft() {
      const value = [...data.values()].find((candidate) => pollCreationDraftSchema.safeParse(candidate).success);
      const parsed = pollCreationDraftSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    }
  } satisfies CommandHarness;
  const flowEngine = {
    registerDefinitionResolver: vi.fn(),
    registerPromptHandler: vi.fn((purpose: string, handler: (
      lock: ReturnType<typeof completionLock>,
      activeTransport: TransportAdapter
    ) => Promise<boolean | void>) => {
      promptHandlers.set(purpose, handler);
    }),
    startFlowForIdentity: vi.fn(async (input: {
      definition: { flowType: string };
      actorIdentityId: string;
      scopeId?: string;
      origin: { chatId: string };
      onSessionCreated?: (session: FlowSessionSnapshot) => Promise<void> | void;
    }) => {
      const session = flowSnapshot('flow-1', input.definition.flowType, input.actorIdentityId);
      harness.snapshot = { ...session, originChatId: input.origin.chatId, scopeId: input.scopeId };
      await input.onSessionCreated?.(harness.snapshot);
      return { flowSessionId: session.id };
    }),
    ensureInitialPromptDelivered: vi.fn().mockResolvedValue(true),
    getSessionSnapshot: vi.fn(async () => harness.snapshot),
    acknowledgePromptLock: vi.fn().mockResolvedValue(true)
  };
  harness.flowEngine = flowEngine;
  const context = {
    router: {
      register(namespace: string, subcommand: string, metadataOrHandler: unknown, maybeHandler?: CommandHandler) {
        routes.set(`${namespace}:${subcommand}`, maybeHandler ?? metadataOrHandler as CommandHandler);
      }
    },
    permissions: {},
    config: {},
    flowEngine,
    queue,
    i18n: {
      resolveIdentityLocale: vi.fn().mockResolvedValue({ locale: 'en', languagePackScopes: [] }),
      translator: vi.fn((): TranslateFn => actorTranslator),
      translatorForScope: vi.fn(async (): Promise<TranslateFn> => groupTranslator)
    },
    pluginId: POLL_ASSISTANT_PLUGIN_ID,
    manifest: { pluginId: POLL_ASSISTANT_PLUGIN_ID },
    dataStore,
    ephemeralStore: {},
    ...(registry ? { databases: registry } : {}),
    configFor: vi.fn(async () => harness.currentConfig),
    setConfig: vi.fn(),
    enqueuePluginJob: vi.fn(),
    resolveStableIdentityById: vi.fn(async (identityId: string) => stableIdentity(identityId)),
    explainPermission
  } as unknown as PluginCommandContext;
  harness.context = context;
  return harness;
}

async function openDatabase(
  roots: string[],
  registries: PluginDatabaseRegistry[]
): Promise<{ db: PluginDatabase; registry: PluginDatabaseRegistry }> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'poll-assistant-flow-'));
  roots.push(rootDir);
  const options = {
    rootDir,
    whatsAppAccountId: 'account-1',
    pluginId: POLL_ASSISTANT_PLUGIN_ID,
    declarations: pollAssistantDatabases
  };
  await migratePluginDatabases({
    ...options,
    packageDir: path.resolve('src/plugins/official/poll-assistant')
  });
  const registry = createPluginDatabaseRegistry(options);
  registries.push(registry);
  return { db: pollsDatabase(registry), registry };
}

function createStoredPoll(db: PluginDatabase, pollId: string, creatorIdentityId: string): void {
  const definition = pollDefinitionFromCreationAnswers({
    pollId,
    answers: {
      purpose: 'decide',
      question: `Question ${pollId}`,
      options: [{ label: 'North' }, { label: 'South' }],
      rule: { purpose: 'decide', kind: 'plurality' },
      closing: { kind: 'manual' },
      quorum: { kind: 'none' },
      tiePolicy: 'no_decision'
    }
  });
  const creator = stableIdentity(creatorIdentityId);
  createPoll(db, {
    definition,
    scopeId: SCOPE_ID,
    chatId: GROUP_WID,
    groupId: GROUP_ID,
    creatorIdentityId,
    creatorWid: creator.canonicalWid,
    creatorLabel: creator.displayName ?? creator.canonicalWid,
    roundId: `${pollId}:round:1`,
    publishIdempotencyKey: `poll-assistant:publish:${pollId}:round:1`,
    maxActivePollsPerChat: 20,
    createdAt: CREATED_AT
  });
}
