import { describe, expect, it, vi } from 'vitest';
import { MemoryWorkflowRunStore } from '../src/platform/workflows/memoryStore';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { ASSISTANT_RESPONSE_DISPATCHED_FIELD, StaticAssistantToolRegistry, type AssistantToolContext } from '../src/platform/nlAssistant/tools';
import type { AssistantModelTurn, AssistantRunInput } from '../src/platform/nlAssistant/assistant';
import {
  assistantTaskCheckDelayMs, isOpenAssistantTask, pendingCheckDelayMs, privateFollowUpTask, runConfirmedAssistant, taskContinuation
} from '../src/plugins/official/nl-assistant/taskWorkflow';
import type { FlowEngine } from '../src/adminBot/flows/flowEngine';
import type { WorkflowActionResult, WorkflowNode } from '../src/platform/workflows/contracts';
import type { WorkflowRunRecord } from '../src/platform/workflows/store';
import { testMessageActor } from './identityAddressTestDouble';
import { createCoreAssistantTools } from '../src/platform/nlAssistant/coreTools';

const call = (name: string, input: unknown): AssistantModelTurn => ({ kind: 'tool_calls', calls: [{ id: name, name, input }] });
const action = { actionId: 'fixture.poll.create', version: 1, input: { question: 'Crashpads?' } };
const published: WorkflowActionResult = { status: 'completed', output: { pollId: 'poll-1' }, summary: 'Publicada «Crashpads?».' };
const notStarted: WorkflowActionResult = { status: 'failed', reason: 'A sondagem ainda não foi criada.', retryable: true };

function fixture(options: { chatId?: string; deliver?: boolean } = {}) {
  const store = new MemoryWorkflowRunStore();
  const chatId = options.chatId ?? 'group@g.us';
  const group = chatId.endsWith('@g.us');
  const prepare = vi.fn(async (_principal: unknown, node: WorkflowNode) => ({
    input: node.input, guard: { version: 'reviewed' }, effects: [], summary: 'Create a poll'
  }));
  const execute = vi.fn<(...args: unknown[]) => Promise<WorkflowActionResult>>();
  const inspect = vi.fn<(...args: unknown[]) => Promise<WorkflowActionResult>>();
  const enqueueWorkflowRun = vi.fn(async (_runId: string, _delay?: number) => undefined);
  const engine = {
    workflowRuns: store, workflowRuntimeBindingId: 'runtime', enqueueWorkflowRun,
    promptChoice: vi.fn(async () => ({ flowPromptId: 'approval', messageIds: ['approval-message'] })),
    withAssistantWorkflow: async (_owner: unknown, run: () => Promise<unknown>) => run(),
    inspectAssistantWorkflow: vi.fn<FlowEngine['inspectAssistantWorkflow']>().mockResolvedValue({ inputs: [], sessions: [], pendingHandlers: 0 }),
    answerAssistantWorkflow: vi.fn(),
    workflowActions: { prepare, execute, inspect }
  };
  const context = {
    assistantConfig: parseAssistantConfig({ enabled: true, requireConfirmation: false }),
    actor: testMessageActor('requester@c.us', undefined, { identityId: 'requester' }),
    scopeId: 'scope', plane: 'managed_group', invocation: group ? 'mention' : 'direct',
    chatSurface: group ? 'group' : 'private', threadRole: 'starter',
    message: { id: 'request', chatId, timestamp: new Date(), body: 'Make a crashpad poll' },
    context: { caller: { permission: { allowed: true } } }, flowEngine: engine
  } as unknown as AssistantToolContext;
  const registry = new StaticAssistantToolRegistry([]);
  const deliverOutcome = vi.fn(async (_text: string, _key: string) => 'outcome-message');
  const pass = (run?: WorkflowRunRecord, turns: AssistantModelTurn[] = [], overrides: Partial<Parameters<typeof runConfirmedAssistant>[0]> = {}) => runConfirmedAssistant({
    question: context.message.body, context: context.context, config: context.assistantConfig,
    toolContext: context, registry, run, tools: [],
    model: { decide: vi.fn(async () => turns.shift() ?? { kind: 'final', text: 'Done.' }) },
    executeTool: vi.fn(), executeApproved: vi.fn(),
    ...(options.deliver === false ? {} : { deliverOutcome }), ...overrides
  });
  const approved = async () => {
    await pass(undefined, [call('assistant.task.propose', {
      summary: 'Create the poll.', steps: [{ id: 'poll', tool: 'assistant.actions.execute', input: action, inputs: [] }]
    })]);
    const proposed = (await store.list())[0]!;
    expect(await store.approve(proposed.id, 'requester', proposed.state.proposalDigest!, 'confirm')).toBe(true);
    return (await store.get(proposed.id))!;
  };
  const current = async (run: WorkflowRunRecord) => (await store.get(run.id))!;
  return { store, context, registry, engine, execute, inspect, enqueueWorkflowRun, deliverOutcome, pass, approved, current };
}

describe('assistant task outcomes after a crash', () => {
  it('finds an operation the provider already applied and never executes it again', async () => {
    const f = fixture();
    const run = await f.approved();
    // The process dies after the provider applied the operation, before the host saw its result.
    f.execute.mockRejectedValueOnce(new Error('process crashed'));
    await expect(f.pass(run)).rejects.toThrow('process crashed');
    expect(taskContinuation(await f.current(run)).receipts.poll).toMatchObject({ status: 'running', attempts: 1 });

    f.inspect.mockResolvedValue(published);
    const recovered = await f.pass(await f.current(run));

    expect(recovered.kind).toBe('final');
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.inspect).toHaveBeenCalledOnce();
    expect((await f.current(run)).status).toBe('completed');
    // In a group the published poll itself is the answer.
    expect(f.deliverOutcome).not.toHaveBeenCalled();
  });

  it('starts the operation again when the provider reports it never took effect', async () => {
    const f = fixture({ chatId: 'requester@c.us' });
    const run = await f.approved();
    f.execute.mockRejectedValueOnce(new Error('process crashed'));
    await expect(f.pass(run)).rejects.toThrow('process crashed');

    f.inspect.mockResolvedValue(notStarted);
    f.execute.mockResolvedValueOnce(published);
    const recovered = await f.pass(await f.current(run));

    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.execute.mock.calls[1]?.[3]).toBe(f.execute.mock.calls[0]?.[3]);
    const saved = await f.current(run);
    expect(saved.status).toBe('completed');
    expect(taskContinuation(saved).receipts.poll).toMatchObject({ status: 'completed', attempts: 2 });
    // A private requester is told, under a key that a repeated pass reuses.
    expect(f.deliverOutcome).toHaveBeenCalledWith('Publicada «Crashpads?».', `${run.id}:outcome:poll`);
    expect(recovered.text).toBe('');
    expect(taskContinuation(saved).replyMessageIds).toContain('outcome-message');
  });

  it('gives up after three attempts that never took effect and reports it', async () => {
    const f = fixture();
    const run = await f.approved();
    f.execute.mockResolvedValue(notStarted);

    expect((await f.pass(run)).kind).toBe('tool_response_dispatched');
    expect((await f.current(run)).status).toBe('pending');
    expect((await f.pass(await f.current(run))).kind).toBe('tool_response_dispatched');
    const last = await f.pass(await f.current(run));

    expect(f.execute).toHaveBeenCalledTimes(3);
    expect(last.kind).toBe('stopped');
    expect((await f.current(run)).status).toBe('failed');
    expect(f.deliverOutcome).toHaveBeenCalledOnce();
    expect(f.deliverOutcome.mock.calls[0]?.[0]).toContain('A sondagem ainda não foi criada.');
  });
});

describe('assistant task outcomes', () => {
  it('finishes when an unconfirmed read-only command has already sent its response', async () => {
    const f = fixture({ chatId: 'requester@lid' });
    const tool = createCoreAssistantTools().find(tool => tool.descriptor.name === 'command.execute')!;
    f.registry.add(tool);
    f.context.preflightCommand = vi.fn(async () => ({
      status: 'allowed' as const, binding: 'forecast', requiresConfirmation: false
    }));
    const decide = vi.fn(async () => call('command.execute', { body: '/weather Setúbal' }));
    const executeTool = vi.fn<AssistantRunInput['executeTool']>(async (command) => ({
      id: command.id, name: command.name, status: 'ok', content: { [ASSISTANT_RESPONSE_DISPATCHED_FIELD]: true }
    }));
    expect(await f.pass(undefined, [], { model: { decide }, executeTool })).toMatchObject({
      kind: 'tool_response_dispatched', text: ''
    });
    expect(decide).toHaveBeenCalledOnce();
    expect(executeTool).toHaveBeenCalledOnce();
  });

  it('resumes an approved archive command from a plain private reply and confirms the additional choices', async () => {
    const f = fixture({ chatId: 'requester@lid' });
    const request = { ...f.context.message, body: 'Envia-me o histórico do grupo.' };
    f.context.message = request;
    const body = '/chatarchive --get --Principal--';
    f.registry.add(createCoreAssistantTools().find(tool => tool.descriptor.name === 'command.execute')!);
    f.context.preflightCommand = vi.fn(async () => ({
      status: 'allowed' as const, binding: 'archive-command-binding', requiresConfirmation: true
    }));
    const step = { id: 'archive', tool: 'command.execute', input: { body }, inputs: [] };
    await f.pass(undefined, [call('assistant.task.propose', { summary: 'Obter o histórico.', steps: [step] })]);
    const original = (await f.store.list())[0]!;
    const digest = original.state.proposalDigest!;
    expect(await f.store.approve(original.id, 'requester', digest, 'confirm')).toBe(true);

    const format = {
      id: 'archive-format', type: 'prompt' as const, kind: 'choice' as const, purpose: 'flow.core.chatarchive.v2.format',
      stepId: 'format', options: [{ id: 'html', label: 'Página HTML' }, { id: 'web', label: 'Abrir no site' }],
      minSelections: 1, maxSelections: 2, revision: 'format-open'
    };
    const delivery = {
      ...format, id: 'archive-delivery', purpose: 'flow.core.chatarchive.v2.delivery-confirm', stepId: 'delivery-confirm',
      options: [{ id: 'confirm', label: 'Sim, enviar' }], maxSelections: 1, revision: 'delivery-open'
    };
    f.engine.inspectAssistantWorkflow.mockResolvedValue({ inputs: [format], sessions: [], pendingHandlers: 0 });
    const executeApproved = vi.fn<Parameters<typeof runConfirmedAssistant>[0]['executeApproved']>(async (command, context) => {
      expect(context.message.id).toBe(request.id);
      expect(context.approvedCommandBinding).toBe('archive-command-binding');
      return { id: command.id, name: command.name, status: 'ok', content: { outcome: 'executed' } };
    });
    expect(await f.pass(await f.current(original), [
      call('command.execute', { body }), { kind: 'clarify', question: 'Em que formato queres o histórico?' }
    ], { executeApproved })).toMatchObject({ kind: 'clarify' });
    const waiting = await f.current(original);
    expect(waiting).toMatchObject({ status: 'awaiting_input', state: { approvedDigest: digest } });
    const staleModel = { decide: vi.fn() };
    await f.pass(waiting, [], { workerPass: true, model: staleModel });
    expect(staleModel.decide).not.toHaveBeenCalled();

    f.context.message = { ...request, id: 'plain-reply', body: 'ligação e html' };
    const matched = privateFollowUpTask(await f.store.list({ actorIdentityId: 'requester', chatId: request.chatId }));
    expect(matched?.id).toBe(original.id);
    expect(await f.pass(matched, [], { deferPreparation: true })).toMatchObject({ kind: 'continuing' });
    const queued = await f.current(original);
    expect(queued).toMatchObject({ status: 'ready', state: { approvedDigest: digest } });
    expect(taskContinuation(queued).userInputs).toEqual([{ messageId: 'plain-reply', text: 'ligação e html' }]);
    expect(f.enqueueWorkflowRun).toHaveBeenLastCalledWith(original.id, 0);

    f.context.message = request;
    const amended = { ...step, inputs: [
      { field: 'format', label: 'Formato', values: ['Página HTML', 'Abrir no site'] },
      { field: 'delivery-confirm', label: 'Envio', values: ['Sim, enviar'] }
    ] };
    const unsafeAmendment = { ...amended, input: { body: '/chatarchive --get --Outro--' } };
    expect(await f.pass(queued, [
      call('assistant.task.propose', { summary: 'Enviar outro grupo.', steps: [unsafeAmendment] })
    ], { workerPass: true })).toMatchObject({
      kind: 'continuing', history: expect.arrayContaining([expect.objectContaining({
        results: [expect.objectContaining({ status: 'error', content: { error: expect.stringContaining('Keep already-started commands unchanged') } })]
      })])
    });
    const revise = vi.fn<NonNullable<AssistantRunInput['model']>['decide']>(async () =>
      call('assistant.task.propose', { summary: 'Enviar HTML e ligação.', steps: [amended] }));
    expect(await f.pass(await f.current(original), [], { workerPass: true, model: { decide: revise } })).toMatchObject({ kind: 'pending_approval' });
    expect(revise).toHaveBeenCalledWith(expect.objectContaining({ question: expect.stringContaining('ligação e html') }));
    const revised = await f.current(original);
    expect(revised.status).toBe('awaiting_approval');
    expect(revised.state.approvedDigest).toBeUndefined();
    expect(revised.state.proposalDigest).not.toBe(digest);
    expect(f.engine.answerAssistantWorkflow).not.toHaveBeenCalled();
    expect(await f.store.approve(original.id, 'requester', digest, 'confirm')).toBe(false);
    expect(await f.store.approve(original.id, 'requester', revised.state.proposalDigest!, 'confirm')).toBe(true);
    f.engine.answerAssistantWorkflow.mockImplementation(async (answer: { id: string }) => {
      f.engine.inspectAssistantWorkflow.mockResolvedValue({
        inputs: answer.id === format.id ? [delivery] : [], sessions: [], pendingHandlers: 0
      });
      return { accepted: true };
    });
    expect(await f.pass(await f.current(original), [
      call('command.execute', { body }),
      call('assistant.flow.answer', { step: 'archive', id: format.id, type: format.type, revision: format.revision,
        approvedField: 'format', optionIds: ['web', 'html'] }),
      call('assistant.flow.answer', { step: 'archive', id: delivery.id, type: delivery.type, revision: delivery.revision,
        approvedField: 'delivery-confirm', optionIds: ['confirm'] }),
      { kind: 'final', text: 'Enviei o histórico.' }
    ], { executeApproved })).toMatchObject({ kind: 'final' });
    expect(f.engine.answerAssistantWorkflow).toHaveBeenCalledTimes(2);
    expect(f.engine.answerAssistantWorkflow).toHaveBeenNthCalledWith(1, expect.objectContaining({ optionIds: ['web', 'html'] }));
    expect(f.engine.answerAssistantWorkflow).toHaveBeenNthCalledWith(2, expect.objectContaining({ optionIds: ['confirm'] }));
    expect(executeApproved).toHaveBeenCalledOnce();
    expect((await f.current(original)).status).toBe('completed');
  });

  it('binds an ordinary command to the confirmed proposal and never reports a subsequent denial as completion', async () => {
    const f = fixture();
    const body = '/club rename New name';
    f.registry.add(createCoreAssistantTools().find(tool => tool.descriptor.name === 'command.execute')!);
    f.context.preflightCommand = vi.fn(async () => ({
      status: 'allowed' as const, binding: 'binding-for-group-and-command', requiresConfirmation: true
    }));
    const step = { id: 'rename', tool: 'command.execute', input: { body }, inputs: [] };
    await expect(f.pass(undefined, [call('assistant.task.propose', { summary: 'Rename the club.', steps: [step] })]))
      .resolves.toMatchObject({ kind: 'pending_approval' });
    const run = (await f.store.list())[0]!;
    expect(taskContinuation(run).preparedCommands).toEqual({ rename: 'binding-for-group-and-command' });
    await expect(f.store.approve(run.id, 'another-requester', run.state.proposalDigest!, 'confirm')).resolves.toBe(false);
    await expect(f.store.approve(run.id, 'requester', run.state.proposalDigest!, 'confirm')).resolves.toBe(true);
    const executeApproved = vi.fn(async (command, context: AssistantToolContext) => ({
      id: command.id, name: command.name, status: 'denied' as const, content: { outcome: 'denied', binding: context.approvedCommandBinding }
    }));
    const turns = [call('command.execute', { body }), { kind: 'final', text: 'Renamed.' } satisfies AssistantModelTurn];
    const response = await runConfirmedAssistant({
      question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: f.registry, run: await f.current(run), tools: [],
      model: { decide: async () => turns.shift() }, executeTool: vi.fn(), executeApproved
    });
    expect(executeApproved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ input: { body } }), expect.objectContaining({
      approvedCommandBinding: 'binding-for-group-and-command', workflowOperationId: `${run.id}:rename`
    }));
    expect(response.kind).toBe('stopped');
    expect(response.text).not.toBe('Renamed.');
    expect((await f.current(run)).status).not.toBe('completed');
  });

  it('ends a task whose operation failed for good and tells the requester why', async () => {
    const f = fixture();
    const run = await f.approved();
    f.execute.mockResolvedValue({ status: 'pending', operationId: 'op', summary: 'A publicar' });
    f.inspect.mockResolvedValueOnce({ status: 'pending', operationId: 'op', summary: 'A publicar' });

    await f.pass(run);
    const waiting = await f.current(run);
    expect(waiting.status).toBe('pending');
    expect(assistantTaskCheckDelayMs(waiting)).toBeGreaterThan(0);
    await f.pass(waiting);
    expect(f.enqueueWorkflowRun.mock.calls.map((entry) => entry[1])).toEqual([30_000, 60_000]);

    f.inspect.mockResolvedValueOnce({ status: 'failed', reason: 'A sondagem «Crashpads?» não foi publicada.', retryable: false });
    const finished = await f.pass(await f.current(run));

    const saved = await f.current(run);
    expect(finished).toMatchObject({ kind: 'stopped', text: '' });
    expect(saved.status).toBe('failed');
    expect(isOpenAssistantTask(saved)).toBe(false);
    expect(taskContinuation(saved).nextCheckAt).toBeUndefined();
    expect(f.deliverOutcome).toHaveBeenCalledWith(
      expect.stringContaining('A sondagem «Crashpads?» não foi publicada.'), `${run.id}:outcome:poll`);
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it('returns the outcome as text when the caller sends replies itself', async () => {
    const f = fixture({ chatId: 'requester@c.us', deliver: false });
    const run = await f.approved();
    f.execute.mockResolvedValue(published);

    const result = await f.pass(run);

    expect(result).toMatchObject({ kind: 'final', text: 'Publicada «Crashpads?».' });
    expect((await f.current(run)).status).toBe('completed');
  });

  it('backs off pending checks from 30 seconds to 10 minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 40].map(pendingCheckDelayMs))
      .toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000]);
    const run = { id: 'run', revision: 1, status: 'running', state: { continuation: { nextCheckAt: new Date(Date.now() + 60_000).toISOString() } } };
    expect(assistantTaskCheckDelayMs(run as unknown as WorkflowRunRecord)).toBe(0);
  });
});
