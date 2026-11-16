import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginJobInput } from '../../../../packages/plugin-sdk/src/jobs';
import { enqueuePluginJob } from '../../../../src/platform/jobs/queue';
import type { FlowSessionSnapshot } from '../../../../src/adminBot/flows/flowEngine';
import type { FlowEngine } from '../../../../src/adminBot/flows/flowEngine';
import { attachPollOutcomeFlow } from '../../../../.cache/official-plugin-tests/poll-assistant/src/outcomeFlow';
import { workflowProgramSchema } from '../../../../src/platform/workflows/contracts';
import type { FlowState } from '../../../../src/adminBot/flows/flowTypes';
import type { CommandContext, CommandHandler } from '../../../../src/adminBot/router/commandRouter';
import type { StableIdentityAddressResolution } from '../../../../src/platform/identity/identityAddressService';
import type { TranslateFn } from '../../../../src/platform/i18n';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabase,
  type PluginDatabaseValue,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginCommandContext } from '../../../../src/platform/pluginRuntime/types';
import type { TransportAdapter } from '../../../../src/platform/transport/transportTypes';
import {
  POLL_CREATION_CANCELLATION_WORKFLOW_ID,
  registerPollAssistantCancellations,
  registerPollAssistantCommands
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/commands';
import {
  POLL_ASSISTANT_PLUGIN_ID,
  pollAssistantDatabases
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/database';
import { pollDefinitionSchema } from '../../../../.cache/official-plugin-tests/poll-assistant/src/domain';
import {
  createPollCreationFlowDefinition,
  pollCreationPresetInitialData,
  pollDefinitionFromCreationAnswers,
  restorePollCreationFlowDefinition,
  type PollCreationAnswers,
  type PollCreationFlowPreferences
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/flow';
import {
  POLL_CREATION_RECIPE_DATA_KEY,
  pollCreationRecipeFromSnapshot,
  pollCreationRecipeSchema,
  type PollCreationRecipe
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/flowStarter';
import {
  createPoll,
  getPollAggregate,
  getPollDelivery,
  PollActiveLimitReachedError,
  pollsDatabase
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/store';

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
      locale: 'en',
      preferences,
      flowInstanceId: 'poll-stable',
      initialData: {}
    });
    const restored = restorePollCreationFlowDefinition({
      flowType: definition.flowType,
      t: keyTranslator,
      locale: 'en',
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

    const thresholdStep = restored.steps['decide-threshold'];
    expect(thresholdStep?.resolveInput?.({
      definition: restored,
      step: thresholdStep,
      state: emptyState('decide-threshold'),
      input: '50,01'
    })).toEqual({ status: 'use-value', value: 5_001 });

    const countUnitStep = restored.steps['count-unit'];
    const hundredNonBmpCharacters = '💡'.repeat(100);
    expect(countUnitStep?.resolveInput?.({
      definition: restored,
      step: countUnitStep,
      state: emptyState('count-unit'),
      input: `  ${hundredNonBmpCharacters}  `
    })).toEqual({ status: 'use-value', value: hundredNonBmpCharacters });
    expect(countUnitStep?.resolveInput?.({
      definition: restored,
      step: countUnitStep,
      state: emptyState('count-unit'),
      input: '💡'.repeat(101)
    })).toEqual({
      status: 'error',
      reply: 'official.poll-assistant.flow.unit.invalid'
    });
    expect(pollDefinitionFromCreationAnswers({
      pollId: 'poll-count-unit',
      answers: {
        purpose: 'count',
        question: 'How many?',
        options: [
          { label: 'One', numericValue: 1 },
          { label: 'Two', numericValue: 2 }
        ],
        rule: { purpose: 'count', kind: 'sum', unit: hundredNonBmpCharacters },
        closing: { kind: 'manual' },
        quorum: { kind: 'none' },
        ballotDelivery: 'group',
        voterDisclosure: 'named'
      }
    }).rule).toEqual({ kind: 'sum', unit: hundredNonBmpCharacters });

    const answers: PollCreationAnswers = {
      purpose: 'decide',
      question: 'Which route?',
      options: [{ label: 'North' }, { label: 'South' }],
      rule: { purpose: 'decide', kind: 'plurality' },
      closing: { kind: 'after_publish_duration', durationMinutes: 60 },
      quorum: { kind: 'percentage', minimumTurnoutBasisPoints: 5_000 },
      tiePolicy: 'no_decision',
      ballotDelivery: 'group',
      voterDisclosure: 'named'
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

  it('accepts localized natural deadlines and returns specific validation errors', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-27T12:00:00.000Z'));
    try {
      const definition = createPollCreationFlowDefinition({
        t: keyTranslator,
        locale: 'pt-PT',
        preferences,
        flowInstanceId: 'poll-natural-deadline',
        initialData: {}
      });
      const step = definition.steps['decide-deadline']!;
      const resolve = (input: string) => step.resolveInput!({
        definition,
        step,
        state: emptyState('decide-deadline'),
        input
      });

      expect(step.prompt).toBe('official.poll-assistant.flow.deadline');
      expect(resolve('amanhã às 18h30')).toEqual({
        status: 'use-value',
        value: '2026-08-28T17:30:00.000Z'
      });
      expect(resolve('2026-08-28 18:30')).toEqual({
        status: 'use-value',
        value: '2026-08-28T17:30:00.000Z'
      });
      expect(resolve('2026-08-28T18:30:00+02:00')).toEqual({
        status: 'use-value',
        value: '2026-08-28T16:30:00.000Z'
      });
      expect(resolve('daqui a 2 horas')).toEqual({
        status: 'use-value',
        value: '2026-08-27T14:00:00.000Z'
      });
      expect(resolve('amanhã')).toEqual({
        status: 'error',
        reply: 'official.poll-assistant.flow.deadline.missingTime'
      });
      expect(resolve('2026-08-27 12:00')).toEqual({
        status: 'error',
        reply: 'official.poll-assistant.flow.deadline.past'
      });
      expect(resolve('2026-09-30 18:30')).toEqual({
        status: 'error',
        reply: 'official.poll-assistant.flow.deadline.tooFar'
      });
      expect(resolve('quando der jeito')).toEqual({
        status: 'error',
        reply: 'official.poll-assistant.flow.deadline.invalid'
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps strict deadline formats available when natural parsing does not support the locale', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-27T12:00:00.000Z'));
    try {
      const definition = createPollCreationFlowDefinition({
        t: keyTranslator,
        locale: 'ko',
        preferences,
        flowInstanceId: 'poll-strict-deadline',
        initialData: {}
      });
      const step = definition.steps['decide-deadline']!;
      const resolve = (input: string) => step.resolveInput!({
        definition,
        step,
        state: emptyState('decide-deadline'),
        input
      });

      expect(step.prompt).toBe('official.poll-assistant.flow.deadline.strict');
      expect(resolve('2026-08-28 18:30')).toEqual({
        status: 'use-value',
        value: '2026-08-28T17:30:00.000Z'
      });
      expect(resolve('tomorrow at 18:30')).toEqual({
        status: 'error',
        reply: 'official.poll-assistant.flow.deadline.unsupportedLocale'
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips operator-fixed mechanics while retaining content entry and confirmation', () => {
    const preset = {
      id: 'quick-decision',
      label: 'Quick decision',
      enabled: true,
      isDefault: true,
      purpose: { mode: 'fixed' as const, value: 'decide' as const },
      decideRule: {
        mode: 'fixed' as const,
        kind: 'approval' as const,
        seats: 1,
        minimumApprovalBasisPoints: 5_001
      },
      measureRule: { mode: 'ask' as const, kind: 'distribution_single' as const },
      countUnit: { mode: 'ask' as const, value: 'items' },
      closing: { mode: 'fixed' as const, kind: 'duration' as const, durationMinutes: 90 },
      quorum: {
        mode: 'fixed' as const,
        kind: 'percentage' as const,
        minimumResponses: 1,
        minimumTurnoutBasisPoints: 6_000
      },
      tiePolicy: { mode: 'fixed' as const, kind: 'no_decision' as const },
      ballotDelivery: { mode: 'fixed' as const, value: 'group' as const },
      voterDisclosure: { mode: 'fixed' as const, value: 'named' as const }
    };
    const initialData = pollCreationPresetInitialData(preset);
    const definition = createPollCreationFlowDefinition({
      t: keyTranslator,
      locale: 'en',
      preferences: { ...preferences, preset },
      flowInstanceId: 'poll-policy',
      initialData
    });

    expect(definition.initialStepId).toBe('decide-question');
    expect(definition.steps['decide-options']?.nextStepId).toBe('confirm');
    expect(initialData).toMatchObject({
      purpose: ['decide'],
      'decide-rule': ['approval'],
      'decide-closing': ['duration'],
      'decide-duration': 90,
      'decide-quorum': ['percentage'],
      'decide-quorum-percentage': 6_000,
      'decide-tie-policy': ['no_decision']
    });

    const program = workflowProgramSchema.parse({ version: 1, nodes: [{ id: 'edit', actionId: 'fixture.event.edit', version: 1,
      input: { eventId: 'event' }, conditions: [{ path: ['status'], operator: 'eq', value: 'selected' }] }] });
    const consequenceRecipe = { scopeId: SCOPE_ID, actorIdentityId: CREATOR_ID, actorWid: 'creator@c.us',
      originGroupWid: GROUP_WID, preferences: { ...preferences, preset: { ...preset, outcome: { program } } } } as PollCreationRecipe;
    const withOutcomes = attachPollOutcomeFlow(definition, { workflowActions: {}, workflowRuntimeBindingId: 'runtime' } as FlowEngine, consequenceRecipe, keyTranslator);
    expect(withOutcomes.steps['decide-options']?.nextStepId).toBe('outcome-enabled');
    expect(withOutcomes.steps['outcome-enabled']?.nextStepIdByValue?.preset).toBe('outcome-policy');
    expect(withOutcomes.steps['outcome-policy']?.options?.map((option) => option.value)).toEqual(['requester_confirmation', 'automatic']);
    expect(withOutcomes.steps['outcome-policy']?.nextStepId).toBe('outcome-review');
    expect(withOutcomes.steps['outcome-review']?.nextStepId).toBe('confirm');
    expect(() => attachPollOutcomeFlow(definition, {} as FlowEngine, consequenceRecipe, keyTranslator)).toThrow('catalog unavailable');

    const approveRejectPreset = {
      ...preset,
      decideRule: {
        ...preset.decideRule,
        kind: 'approve_reject' as const
      }
    };
    const approveRejectDefinition = createPollCreationFlowDefinition({
      t: keyTranslator,
      locale: 'en',
      preferences: { ...preferences, preset: approveRejectPreset },
      flowInstanceId: 'poll-approve-reject-policy',
      initialData: pollCreationPresetInitialData(approveRejectPreset)
    });
    const optionsStep = approveRejectDefinition.steps['decide-options'];
    expect(optionsStep?.resolveInput?.({
      definition: approveRejectDefinition,
      step: optionsStep,
      state: emptyState('decide-options'),
      input: 'Approve\nReject\nAbstain'
    })).toEqual({
      status: 'error',
      reply: 'official.poll-assistant.flow.options.presetRuleInvalid'
    });
  });
});

describe('official.poll-assistant command durability and authorization', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    vi.useRealTimers();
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
      response: { kind: 'none' }
    });
    expect(harness.flowEngine.startFlowForIdentity).toHaveBeenCalledOnce();
    const recipe = harness.recipe()!;
    expect(recipe).toMatchObject({
      schemaVersion: 1,
      flowType: harness.snapshot?.flowType,
      scopeId: SCOPE_ID,
      originGroupId: GROUP_ID,
      actorIdentityId: CREATOR_ID
    });
    expect(harness.flowEngine.startFlowForIdentity.mock.calls[0]?.[0]).toMatchObject({
      initialData: { [POLL_CREATION_RECIPE_DATA_KEY]: recipe }
    });
    expect(harness.flowEngine.startFlowForIdentity.mock.calls[0]?.[0])
      .not.toHaveProperty('onSessionCreated');
    const resolver = harness.flowEngine.registerDefinitionResolver.mock.calls[0]?.[0] as {
      resolve(snapshot: FlowSessionSnapshot): Promise<{ flowType: string }>;
    };
    await expect(resolver.resolve(harness.snapshot!)).resolves.toMatchObject({
      flowType: recipe.flowType
    });

    await requiredRoute(harness, 'poll:*')(commandContext(CREATOR_ID));
    expect(harness.flowEngine.inspectIdentityFlowStart).toHaveBeenCalledTimes(2);
    expect(harness.flowEngine.startFlowForIdentity).toHaveBeenCalledOnce();
    expect(harness.recipe()).toEqual(recipe);

    harness.currentConfig = { allowCreation: true, allowMemberCreation: false };
    harness.setConfirmedSnapshot();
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
    expect(getPollAggregate(database.db, recipe.pollId)).toBeUndefined();
    expect(harness.transport.sendText).toHaveBeenCalledWith(
      expect.any(String),
      'actor:official.poll-assistant.permissionDenied',
      expect.any(Object)
    );
  });

  it('selects an enabled preset explicitly or falls back to the configured default', async () => {
    const creationPresets = [
      {
        id: 'standard',
        label: 'Standard poll',
        isDefault: true,
        purpose: { mode: 'fixed', value: 'measure' }
      },
      {
        id: 'quick-decision',
        label: 'Quick decision',
        purpose: { mode: 'fixed', value: 'decide' }
      }
    ];
    const explicitHarness = commandHarness();
    explicitHarness.currentConfig = { creationPresets };
    registerPollAssistantCommands(explicitHarness.context);

    await expect(requiredRoute(explicitHarness, 'poll:*')(
      commandContext(CREATOR_ID, ['missing'])
    )).resolves.toEqual({
      handled: true,
      text: 'actor:official.poll-assistant.presetNotFound'
    });
    expect(explicitHarness.flowEngine.startFlowForIdentity).not.toHaveBeenCalled();

    await requiredRoute(explicitHarness, 'poll:*')(
      commandContext(CREATOR_ID, ['quick-decision'])
    );
    expect(explicitHarness.recipe()?.preferences.preset).toMatchObject({
      id: 'quick-decision',
      purpose: { mode: 'fixed', value: 'decide' }
    });
    expect(explicitHarness.flowEngine.startFlowForIdentity.mock.calls[0]?.[0]).toMatchObject({
      initialData: { purpose: ['decide'] }
    });

    const defaultHarness = commandHarness();
    defaultHarness.currentConfig = { creationPresets };
    registerPollAssistantCommands(defaultHarness.context);
    await requiredRoute(defaultHarness, 'poll:*')(commandContext(CREATOR_ID));
    expect(defaultHarness.recipe()?.preferences.preset).toMatchObject({
      id: 'standard',
      purpose: { mode: 'fixed', value: 'measure' }
    });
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
    const recipe = harness.recipe()!;
    const handler = harness.completionHandler();
    const lock = completionLock(harness.snapshot!.id);

    await expect(handler(lock, harness.transport as unknown as TransportAdapter))
      .rejects.toThrow('queue unavailable');
    const committed = getPollAggregate(database.db, recipe.pollId);
    expect(committed).toMatchObject({
      poll: {
        id: recipe.pollId,
        groupId: GROUP_ID,
        creatorIdentityId: CREATOR_ID,
        creatorWid: 'creator@s.whatsapp.net'
      },
      rounds: [{ id: recipe.roundId, status: 'publish_pending' }]
    });

    harness.currentConfig = { allowCreation: false, allowMemberCreation: false };
    harness.explainPermission.mockResolvedValue({ allowed: false, reason: 'disabled' });
    await expect(handler(lock, harness.transport as unknown as TransportAdapter)).resolves.toBe(true);

    expect(getPollAggregate(database.db, recipe.pollId)).toEqual(committed);
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
    expect(harness.queue.add.mock.calls[1]).toEqual(harness.queue.add.mock.calls[0]);
    expect(harness.queue.add.mock.calls[1]?.[1]).toMatchObject({
      payload: {
        pluginId: POLL_ASSISTANT_PLUGIN_ID,
        jobName: 'poll.publish',
        groupId: GROUP_ID,
        groupWid: GROUP_WID,
        payload: { pollId: recipe.pollId, roundId: recipe.roundId }
      }
    });
    expect(harness.queue.add.mock.calls[1]?.[2]).toMatchObject({
      jobId: `poll.publish%3A${recipe.roundId.replaceAll(':', '%3A')}%3A1`
    });
    expect(harness.explainPermission).toHaveBeenCalledOnce();
    expect(harness.transport.getGroupCapabilities).toHaveBeenCalledOnce();
    expect(harness.flowEngine.acknowledgePromptLock).toHaveBeenCalledOnce();
    expect(harness.recipe()).toEqual(recipe);
  });

  it('rechecks current platform enablement before the first durable create', async () => {
    const database = await openDatabase(roots, registries);
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);
    await requiredRoute(harness, 'poll:*')(commandContext(CREATOR_ID));
    harness.setConfirmedSnapshot();
    const recipe = harness.recipe()!;
    harness.platformEnabled = false;

    await expect(harness.completionHandler()(
      completionLock(harness.snapshot!.id),
      harness.transport as unknown as TransportAdapter
    )).resolves.toBe(true);

    expect(harness.enabledFor).toHaveBeenCalledWith(SCOPE_ID);
    expect(getPollAggregate(database.db, recipe.pollId)).toBeUndefined();
    expect(harness.transport.sendText).toHaveBeenCalledWith(
      expect.any(String),
      'actor:official.poll-assistant.disabled',
      expect.any(Object)
    );
  });

  it('reuses a durable terminal decision after denial delivery crashes before acknowledgement', async () => {
    const database = await openDatabase(roots, registries);
    const harness = commandHarness(database.registry);
    harness.flowEngine.acknowledgePromptLock
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    registerPollAssistantCommands(harness.context);
    await requiredRoute(harness, 'poll:*')(commandContext(CREATOR_ID));
    harness.setConfirmedSnapshot();
    harness.configFor.mockClear();
    harness.currentConfig = { allowCreation: false, allowMemberCreation: true };
    const recipe = harness.recipe()!;
    const handler = harness.completionHandler();
    const lock = completionLock(harness.snapshot!.id);

    await expect(handler(lock, harness.transport as unknown as TransportAdapter))
      .rejects.toThrow(/could not be acknowledged/i);
    const recordedDecision = harness.decisions.get(lock.flowPromptId);
    expect(recordedDecision).toEqual({
      schemaVersion: 1,
      kind: 'terminal',
      pollId: recipe.pollId,
      outcome: 'creation_disabled'
    });
    expect(harness.transport.sendText).toHaveBeenCalledOnce();
    const firstReply = harness.transport.sendText.mock.calls[0];

    harness.currentConfig = {
      allowCreation: true,
      allowMemberCreation: true,
      maxActivePollsPerChat: 20
    };
    await expect(handler(lock, harness.transport as unknown as TransportAdapter)).resolves.toBe(true);

    expect(getPollAggregate(database.db, recipe.pollId)).toBeUndefined();
    expect(harness.queue.add).not.toHaveBeenCalled();
    expect(harness.configFor).toHaveBeenCalledOnce();
    expect(harness.enabledFor).toHaveBeenCalledOnce();
    expect(harness.flowEngine.recordPromptLockDecision).toHaveBeenCalledOnce();
    expect(harness.flowEngine.getPromptLockDecision).toHaveBeenCalledTimes(2);
    expect(harness.transport.sendText).toHaveBeenCalledTimes(2);
    expect(harness.transport.sendText.mock.calls[1]).toEqual(firstReply);
    expect(firstReply).toEqual([
      expect.any(String),
      'actor:official.poll-assistant.creationDisabled',
      expect.objectContaining({
        idempotencyKey: `poll-assistant:create:${recipe.pollId}:creation-disabled`
      })
    ]);
  });

  it('executes only the CAS winner across concurrent terminal and create plans', async () => {
    const database = await openDatabase(roots, registries);
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);
    await requiredRoute(harness, 'poll:*')(commandContext(CREATOR_ID));
    harness.setConfirmedSnapshot();
    const recipe = harness.recipe()!;
    harness.configFor.mockReset();
    harness.configFor
      .mockResolvedValueOnce({ allowCreation: false, allowMemberCreation: true })
      .mockResolvedValueOnce({
        allowCreation: true,
        allowMemberCreation: true,
        maxActivePollsPerChat: 20
      });

    let releaseReads!: () => void;
    const bothReads = new Promise<void>((resolve) => { releaseReads = resolve; });
    let readCount = 0;
    harness.flowEngine.getPromptLockDecision.mockImplementation(async (flowPromptId: string) => {
      const observed = harness.decisions.get(flowPromptId);
      readCount += 1;
      if (readCount === 2) {
        releaseReads();
      }
      await bothReads;
      return observed;
    });

    const proposals: unknown[] = [];
    let releaseRecords!: () => void;
    const bothRecords = new Promise<void>((resolve) => { releaseRecords = resolve; });
    harness.flowEngine.recordPromptLockDecision.mockImplementation(async (
      flowPromptId: string,
      decision: unknown
    ) => {
      const canonical = JSON.parse(JSON.stringify(decision)) as unknown;
      proposals.push(canonical);
      if (!harness.decisions.has(flowPromptId)) {
        harness.decisions.set(flowPromptId, canonical);
      }
      if (proposals.length === 2) {
        releaseRecords();
      }
      await bothRecords;
      return harness.decisions.get(flowPromptId);
    });

    const handler = harness.completionHandler();
    const lock = completionLock(harness.snapshot!.id);
    await expect(Promise.all([
      handler(lock, harness.transport as unknown as TransportAdapter),
      handler(lock, harness.transport as unknown as TransportAdapter)
    ])).resolves.toEqual([true, true]);

    expect(proposals).toHaveLength(2);
    expect(proposals.map((proposal) => (proposal as { kind: string }).kind).sort())
      .toEqual(['create', 'terminal']);
    const winner = harness.decisions.get(lock.flowPromptId) as { kind: 'create' | 'terminal' };
    expect(winner).toEqual(proposals[0]);
    const replyKeys = new Set(harness.transport.sendText.mock.calls.map((call) => call[1]));
    if (winner.kind === 'terminal') {
      expect(getPollAggregate(database.db, recipe.pollId)).toBeUndefined();
      expect(harness.queue.add).not.toHaveBeenCalled();
      expect(replyKeys).toEqual(new Set(['actor:official.poll-assistant.creationDisabled']));
    } else {
      expect(getPollAggregate(database.db, recipe.pollId)?.poll.id).toBe(recipe.pollId);
      expect(harness.queue.add).toHaveBeenCalledTimes(2);
      expect(replyKeys).toEqual(new Set(['actor:official.poll-assistant.createQueued']));
    }
  });

  it('rejects a closing duration that exceeds the current configured maximum', async () => {
    const database = await openDatabase(roots, registries);
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);
    await requiredRoute(harness, 'poll:*')(commandContext(CREATOR_ID));
    harness.setConfirmedSnapshot();
    const recipe = harness.recipe()!;
    harness.currentConfig = {
      allowCreation: true,
      allowMemberCreation: true,
      defaultDeadlineMinutes: 30,
      maxDeadlineMinutes: 30
    };

    await expect(harness.completionHandler()(
      completionLock(harness.snapshot!.id),
      harness.transport as unknown as TransportAdapter
    )).resolves.toBe(true);

    expect(getPollAggregate(database.db, recipe.pollId)).toBeUndefined();
    expect(harness.explainPermission).not.toHaveBeenCalled();
    expect(harness.transport.sendText).toHaveBeenCalledWith(
      expect.any(String),
      'actor:official.poll-assistant.completionClosingInvalid',
      expect.any(Object)
    );
  });

  it('preserves a winning create decision across a transient transactional capacity race', async () => {
    const database = await openDatabase(roots, registries);
    createStoredPoll(database.db, 'poll-existing-at-limit', 'identity-other');
    const originalGet = database.db.get.bind(database.db);
    let activeCountReads = 0;
    const getSpy = vi.spyOn(database.db, 'get').mockImplementation(((
      sql: string,
      ...parameters: PluginDatabaseValue[]
    ) => {
      if (sql.includes('SELECT COUNT(*) AS count') && activeCountReads++ === 0) {
        return { count: 0 };
      }
      return originalGet(sql, ...parameters);
    }) as typeof database.db.get);
    const harness = commandHarness(database.registry);
    harness.currentConfig = {
      allowCreation: true,
      allowMemberCreation: true,
      maxActivePollsPerChat: 1
    };
    registerPollAssistantCommands(harness.context);
    await requiredRoute(harness, 'poll:*')(commandContext(CREATOR_ID));
    harness.setConfirmedSnapshot();
    const recipe = harness.recipe()!;

    await expect(harness.completionHandler()(
      completionLock(harness.snapshot!.id),
      harness.transport as unknown as TransportAdapter
    )).rejects.toBeInstanceOf(PollActiveLimitReachedError);

    expect(getPollAggregate(database.db, recipe.pollId)).toBeUndefined();
    expect(harness.queue.add).not.toHaveBeenCalled();
    expect(harness.transport.sendText).not.toHaveBeenCalled();
    expect(harness.flowEngine.acknowledgePromptLock).not.toHaveBeenCalled();
    expect(harness.decisions.get('prompt-confirm')).toMatchObject({
      schemaVersion: 1,
      kind: 'create',
      pollId: recipe.pollId,
      maxActivePollsPerChat: 1,
      definition: { id: recipe.pollId }
    });
    getSpy.mockRestore();
  });

  it('recognizes cancellation ownership only from a validated durable session recipe', async () => {
    const harness = commandHarness();
    const matching = pollCreationRecipeSchema.parse({
      schemaVersion: 1,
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
      createdAt: CREATED_AT
    });
    const registration = registerPollAssistantCancellations(harness.context)[0]!;
    const matchingFlow = flowSnapshot('flow-cancelled', matching.flowType, CREATOR_ID, {
      [POLL_CREATION_RECIPE_DATA_KEY]: matching
    });

    const result = await registration.cancel({
      actorIdentityId: CREATOR_ID,
      actorWid: matching.actorWid,
      scopeIds: [SCOPE_ID],
      cancelledFlows: [matchingFlow],
      message: commandContext(CREATOR_ID).message,
      actor: commandContext(CREATOR_ID).actor!
    });

    expect(result).toEqual({
      workflowId: POLL_CREATION_CANCELLATION_WORKFLOW_ID,
      cancelled: true
    });
    await expect(registration.cancel({
      actorIdentityId: 'identity-other',
      actorWid: 'other@s.whatsapp.net',
      scopeIds: [SCOPE_ID],
      cancelledFlows: [matchingFlow],
      message: commandContext('identity-other').message,
      actor: commandContext('identity-other').actor!
    })).resolves.toBeUndefined();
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

  it('guides question-first close selection and revalidates authorization before mutation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
    const database = await openDatabase(roots, registries);
    createOpenStoredPoll(database.db, 'poll-north', CREATOR_ID);
    createOpenStoredPoll(database.db, 'poll-south', CREATOR_ID);
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);
    const close = requiredRoute(harness, 'poll:close');

    const choices = await close(commandContext(CREATOR_ID));
    expect(choices).toEqual({ handled: true });
    expect(harness.flowEngine.promptChoice).toHaveBeenLastCalledWith(expect.objectContaining({
      purpose: 'official.poll-assistant.close.select.v1',
      eligibleVoterIdentityIds: [CREATOR_ID],
      options: expect.arrayContaining([
        { id: 'poll-north', label: 'Question poll-north' },
        { id: 'poll-south', label: 'Question poll-south' }
      ])
    }));

    const confirmation = await close(commandContext(CREATOR_ID, ['Question', 'poll-north']));
    expect(confirmation).toEqual({ handled: true });
    expect(harness.flowEngine.promptChoice).toHaveBeenLastCalledWith(expect.objectContaining({
      purpose: 'official.poll-assistant.close.confirm.v1',
      eligibleVoterIdentityIds: [CREATOR_ID],
      options: [expect.objectContaining({ id: 'confirm' }), expect.objectContaining({ id: 'cancel' })]
    }));
    expect(JSON.parse(harness.flowEngine.promptChoice.mock.calls.at(-1)![0].subjectId)).toMatchObject({ pollId: 'poll-north' });

    await expect(close(commandContext(CREATOR_ID, ['poll-north', '--confirm'])))
      .resolves.toMatchObject({ text: 'actor:official.poll-assistant.close.queued' });
    expect(getPollAggregate(database.db, 'poll-north')?.rounds[0]?.closesAt).toBe(CREATED_AT);

    const singleCandidate = await close(commandContext(CREATOR_ID));
    expect(singleCandidate).toEqual({ handled: true });
    expect(JSON.parse(harness.flowEngine.promptChoice.mock.calls.at(-1)![0].subjectId)).toMatchObject({ pollId: 'poll-south' });

    createOpenStoredPoll(database.db, 'poll-manager-stale', 'identity-other');
    harness.explainPermission
      .mockResolvedValueOnce({ allowed: true, reason: 'manager' })
      .mockResolvedValueOnce({ allowed: false, reason: 'membership-changed' });
    await expect(close(commandContext('identity-manager', [
      'poll-manager-stale',
      '--confirm'
    ]))).resolves.toEqual({
      handled: true,
      text: 'actor:official.poll-assistant.lifecyclePermissionDenied'
    });
    expect(getPollAggregate(database.db, 'poll-manager-stale')?.rounds[0]?.closesAt)
      .toBeUndefined();
  });

  it('opens a selected deferred automated poll only after confirmation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
    const database = await openDatabase(roots, registries);
    createDeferredAutomatedPoll(database.db, 'poll-breakfast', CREATOR_ID);
    createDeferredAutomatedPoll(database.db, 'poll-lunch', CREATOR_ID);
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);
    const open = requiredRoute(harness, 'poll:open');

    const choices = await open(commandContext(CREATOR_ID));
    expect(choices.text).toContain('Question poll-breakfast:poll-breakfast');
    expect(choices.text).toContain('Question poll-lunch:poll-lunch');
    expect(getPollAggregate(database.db, 'poll-breakfast')?.poll.workingHoursOverrideAt)
      .toBeUndefined();

    const confirmation = await open(commandContext(CREATOR_ID, ['Question', 'poll-breakfast']));
    expect(confirmation.text).toContain('/poll open poll-breakfast --confirm');
    await expect(open(commandContext(CREATOR_ID, ['poll-breakfast', '--confirm'])))
      .resolves.toEqual({
        handled: true,
        text: 'actor:official.poll-assistant.open.done'
      });

    expect(getPollAggregate(database.db, 'poll-breakfast')).toMatchObject({
      poll: {
        bypassWorkingHours: false,
        workingHoursOverrideAt: CREATED_AT,
        workingHoursOverrideByIdentityId: CREATOR_ID
      },
      rounds: [{ publicationNotBefore: CREATED_AT, workingHoursOverrideAt: CREATED_AT }]
    });
    expect(harness.queue.add).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({
        payload: expect.objectContaining({
          jobName: 'poll.publish',
          payload: { pollId: 'poll-breakfast', roundId: 'poll-breakfast:round:1' }
        })
      }),
      expect.objectContaining({ delay: 0 })
    );
  });

  it('resolves numeric tie references by ordinal and localizes every rendered option', async () => {
    const database = await openDatabase(roots, registries);
    const definition = createTiePendingPoll(database.db, 'poll-tie', CREATOR_ID, ['2', 'Second']);
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);
    const resolve = requiredRoute(harness, 'poll:resolve');

    const missingSelection = await resolve(commandContext(CREATOR_ID, [
      'poll-tie',
      '--confirm'
    ]));
    expect(missingSelection.text).toContain(
      'actor:official.poll-assistant.resolve.invalidSelection:1'
    );
    expect(missingSelection.text).toContain(
      `actor:official.poll-assistant.status.option:2:Second:${definition.options[1]!.id}`
    );

    const duplicateSelection = await resolve(commandContext(CREATOR_ID, [
      'poll-tie',
      '2',
      '2',
      '--confirm'
    ]));
    expect(duplicateSelection.text).toContain(
      'actor:official.poll-assistant.resolve.invalidSelection:1'
    );
    expect(getPollAggregate(database.db, 'poll-tie')?.poll.status).toBe('tie_pending');

    await expect(resolve(commandContext(CREATOR_ID, [
      'poll-tie',
      '2',
      '--confirm'
    ]))).resolves.toEqual({
      handled: true,
      text: 'actor:official.poll-assistant.resolve.done'
    });

    const resolution = database.db.get<{ selected_option_ids_json: string }>(
      'SELECT selected_option_ids_json FROM poll_resolutions WHERE round_id = ?',
      'poll-tie:round:1'
    );
    expect(JSON.parse(resolution!.selected_option_ids_json)).toEqual([definition.options[1]!.id]);
    expect(getPollDelivery(database.db, 'poll-assistant:resolve:poll-tie')?.text).toContain(
      'group:official.poll-assistant.template.tieResolved:Question poll-tie:Second'
    );
    expect(getPollDelivery(database.db, 'poll-assistant:resolve:poll-tie')?.text)
      .not.toContain(`:1:2:${definition.options[0]!.id}`);
    expect(harness.queue.add).toHaveBeenLastCalledWith(
      'plugin.job',
      expect.any(Object),
      expect.objectContaining({
        jobId: 'poll.deliver%3Apoll-assistant%3Aresolve%3Apoll-tie%3A1'
      })
    );
  });

  it('allows the creator to cancel a poll awaiting authorized tie resolution', async () => {
    const database = await openDatabase(roots, registries);
    createTiePendingPoll(database.db, 'poll-tie-cancel', CREATOR_ID, ['North', 'South']);
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);

    await expect(requiredRoute(harness, 'poll:cancel')(commandContext(CREATOR_ID, [
      'poll-tie-cancel',
      '--confirm'
    ]))).resolves.toEqual({
      handled: true,
      text: 'actor:official.poll-assistant.cancel.done'
    });

    expect(getPollAggregate(database.db, 'poll-tie-cancel')).toMatchObject({
      poll: { status: 'cancelled' },
      rounds: [{ status: 'cancelled' }]
    });
    expect(getPollDelivery(database.db, 'poll-assistant:cancel:poll-tie-cancel')?.text)
      .toBe('group:official.poll-assistant.delivery.cancelled');
  });

  it('keeps tie-pending polls unchanged until their immutable tie notice is sent', async () => {
    const database = await openDatabase(roots, registries);
    createTiePendingPoll(database.db, 'poll-tie-resolve-fenced', CREATOR_ID, [
      'North',
      'South'
    ], 'pending');
    createTiePendingPoll(database.db, 'poll-tie-cancel-fenced', CREATOR_ID, [
      'North',
      'South'
    ], 'pending');
    const harness = commandHarness(database.registry);
    registerPollAssistantCommands(harness.context);

    await expect(requiredRoute(harness, 'poll:resolve')(commandContext(CREATOR_ID, [
      'poll-tie-resolve-fenced',
      '1',
      '--confirm'
    ]))).resolves.toEqual({
      handled: true,
      text: 'actor:official.poll-assistant.tieDeliveryPending'
    });
    await expect(requiredRoute(harness, 'poll:cancel')(commandContext(CREATOR_ID, [
      'poll-tie-cancel-fenced',
      '--confirm'
    ]))).resolves.toEqual({
      handled: true,
      text: 'actor:official.poll-assistant.tieDeliveryPending'
    });

    expect(getPollAggregate(database.db, 'poll-tie-resolve-fenced')).toMatchObject({
      poll: { status: 'tie_pending' },
      rounds: [{ status: 'tie_pending' }]
    });
    expect(getPollAggregate(database.db, 'poll-tie-cancel-fenced')).toMatchObject({
      poll: { status: 'tie_pending' },
      rounds: [{ status: 'tie_pending' }]
    });
    expect(getPollDelivery(
      database.db,
      'poll-assistant:resolve:poll-tie-resolve-fenced'
    )).toBeUndefined();
    expect(getPollDelivery(
      database.db,
      'poll-assistant:cancel:poll-tie-cancel-fenced'
    )).toBeUndefined();
    expect(harness.queue.add).not.toHaveBeenCalled();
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

function actorTranslator(key: string, params?: Record<string, unknown>): string {
  if (key === 'official.poll-assistant.status.option') {
    return `actor:${key}:${params?.ordinal}:${params?.label}:${params?.optionId}`;
  }
  if (key === 'official.poll-assistant.resolve.invalidSelection') {
    return `actor:${key}:${params?.count}:${params?.options}`;
  }
  if (key === 'official.poll-assistant.manage.choice') {
    return `${params?.question}:${params?.pollId}`;
  }
  if (key === 'official.poll-assistant.manage.choose') {
    return `actor:${key}:${params?.polls}`;
  }
  if (key === 'official.poll-assistant.manage.confirm') {
    return `actor:${key}:${params?.question}:${params?.command}`;
  }
  return `actor:${key}`;
}

function groupTranslator(key: string, params?: Record<string, unknown>): string {
  if (key === 'official.poll-assistant.template.tieResolved') return `group:${key}:${params?.question}:${params?.options}`;
  if (key === 'official.poll-assistant.status.option') {
    return `group:${key}:${params?.ordinal}:${params?.label}:${params?.optionId}`;
  }
  if (key === 'official.poll-assistant.resolve.delivery') {
    return `group:${key}:${params?.question}:${params?.options}`;
  }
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
      'ballot-delivery': ['group'],
      'voter-disclosure': ['named'],
      confirm: ['yes']
    }
  };
}

function flowSnapshot(
  id: string,
  flowType: string,
  identityId: string,
  initialData: Record<string, unknown> = {}
): FlowSessionSnapshot {
  return {
    id,
    flowType,
    status: 'ACTIVE',
    chatId: stableIdentity(identityId).canonicalWid,
    originChatId: GROUP_WID,
    conversationChatId: stableIdentity(identityId).canonicalWid,
    identityId,
    scopeId: SCOPE_ID,
    state: { ...emptyState('purpose'), data: initialData },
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
  currentConfig: Record<string, unknown>;
  platformEnabled: boolean;
  snapshot?: FlowSessionSnapshot | undefined;
  flowEngine: {
    registerDefinitionResolver: ReturnType<typeof vi.fn>;
    promptChoice: ReturnType<typeof vi.fn>;
    inspectIdentityFlowStart: ReturnType<typeof vi.fn>;
    startFlowForIdentity: ReturnType<typeof vi.fn>;
    getPromptLockDecision: ReturnType<typeof vi.fn>;
    recordPromptLockDecision: ReturnType<typeof vi.fn>;
    acknowledgePromptLock: ReturnType<typeof vi.fn>;
  };
  decisions: Map<string, unknown>;
  queue: { add: ReturnType<typeof vi.fn> };
  transport: {
    getGroupCapabilities: ReturnType<typeof vi.fn>;
    sendText: ReturnType<typeof vi.fn>;
  };
  explainPermission: ReturnType<typeof vi.fn>;
  enabledFor: ReturnType<typeof vi.fn>;
  configFor: ReturnType<typeof vi.fn>;
  setConfirmedSnapshot(): void;
  completionHandler(): (lock: ReturnType<typeof completionLock>, transport: TransportAdapter) => Promise<boolean | void>;
  recipe(): PollCreationRecipe | undefined;
}

function commandHarness(registry?: PluginDatabaseRegistry): CommandHarness {
  const routes = new Map<string, CommandHandler>();
  const promptHandlers = new Map<string, (
    lock: ReturnType<typeof completionLock>,
    transport: TransportAdapter
  ) => Promise<boolean | void>>();
  const dataStore = {
    get: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue([]),
    set: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(0)
  };
  const queue = { add: vi.fn().mockResolvedValue(undefined) };
  const transport = {
    getGroupCapabilities: vi.fn().mockResolvedValue({ botIsAdmin: true, canSend: true }),
    sendText: vi.fn().mockResolvedValue({ messageId: 'sent-1' })
  };
  const explainPermission = vi.fn().mockResolvedValue({ allowed: true, reason: 'allowed' });
  const enabledFor = vi.fn(async () => harness.platformEnabled);
  const configFor = vi.fn(async () => harness.currentConfig);
  const decisions = new Map<string, unknown>();
  const harness: CommandHarness = {
    routes,
    decisions,
    currentConfig: { allowCreation: true, allowMemberCreation: true, maxActivePollsPerChat: 20 },
    platformEnabled: true,
    snapshot: undefined as FlowSessionSnapshot | undefined,
    queue,
    transport,
    explainPermission,
    enabledFor,
    configFor,
    flowEngine: undefined as unknown as CommandHarness['flowEngine'],
    context: undefined as unknown as PluginCommandContext,
    setConfirmedSnapshot() {
      if (!harness.snapshot) throw new Error('No flow snapshot was started.');
      const confirmed = confirmedState();
      harness.snapshot = {
        ...harness.snapshot,
        state: {
          ...confirmed,
          data: { ...harness.snapshot.state.data, ...confirmed.data }
        }
      };
    },
    completionHandler() {
      const handler = [...promptHandlers].find(([purpose]) => purpose.startsWith('flow.'))?.[1];
      if (!handler) throw new Error('No completion handler was registered.');
      return handler;
    },
    recipe() {
      return harness.snapshot
        ? pollCreationRecipeFromSnapshot(harness.snapshot)
        : undefined;
    }
  };
  const flowEngine = {
    register: vi.fn(),
    promptChoice: vi.fn().mockResolvedValue({ flowPromptId: 'close-prompt', messageIds: ['close-question'] }),
    registerDefinitionResolver: vi.fn(),
    registerPromptHandler: vi.fn((purpose: string, handler: (
      lock: ReturnType<typeof completionLock>,
      activeTransport: TransportAdapter
    ) => Promise<boolean | void>) => {
      promptHandlers.set(purpose, handler);
    }),
    inspectIdentityFlowStart: vi.fn(async () => harness.snapshot
      ? { kind: 'duplicate', session: harness.snapshot }
      : { kind: 'available' }),
    startFlowForIdentity: vi.fn(async (input: {
      definition: { flowType: string };
      actorIdentityId: string;
      scopeId?: string;
      origin: { chatId: string };
      initialData?: Record<string, unknown>;
    }) => {
      const session = flowSnapshot('flow-1', input.definition.flowType, input.actorIdentityId);
      harness.snapshot = {
        ...session,
        originChatId: input.origin.chatId,
        scopeId: input.scopeId,
        state: { ...session.state, data: input.initialData ?? {} }
      };
      return { flowSessionId: session.id };
    }),
    ensureInitialPromptDelivered: vi.fn().mockResolvedValue(true),
    getSessionSnapshot: vi.fn(async () => harness.snapshot),
    getPromptLockDecision: vi.fn(async (flowPromptId: string) => decisions.get(flowPromptId)),
    recordPromptLockDecision: vi.fn(async (flowPromptId: string, decision: unknown) => {
      if (!decisions.has(flowPromptId)) {
        decisions.set(flowPromptId, JSON.parse(JSON.stringify(decision)) as unknown);
      }
      return decisions.get(flowPromptId);
    }),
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
      resolveScopeLocale: vi.fn().mockResolvedValue({ locale: 'en', languagePackScopes: [] }),
      resolveIdentityLocale: vi.fn().mockResolvedValue({ locale: 'en', languagePackScopes: [] }),
      translator: vi.fn((): TranslateFn => actorTranslator),
      translatorForScope: vi.fn(async (): Promise<TranslateFn> => groupTranslator)
    },
    pluginId: POLL_ASSISTANT_PLUGIN_ID,
    manifest: { pluginId: POLL_ASSISTANT_PLUGIN_ID },
    dataStore,
    ephemeralStore: {},
    ...(registry ? { databases: registry } : {}),
    configFor,
    enabledFor,
    setConfig: vi.fn(),
    enqueuePluginJob: vi.fn((input: PluginJobInput) => enqueuePluginJob(queue as never, {
      ...input, pluginId: POLL_ASSISTANT_PLUGIN_ID
    })),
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
    packageDir: path.resolve('.cache/official-plugin-tests/poll-assistant/src')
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
      tiePolicy: 'no_decision',
      ballotDelivery: 'group',
      voterDisclosure: 'named'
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

function createOpenStoredPoll(
  db: PluginDatabase,
  pollId: string,
  creatorIdentityId: string
): void {
  createStoredPoll(db, pollId, creatorIdentityId);
  db.run(
    `UPDATE poll_rounds
        SET status = 'open', published_at = ?, publication_outcome = 'accepted', updated_at = ?
      WHERE id = ?`,
    CREATED_AT,
    CREATED_AT,
    `${pollId}:round:1`
  );
}

function createDeferredAutomatedPoll(
  db: PluginDatabase,
  pollId: string,
  creatorIdentityId: string
): void {
  const manualDefinition = pollDefinitionFromCreationAnswers({
    pollId,
    answers: {
      purpose: 'decide',
      question: `Question ${pollId}`,
      options: [{ label: 'North' }, { label: 'South' }],
      rule: { purpose: 'decide', kind: 'plurality' },
      closing: {
        kind: 'after_first_non_creator_response',
        durationMinutes: 60,
        activationTimeoutMinutes: 120
      },
      quorum: { kind: 'none' },
      tiePolicy: 'no_decision',
      ballotDelivery: 'group',
      voterDisclosure: 'named'
    }
  });
  const definition = pollDefinitionSchema.parse({
    ...manualDefinition,
    electorate: { kind: 'group_members_until_cutoff' }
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
    source: {
      pluginId: 'official.community-events',
      idempotencyKey: `source:${pollId}`,
      requestSha256: 'a'.repeat(64)
    },
    automationPolicy: {
      timezone: 'Europe/Lisbon',
      workingHours: {
        enabled: true,
        windows: [{ days: [1], start: '12:00', end: '13:00' }]
      },
      bypassWorkingHours: false
    },
    maxActivePollsPerChat: 20,
    createdAt: CREATED_AT
  });
}

function createTiePendingPoll(
  db: PluginDatabase,
  pollId: string,
  creatorIdentityId: string,
  optionLabels: readonly [string, string],
  tieDeliveryStatus: 'pending' | 'sent' = 'sent'
) {
  const definition = pollDefinitionFromCreationAnswers({
    pollId,
    answers: {
      purpose: 'decide',
      question: `Question ${pollId}`,
      options: optionLabels.map((label) => ({ label })),
      rule: { purpose: 'decide', kind: 'plurality' },
      closing: { kind: 'manual' },
      quorum: { kind: 'none' },
      tiePolicy: 'authorized_choice',
      ballotDelivery: 'group',
      voterDisclosure: 'named'
    }
  });
  const creator = stableIdentity(creatorIdentityId);
  const roundId = `${pollId}:round:1`;
  createPoll(db, {
    definition,
    scopeId: SCOPE_ID,
    chatId: GROUP_WID,
    groupId: GROUP_ID,
    creatorIdentityId,
    creatorWid: creator.canonicalWid,
    creatorLabel: creator.displayName ?? creator.canonicalWid,
    roundId,
    publishIdempotencyKey: `poll-assistant:publish:${pollId}:round:1`,
    maxActivePollsPerChat: 20,
    createdAt: CREATED_AT
  });
  const result = {
    schemaVersion: 1,
    pollId,
    roundId,
    purpose: 'decide',
    computedAt: CREATED_AT,
    cutoffAt: CREATED_AT,
    eligibleCount: 2,
    responseCount: 2,
    turnoutBasisPoints: 10_000,
    quorum: { kind: 'none' },
    quorumMet: true,
    tallies: definition.options.map((option) => ({
      optionId: option.id,
      count: 1,
      respondentShareBasisPoints: 5_000
    })),
    outcome: {
      status: 'tie',
      certainOptionIds: [],
      tiedOptionIds: definition.options.map((option) => option.id),
      remainingSeats: 1
    }
  };
  db.transaction(() => {
    db.run(
      `INSERT INTO poll_results (
         round_id, poll_id, result_json, input_sha256, cutoff_at, readback_source, created_at
       ) VALUES (?, ?, ?, ?, ?, 'events', ?)`,
      roundId,
      pollId,
      JSON.stringify(result),
      'a'.repeat(64),
      CREATED_AT,
      CREATED_AT
    );
    db.run(
      `UPDATE poll_rounds SET status = 'tie_pending', finalized_at = ?, updated_at = ?
        WHERE id = ?`,
      CREATED_AT,
      CREATED_AT,
      roundId
    );
    db.run(
      `UPDATE polls SET status = 'tie_pending', updated_at = ? WHERE id = ?`,
      CREATED_AT,
      pollId
    );
    db.run(
      `INSERT INTO poll_deliveries (
         id, poll_id, round_id, kind, delivery_key, chat_id, text, idempotency_key,
         status, attempt, message_id, created_at, updated_at, sent_at
       ) VALUES (?, ?, ?, 'tie', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `poll-result:${roundId}`,
      pollId,
      roundId,
      `result:${roundId}:v1`,
      GROUP_WID,
      `Tie result for ${pollId}`,
      `poll-assistant:result:${pollId}:${roundId}:v1`,
      tieDeliveryStatus,
      tieDeliveryStatus === 'sent' ? 1 : 0,
      tieDeliveryStatus === 'sent' ? `message-tie-${pollId}` : null,
      CREATED_AT,
      CREATED_AT,
      tieDeliveryStatus === 'sent' ? CREATED_AT : null
    );
  });
  return definition;
}
