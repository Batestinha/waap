import { afterEach, describe, expect, it, vi } from 'vitest';
import { enqueuePluginJob } from '../src/platform/jobs/queue';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPluginDatabaseRegistry, migratePluginDatabases, type PluginDatabaseRegistry } from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginRuntimeContext } from '../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';
import { MemoryWorkflowRunStore } from '../src/platform/workflows/memoryStore';
import { WorkflowActionCatalog } from '../src/platform/workflows/actionCatalog';
import { WorkflowExecutor } from '../src/platform/workflows/executor';
import { workflowActionDeclarationSchema, workflowProgramSchema, workflowDigest } from '../src/platform/workflows/contracts';
import { pollAssistantDatabases } from '../.cache/official-plugin-tests/poll-assistant/src/database';
import { pollDefinitionSchema } from '../.cache/official-plugin-tests/poll-assistant/src/domain';
import { createPoll, completePollRoundFinalization, getPollAggregate, getPollResult, resolvePollTie } from '../.cache/official-plugin-tests/poll-assistant/src/store';
import { calculatePollResult } from '../.cache/official-plugin-tests/poll-assistant/src/resultCalculator';
import { canonicalPollOutcomeProgram, freezePollOutcome, pollOutcomeConfigurationSchema } from '../.cache/official-plugin-tests/poll-assistant/src/outcomeConfig';
import { getPollOutcomeConfiguration, listPollOutcomeHandoffs, savePollOutcomeConfiguration } from '../.cache/official-plugin-tests/poll-assistant/src/outcomeStore';
import { recoverPollOutcomes } from '../.cache/official-plugin-tests/poll-assistant/src/outcomes';
import { pollCreationPresetSchema } from '../.cache/official-plugin-tests/poll-assistant/src/config';
import { I18nService } from '../src/platform/i18n';
import { pollAssistantMessages } from '../.cache/official-plugin-tests/poll-assistant/src/messages';
import { registerPollCreateAction } from '../.cache/official-plugin-tests/poll-assistant/src/createAction';
import type { PluginServiceRegistrationContext } from '../src/platform/pluginRuntime/types';
import type { PreparedAction, WorkflowActionResult } from '../src/platform/workflows/contracts';
import { testMessageActor } from './identityAddressTestDouble';
import type { FlowEngine } from '../src/adminBot/flows/flowEngine';
import type { FlowState } from '../src/adminBot/flows/flowTypes';
import { attachPollOutcomeFlow } from '../.cache/official-plugin-tests/poll-assistant/src/outcomeFlow';
import { createPollCreationFlowDefinition, pollCreationPresetInitialData } from '../.cache/official-plugin-tests/poll-assistant/src/flow';
import type { PollCreationRecipe } from '../.cache/official-plugin-tests/poll-assistant/src/flowStarter';

const roots: { path: string; registry: PluginDatabaseRegistry }[] = [];
afterEach(async () => {
  for (const item of roots.splice(0)) {
    item.registry.closeAll();
    if (!path.resolve(item.path).startsWith(path.join(os.tmpdir(), 'poll-outcomes-'))) throw new Error('Unexpected test directory');
    await rm(item.path, { recursive: true, force: true });
  }
});
const timestamp = '2026-09-12T10:00:00.000Z';
async function fixture(policy: 'automatic' | 'requester_confirmation' = 'automatic', purpose: 'count' | 'decide' = 'count') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'poll-outcomes-'));
  const options = { rootDir: root, whatsAppAccountId: 'account', pluginId: 'official.poll-assistant', declarations: pollAssistantDatabases, packageDir: path.resolve('.cache/official-plugin-tests/poll-assistant/src') };
  await migratePluginDatabases(options);
  const registry = createPluginDatabaseRegistry(options);
  roots.push({ path: root, registry });
  const db = registry.open('polls');
  const definition = pollDefinitionSchema.parse({ schemaVersion: 1, id: 'poll', purpose, question: 'Crashpads for Saturday?',
    options: [{ id: purpose === 'count' ? 'one' : 'zero', label: purpose === 'count' ? 'One' : 'None', ordinal: 1, ...(purpose === 'count' ? { numericValue: 1 } : {}) },
      { id: 'two', label: 'Two', ordinal: 2, ...(purpose === 'count' ? { numericValue: 2 } : {}) }],
    rule: purpose === 'count' ? { kind: 'sum', unit: 'crashpads' } : { kind: 'plurality' },
    ...(purpose === 'decide' ? { tiePolicy: { kind: 'authorized_choice' } } : {}),
    closing: { kind: 'manual' }, quorum: { kind: 'none' }, electorate: { kind: 'members_at_publication' } });
  const action = workflowActionDeclarationSchema.parse({ actionId: 'fixture.equipment.record', version: 1, sources: ['poll_outcome'],
    titleKey: 'fixture.equipment.title', descriptionKey: 'fixture.equipment.description', serviceId: 'fixture.equipment.v1',
    methods: { describe: 'describe', prepare: 'prepare', execute: 'execute', inspect: 'inspect' },
    inputSchema: { type: 'object', properties: { target: { type: 'string' }, value: { type: 'number' } } }, outputSchema: { type: 'object', properties: { value: { type: 'number' } } } });
  const applied: string[] = [];
  const store = new MemoryWorkflowRunStore();
  const authorize = vi.fn(async () => undefined);
  const catalog = new WorkflowActionCatalog({ manifests: () => [{ pluginId: 'fixture.equipment', workflowActions: [action] } as PluginManifest], enabled: async () => true, authorize,
    services: { forPlugin: () => ({ call: async <T>(call: { method: string; input?: unknown }) => {
      const input = call.input as { input: { target: string }; operationId: string };
      if (call.method === 'prepare') return { input: input.input, guard: {}, summary: `Record ${input.input.target}`, effects: [{ resource: input.input.target, fields: ['value'], description: 'Equipment update' }] } as T;
      if (input.input.target === 'failed') return { status: 'blocked', reason: 'Event changed', retryable: false } as T;
      applied.push(input.input.target);
      return { status: 'completed', output: { value: 2 }, summary: 'Recorded' } as T;
    } }) } });
  const principal = { runtimeBindingId: 'runtime', scopeId: 'scope', source: 'poll_outcome' as const, actorIdentityId: 'requester', chatId: 'requester@c.us', groupWid: 'group@g.us' };
  const program = await catalog.prepareProgram(principal, workflowProgramSchema.parse({ version: 1, nodes: [
    { id: 'a', actionId: action.actionId, version: 1, input: { target: 'failed' }, conditions: [{ path: ['quorumMet'], operator: 'eq', value: true }] },
    { id: 'b', actionId: action.actionId, version: 1, input: { target: 'dependent' }, dependsOn: ['a'], conditions: [{ path: ['quorumMet'], operator: 'eq', value: true }] },
    { id: 'c', actionId: action.actionId, version: 1, input: { target: 'independent' }, conditions: [{ path: ['quorumMet'], operator: 'eq', value: true }] }
  ] }));
  const config = freezePollOutcome({ version: 1, program, summary: 'Record available equipment', policy }, {
    requesterIdentityId: 'requester', requesterChatId: 'requester@c.us', approvedAt: timestamp, approvalSourceId: 'original-confirmation' });
  createPoll(db, { definition, scopeId: 'scope', chatId: 'group@g.us', creatorIdentityId: 'requester', creatorWid: 'requester@c.us', creatorLabel: 'Requester',
    roundId: 'round', publishIdempotencyKey: 'publish', maxActivePollsPerChat: 10, createdAt: timestamp, outcome: config });
  const result = calculatePollResult({ definition, roundId: 'round', ballots: [], electorateIdentityIds: ['one', 'two'], cutoffAt: timestamp, computedAt: timestamp });
  db.run("UPDATE poll_rounds SET status = 'finalizing', finalization_claim_token = 'claim', finalization_lease_expires_at = ? WHERE id = 'round'", '2026-09-12T11:00:00Z');
  const finalize = () => completePollRoundFinalization(db, { roundId: 'round', claimToken: 'claim', result, inputSha256: workflowDigest('readback'), readbackSource: 'transport_readback', completedAt: timestamp,
    delivery: { id: 'final-result', kind: result.outcome.status === 'tie' ? 'tie' : 'result', deliveryKey: 'final-result', chatId: 'group@g.us', text: 'Final result', idempotencyKey: 'final-result' } });
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const promptChoice = vi.fn(async () => ({}));
  const engine = { workflowRuns: store, workflowRuntimeBindingId: 'runtime', workflowActions: catalog, workflowExecutor: new WorkflowExecutor(store, catalog),
    registerPromptHandler: vi.fn((key: string, handler: (...args: never[]) => unknown) => handlers.set(key, handler)), promptChoice,
    enqueueWorkflowRun: vi.fn(async () => undefined), acknowledgePromptLock: vi.fn(async () => undefined) };
  const i18n = new I18nService();
  i18n.registerDefaultCatalog('en', 'official.poll-assistant', pollAssistantMessages);
  const context = { pluginId: 'official.poll-assistant', databases: registry, flowEngine: engine, i18n, enabledFor: async () => true,
    queue: { add: vi.fn(async () => undefined) } } as unknown as PluginRuntimeContext;
  context.enqueuePluginJob = (input) => enqueuePluginJob(context.queue, { ...input, pluginId: context.pluginId });
  return { db, registry, definition, config, result, finalize, context, engine, store, applied, authorize, promptChoice, handlers };
}

describe('configured poll consequences', () => {
  it('restores a preset review without silently selecting its policy or retaining a different draft program', async () => {
    const f = await fixture();
    const preset = pollCreationPresetSchema.parse({ id: 'equipment', label: 'Equipment',
      purpose: { mode: 'fixed', value: 'count' }, countUnit: { mode: 'fixed', value: 'crashpads' },
      closing: { mode: 'fixed', kind: 'manual' }, quorum: { mode: 'fixed', kind: 'none' },
      ballotDelivery: { mode: 'fixed', value: 'group' }, voterDisclosure: { mode: 'fixed', value: 'named' }, outcome: { program: f.config.program } });
    const preferences = { timezone: 'Europe/Lisbon', maxDeadlineMinutes: 60, defaultClosing: { kind: 'manual' as const }, defaultQuorum: { kind: 'none' as const }, preset };
    const initialData = pollCreationPresetInitialData(preset);
    const t = await f.context.i18n.translatorForIdentity('requester', 'scope');
    const base = createPollCreationFlowDefinition({ t, locale: 'en', preferences, flowInstanceId: 'review-poll', initialData });
    const recipe = { schemaVersion: 1, flowType: base.flowType, pollId: 'review-poll', roundId: 'review-round', scopeId: 'scope',
      actorIdentityId: 'requester', actorWid: 'requester@c.us', actorLabel: 'Requester', originGroupWid: 'group@g.us', originChatId: 'group@g.us',
      locale: 'en', languagePackScopes: [], preferences, createdAt: timestamp } satisfies PollCreationRecipe;
    const definition = attachPollOutcomeFlow(base, f.engine as unknown as FlowEngine, recipe, t);
    const step = definition.steps['outcome-review']!;
    const saved = { version: 1, nodes: [{ ...f.config.program.nodes[0]!, id: 'custom', input: { target: 'custom' } }] };
    const state: FlowState = { currentStepId: step.id, history: [], data: { ...initialData, 'count-question': 'How many crashpads?',
      'count-options': [{ label: 'One', numericValue: 1 }, { label: 'Two', numericValue: 2 }], 'outcome-enabled': ['preset'], 'outcome-save': saved } };
    const review = () => step.resolveInputAsync!({ definition, step, state, input: t('official.poll-assistant.outcome.continue') });
    expect((await review())?.status).toBe('error');
    state.data['outcome-policy'] = ['automatic'];
    const fromPreset = await review();
    expect(fromPreset).toMatchObject({ status: 'use-value', value: { policy: 'automatic', program: { nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } } });
    state.data['outcome-enabled'] = ['configure'];
    expect(await review()).toMatchObject({ status: 'use-value', value: { program: { nodes: [{ id: 'custom' }] } } });
    expect(f.db.all('SELECT id FROM polls')).toHaveLength(1);
  });
  it('creates a complete count poll once and waits for publication before reporting success', async () => {
    const f = await fixture();
    const actor = testMessageActor('requester@c.us', undefined, { identityId: 'requester' }).identityAddress;
    const context = { ...f.context, configFor: async () => ({ allowCreation: true }), resolveStableIdentityById: async () => actor,
      explainPermission: async () => ({ allowed: true, reasons: [] }), platform: { transport: { getGroupCapabilities: async () => ({ botIsAdmin: true, canSend: true }) } }
    } as unknown as PluginServiceRegistrationContext;
    const service = registerPollCreateAction(context);
    const invoke = async <T>(name: string, input: unknown) => {
      const method = service.methods.find((method) => method.name === name)!;
      return method.handler(method.inputSchema.parse(input), { callerPluginId: 'official.nl-assistant', providerPluginId: 'official.poll-assistant',
        serviceId: service.serviceId, method: name, scopeId: 'scope', actorIdentityId: 'requester', groupWid: 'group@g.us' }) as Promise<T>;
    };
    const input = { groupWid: 'group@g.us', definition: { ...f.definition, id: 'draft' } };
    const prepared = await invoke<PreparedAction>('prepare', { input });
    expect(prepared.summary).toContain('crashpads');
    expect(f.db.all('SELECT id FROM polls')).toHaveLength(1);
    const request = { input, guard: prepared.guard, operationId: 'approved-count-poll', predecessors: {} };
    f.db.exec("CREATE TRIGGER reject_operation BEFORE INSERT ON poll_workflow_operations BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;");
    await expect(invoke('execute', request)).rejects.toThrow('receipt unavailable');
    expect(f.db.all('SELECT id FROM polls')).toHaveLength(1);
    f.db.exec('DROP TRIGGER reject_operation');
    expect((await invoke<WorkflowActionResult>('execute', request)).status).toBe('pending');
    await invoke('execute', request);
    expect(f.db.all('SELECT id FROM polls')).toHaveLength(2);
    const row = f.db.get<{ poll_id: string }>('SELECT poll_id FROM poll_workflow_operations WHERE operation_id = ?', request.operationId)!;
    expect(getPollAggregate(f.db, row.poll_id)?.poll.definition).toMatchObject({ purpose: 'count', rule: { kind: 'sum', unit: 'crashpads' },
      options: [{ numericValue: 1 }, { numericValue: 2 }] });
    f.db.run('UPDATE poll_rounds SET published_at = ?, poll_wa_message_id = ? WHERE poll_id = ?', timestamp, 'native-poll', row.poll_id);
    expect((await invoke<WorkflowActionResult>('inspect', { operationId: request.operationId })).status).toBe('completed');
  });
  it('atomically persists the authoritative result and exactly one recoverable handoff', async () => {
    const f = await fixture();
    f.db.exec("CREATE TRIGGER reject_handoff BEFORE INSERT ON poll_outcome_handoffs BEGIN SELECT RAISE(ABORT, 'handoff unavailable'); END;");
    expect(f.finalize).toThrow('handoff unavailable');
    expect(getPollResult(f.db, 'round')).toBeUndefined();
    expect(getPollAggregate(f.db, 'poll')?.poll.status).toBe('active');
    f.db.exec('DROP TRIGGER reject_handoff');
    expect(f.finalize()).toBe('completed');
    expect(f.finalize()).toBe('already_completed');
    expect(listPollOutcomeHandoffs(f.db)).toHaveLength(1);
  });

  it('waits for the authoritative tie resolution before creating an action handoff', async () => {
    const f = await fixture('automatic', 'decide');
    expect(f.result.outcome.status).toBe('tie');
    f.finalize();
    expect(listPollOutcomeHandoffs(f.db)).toHaveLength(0);
    f.db.run("UPDATE poll_deliveries SET status = 'sent' WHERE id = 'final-result'");
    resolvePollTie(f.db, { roundId: 'round', selectedOptionIds: ['two'], resolverIdentityId: 'requester', resolverWid: 'requester@c.us', resolvedAt: timestamp,
      delivery: { id: 'resolution', kind: 'result', deliveryKey: 'resolution', chatId: 'group@g.us', text: 'Two won', idempotencyKey: 'resolution' } });
    expect(JSON.parse(listPollOutcomeHandoffs(f.db)[0]!.result_json)).toMatchObject({ status: 'selected', winnerOptionId: 'two' });
  });

  it('recovers the cross-database handoff without duplicate runs and keeps independent actions moving', async () => {
    const f = await fixture(); f.finalize();
    f.engine.enqueueWorkflowRun.mockRejectedValueOnce(new Error('queue down'));
    await recoverPollOutcomes(f.context);
    await recoverPollOutcomes(f.context);
    expect(await f.store.list()).toHaveLength(1);
    const run = (await f.store.list())[0]!;
    expect(run.status).toBe('ready');
    expect(f.promptChoice).not.toHaveBeenCalled();
    const executed = await f.engine.workflowExecutor.run(run.id);
    expect(f.applied).toEqual(['independent']);
    expect(executed?.state.nodes.b?.status).toBe('ready');
    expect(executed?.state.nodes.a?.status).toBe('blocked');
    expect(getPollAggregate(f.db, 'poll')?.poll.status).toBe('resolved');
    await f.engine.workflowExecutor.run(run.id);
    expect(f.applied).toEqual(['independent']);
  });

  it('requires the original requester for post-result approval and rechecks current authorization', async () => {
    const f = await fixture('requester_confirmation'); f.finalize();
    await recoverPollOutcomes(f.context);
    const run = (await f.store.list())[0]!;
    expect(run.status).toBe('awaiting_approval');
    expect(f.promptChoice).toHaveBeenCalledWith(expect.objectContaining({ eligibleVoterIdentityIds: ['requester'] }));
    expect(await f.store.approve(run.id, 'admin', run.state.proposalDigest!, 'confirm')).toBe(false);
    expect(await f.store.approve(run.id, 'requester', run.state.proposalDigest!, 'policy', 'original-confirmation')).toBe(false);
    expect(await f.store.approve(run.id, 'requester', run.state.proposalDigest!, 'confirm')).toBe(true);
    f.authorize.mockRejectedValue(new Error('Permission revoked'));
    expect((await f.engine.workflowExecutor.run(run.id))?.status).toBe('blocked');
    expect(f.applied).toEqual([]);
  });

  it('freezes the prepared program and rejects incomplete option mappings or missing apply policy', async () => {
    const f = await fixture('automatic', 'decide');
    expect(getPollOutcomeConfiguration(f.db, 'poll')?.programDigest).toBe(workflowDigest(f.config.program));
    expect(() => savePollOutcomeConfiguration(f.db, 'poll', { ...f.config, summary: 'Changed' })).toThrow('immutable');
    expect(() => pollOutcomeConfigurationSchema.parse({ version: 1, program: f.config.program, summary: 'Apply change' })).toThrow();
    const node = { ...f.config.program.nodes[0]!, bindings: [{ inputPath: ['value'], source: { kind: 'result' as const, path: ['winnerOptionId'] }, mapping: [{ from: 'None', to: 0 }] }] };
    expect(() => canonicalPollOutcomeProgram({ version: 1, nodes: [node] }, f.definition)).toThrow('Every eligible');
    const mapped = canonicalPollOutcomeProgram({ version: 1, nodes: [{ ...node, bindings: [{ ...node.bindings[0]!, mapping: [{ from: 'option:1', to: 0 }, { from: 'Two', to: 2 }] }] }] }, f.definition);
    expect(mapped.nodes[0]!.bindings[0]!.mapping?.map((entry) => entry.from)).toEqual(['zero', 'two']);
    expect(pollCreationPresetSchema.safeParse({ id: 'preset', label: 'Preset', outcome: { program: f.config.program, policy: 'automatic' } }).success).toBe(false);
    expect(() => canonicalPollOutcomeProgram({ version: 1, nodes: [{ ...node, conditions: [{ path: ['selectedOptionIds'], operator: 'eq', value: 'None' }] }] }, f.definition)).toThrow('includes');
    expect(() => canonicalPollOutcomeProgram({ version: 1, nodes: [{ ...node, conditions: [{ path: ['quorumMet'], operator: 'eq', value: 'true' }] }] }, f.definition)).toThrow('type or operator');
  });
});
