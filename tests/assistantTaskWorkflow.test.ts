import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { MemoryWorkflowRunStore } from '../src/platform/workflows/memoryStore';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { StaticAssistantToolRegistry, type AssistantToolContext } from '../src/platform/nlAssistant/tools';
import { runAssistant, type AssistantModelTurn } from '../src/platform/nlAssistant/assistant';
import { matchAssistantTask, runConfirmedAssistant } from '../src/plugins/official/nl-assistant/taskWorkflow';
import { testMessageActor } from './identityAddressTestDouble';
import { previewAssistantFlow } from '../src/adminBot/flows/assistantFlowPreview';
import { createPollCreationFlowDefinition } from '../.cache/official-plugin-tests/poll-assistant/src/flow';
import { pollAssistantMessages } from '../.cache/official-plugin-tests/poll-assistant/src/messages';
import type { WorkflowNode } from '../src/platform/workflows/contracts';

const specification = { summary: 'Collect crashpad counts for Saturday.', steps: [
  { id: 'poll', tool: 'test.create', input: { target: 'Saturday' }, inputs: [{ field: 'question', label: 'Poll question', values: ['How many crashpads can you bring?'] }] }
] };
const call = (name: string, input: unknown, id = name): AssistantModelTurn => ({ kind: 'tool_calls', calls: [{ id, name, input }] });
const finish: AssistantModelTurn = { kind: 'final', text: 'Created the poll.' };

function fixture() {
  const store = new MemoryWorkflowRunStore();
  const promptChoice = vi.fn(async (_input: unknown) => ({ flowPromptId: 'approval', messageIds: ['approval-message'] }));
  let waiting = false;
  const answer = vi.fn(async () => { waiting = false; return { accepted: true }; });
  const inspect = vi.fn(async () => ({
    inputs: waiting ? [{ id: 'question-1', type: 'session', purpose: 'test.create', stepId: 'question', kind: 'text', question: 'Question?', options: [], revision: 'revision-1' }] : [],
    sessions: waiting ? [{ id: 'flow', flowType: 'test', status: 'ACTIVE' }] : [{ id: 'flow', flowType: 'test', status: 'COMPLETED' }], pendingHandlers: 0
  }));
  const engine = { workflowRuns: store, workflowRuntimeBindingId: 'runtime', promptChoice,
    withAssistantWorkflow: async (_owner: unknown, execute: () => Promise<unknown>) => execute(),
    inspectAssistantWorkflow: inspect, answerAssistantWorkflow: answer };
  const context = {
    assistantConfig: parseAssistantConfig({ enabled: true, requireConfirmation: false }),
    actor: testMessageActor('requester@c.us', undefined, { identityId: 'requester' }),
    scopeId: 'scope', plane: 'managed_group', invocation: 'mention', chatSurface: 'group', threadRole: 'new',
    message: { id: 'request', chatId: 'group@g.us', timestamp: new Date(), body: 'Make a crashpad poll' },
    context: { caller: { permission: { allowed: true } } }, flowEngine: engine
  } as unknown as AssistantToolContext;
  const registry = new StaticAssistantToolRegistry([{
    descriptor: { name: 'test.create', description: 'Create a request', inputSchema: {}, outputSchema: {}, mutation: 'durable', dangerous: false, approval: 'never' },
    inputSchema: z.object({ target: z.string() }), outputSchema: z.unknown(), run: () => ({ content: {} })
  }]);
  const execute = vi.fn(async (toolCall) => {
    waiting = true;
    return { ...toolCall, status: 'ok' as const, content: { handled: true, assistantResponseDispatched: true } };
  });
  const run = (turns: AssistantModelTurn[], existing?: Awaited<ReturnType<typeof store.get>>) => runConfirmedAssistant({
    question: context.message.body, context: context.context, config: context.assistantConfig,
    toolContext: context, registry, run: existing, tools: registry.list().map((tool) => tool.descriptor),
    model: { decide: vi.fn(async () => turns.shift() ?? finish) }, executeTool: execute, executeApproved: execute
  });
  const approve = async () => {
    const current = (await store.list())[0]!;
    expect(await store.approve(current.id, 'requester', current.state.proposalDigest!, 'confirm')).toBe(true);
    return store.get(current.id);
  };
  return { store, context, registry, run, execute, promptChoice, answer, inspect, approve };
}

describe('confirmed assistant tasks', () => {
  it('bounds a provider call that never returns', async () => {
    const f = fixture();
    await expect(runAssistant({
      question: 'Prepare a task', context: f.context.context, config: f.context.assistantConfig,
      tools: [], executeTool: vi.fn(), modelTurnTimeoutMs: 10,
      model: { decide: () => new Promise(() => undefined) }
    })).rejects.toThrow('Assistant model turn timed out');
  });
  it('queues a new request without calling the model in the inbound handler', async () => {
    const f = fixture();
    const enqueueWorkflowRun = vi.fn(async () => undefined);
    Object.assign(f.context.flowEngine!, { enqueueWorkflowRun });
    const decide = vi.fn(async () => finish);
    const result = await runConfirmedAssistant({
      question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: new StaticAssistantToolRegistry([]), tools: [],
      model: { decide }, executeTool: vi.fn(), executeApproved: vi.fn(), deferPreparation: true
    });
    expect(result.kind).toBe('continuing');
    expect(decide).not.toHaveBeenCalled();
    expect((await f.store.list())[0]?.status).toBe('preparing');
    expect(enqueueWorkflowRun).toHaveBeenCalledOnce();
  });

  it('saves one model turn per worker pass and resumes after a crash', async () => {
    const f = fixture();
    const enqueueWorkflowRun = vi.fn(async () => undefined);
    Object.assign(f.context.flowEngine!, { enqueueWorkflowRun });
    const turns = [call('assistant.flow.inspect', {}), call('assistant.task.propose', specification)];
    const decide = vi.fn(async () => turns.shift() ?? finish);
    const runPass = async (run?: Awaited<ReturnType<typeof f.store.get>>) => runConfirmedAssistant({
      question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: f.registry, tools: f.registry.list().map((tool) => tool.descriptor), run,
      model: { decide }, executeTool: vi.fn(), executeApproved: vi.fn(), workerPass: true
    });
    const first = await runPass();
    expect(first.kind).toBe('continuing');
    const saved = (await f.store.list())[0]!;
    expect(saved.status).toBe('preparing');
    expect((saved.state.continuation as { history: unknown[] }).history).toHaveLength(1);
    const second = await runPass(await f.store.get(saved.id));
    expect(second.kind).toBe('pending_approval');
    expect(decide).toHaveBeenCalledTimes(2);
    expect(f.promptChoice).toHaveBeenCalledOnce();
    expect((await f.store.get(saved.id))?.status).toBe('awaiting_approval');
  });

  it('redelivers an interrupted proposal with the same prompt key', async () => {
    const f = fixture();
    f.promptChoice.mockRejectedValueOnce(new Error('delivery interrupted'));
    const runPass = async (run?: Awaited<ReturnType<typeof f.store.get>>) => runConfirmedAssistant({
      question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: f.registry, tools: f.registry.list().map((tool) => tool.descriptor), run,
      model: { decide: vi.fn(async () => call('assistant.task.propose', specification)) },
      executeTool: vi.fn(), executeApproved: vi.fn(), workerPass: true
    });
    await expect(runPass()).rejects.toThrow('delivery interrupted');
    const saved = (await f.store.list())[0]!;
    expect(saved.status).toBe('awaiting_approval');
    const result = await runPass(await f.store.get(saved.id));
    expect(result.kind).toBe('pending_approval');
    expect(f.promptChoice).toHaveBeenCalledTimes(2);
    expect((f.promptChoice.mock.calls[0]?.[0] as { questionSendOptions: { idempotencyKey: string } }).questionSendOptions.idempotencyKey)
      .toBe((f.promptChoice.mock.calls[1]?.[0] as { questionSendOptions: { idempotencyKey: string } }).questionSendOptions.idempotencyKey);
  });

  it('reuses a previously delivered confirmation prompt', async () => {
    const f = fixture();
    await f.run([call('assistant.task.propose', specification)]);
    const saved = (await f.store.list())[0]!;
    const recoverAssistantProposalPrompt = vi.fn(async () => ['approval-message']);
    Object.assign(f.context.flowEngine!, { recoverAssistantProposalPrompt });
    const result = await runConfirmedAssistant({
      question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: f.registry, tools: f.registry.list().map((tool) => tool.descriptor),
      run: saved, model: { decide: vi.fn() }, executeTool: vi.fn(), executeApproved: vi.fn(), workerPass: true
    });
    expect(result.kind).toBe('pending_approval');
    expect(recoverAssistantProposalPrompt).toHaveBeenCalledOnce();
    expect(f.promptChoice).toHaveBeenCalledOnce();
  });
  it('prepares declared actions on the server and waits for a real publication receipt', async () => {
    const f = fixture();
    const prepare = vi.fn(async (_principal: unknown, node: WorkflowNode) => ({ input: node.input, guard: { version: 'reviewed' }, effects: [], summary: 'Publish a crashpad count poll for Saturday.' }));
    const execute = vi.fn(async () => ({ status: 'pending', operationId: 'op', summary: 'Publishing' }));
    const inspect = vi.fn(async () => ({ status: 'pending', operationId: 'op', summary: 'Publishing' }));
    Object.assign(f.context.flowEngine!, { workflowActions: { prepare, execute, inspect }, enqueueWorkflowRun: vi.fn(async () => undefined) });
    const action = { actionId: 'fixture.poll.create', version: 1, input: { question: 'Crashpads?' } };
    await f.run([call('assistant.actions.execute', action), call('assistant.task.propose', {
      summary: 'Create the requested poll.', steps: [{ id: 'poll', tool: 'assistant.actions.execute', input: action, inputs: [] }]
    })]);
    expect(execute).not.toHaveBeenCalled();
    expect(f.promptChoice).toHaveBeenCalledWith(expect.objectContaining({ question: expect.stringContaining('Publish a crashpad count poll') }));
    const run = await f.approve();
    const pending = await f.run([call('assistant.actions.execute', action), finish], run);
    expect(pending.kind).toBe('stopped');
    expect((await f.store.get(run!.id))?.status).toBe('pending');
    expect(execute).toHaveBeenCalledOnce();
    const waiting = await f.run([], await f.store.get(run!.id));
    expect(waiting.text).toBe('');
    inspect.mockResolvedValue({ status: 'completed', output: { pollId: 'poll' }, summary: 'Published' } as never);
    await f.run([call('assistant.actions.execute', action), finish], await f.store.get(run!.id));
    expect((await f.store.get(run!.id))?.status).toBe('completed');
    expect(execute).toHaveBeenCalledOnce();
  });

  it('does not attach an unrelated quote to the requester’s other task', async () => {
    const f = fixture();
    await f.run([call('assistant.task.propose', specification)]);
    const runs = await f.store.list();
    expect(matchAssistantTask(runs, { id: 'new-request', replyTo: { messageId: 'unrelated' } })).toBeUndefined();
    expect(matchAssistantTask(runs, { id: 'continued', replyTo: { messageId: 'approval-message' } })?.id).toBe(runs[0]!.id);
    expect(matchAssistantTask(runs, { id: 'continued' }, ['request', 'bot-answer'])?.id).toBe(runs[0]!.id);
  });
  it('requires a proposal even when legacy confirmation is disabled and the tool opts out', async () => {
    const f = fixture();
    const result = await f.run([call('test.create', { target: 'Saturday' }), call('assistant.task.propose', specification)]);
    expect(result.kind).toBe('pending_approval');
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.promptChoice).toHaveBeenCalledOnce();
    expect(f.promptChoice.mock.calls[0]?.[0]).toMatchObject({ eligibleVoterIdentityIds: ['requester'] });
  });

  it('resumes the saved task and completes the menu after requester confirmation', async () => {
    const f = fixture();
    await f.run([call('assistant.task.propose', specification)]);
    const saved = await f.approve();
    const response = await f.run([
      call('test.create', { target: 'Saturday' }), call('assistant.flow.inspect', {}),
      call('assistant.flow.answer', { step: 'poll', id: 'question-1', type: 'session', revision: 'revision-1', approvedField: 'question', text: specification.steps[0]!.inputs[0]!.values[0] }), finish
    ], saved);
    expect(response.kind).toBe('final');
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.answer).toHaveBeenCalledOnce();
    expect((await f.store.get(saved!.id))?.status).toBe('completed');
  });

  it('does not mistake a handled command or a dispatched reply for a finished task', async () => {
    const f = fixture();
    await f.run([call('assistant.task.propose', specification)]);
    const saved = await f.approve();
    const response = await f.run([call('test.create', { target: 'Saturday' }), finish], saved);
    expect(response.kind).toBe('stopped');
    expect((await f.store.get(saved!.id))?.status).toBe('awaiting_input');
  });

  it('rejects answers that differ from the approved values', async () => {
    const f = fixture();
    await f.run([call('assistant.task.propose', specification)]);
    const response = await f.run([call('test.create', { target: 'Saturday' }), call('assistant.flow.answer', {
      step: 'poll', id: 'question-1', type: 'session', revision: 'revision-1', approvedField: 'question', text: 'A different poll'
    }), finish], await f.approve());
    expect(f.answer).not.toHaveBeenCalled();
    expect(response.history.flatMap((entry) => entry.results).at(-1)?.content).toMatchObject({ error: expect.stringContaining('differs') });
  });

  it('rejects approval and resumption by a different requester', async () => {
    const f = fixture();
    await f.run([call('assistant.task.propose', specification)]);
    const saved = (await f.store.list())[0]!;
    expect(await f.store.approve(saved.id, 'someone-else', saved.state.proposalDigest!, 'confirm')).toBe(false);
    f.context.actor = testMessageActor('someone-else@c.us', undefined, { identityId: 'someone-else' });
    await expect(f.run([finish], saved)).rejects.toThrow('ownership');
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('does not repeat a command when the model requests the same approved step twice', async () => {
    const f = fixture();
    await f.run([call('assistant.task.propose', specification)]);
    await f.run([call('test.create', { target: 'Saturday' }, 'a'), call('test.create', { target: 'Saturday' }, 'b'), finish], await f.approve());
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it('stops the current batch at the proposal so later calls cannot run before approval', async () => {
    const f = fixture();
    await f.run([{ kind: 'tool_calls', calls: [
      { id: 'proposal', name: 'assistant.task.propose', input: specification },
      { id: 'effect', name: 'test.create', input: { target: 'Saturday' } }
    ] }]);
    expect(f.execute).not.toHaveBeenCalled();
  });
});

describe('pure creation preview', () => {
  it('exposes count-poll fields and validates answers without any runtime or transport', () => {
    const t = (key: string) => pollAssistantMessages[key] ?? key;
    const definition = createPollCreationFlowDefinition({ t, locale: 'en', preferences: {
      timezone: 'Europe/Lisbon', maxDeadlineMinutes: 10080, defaultClosing: { kind: 'manual' }, defaultQuorum: { kind: 'none' }
    }, flowInstanceId: 'preview' });
    const initial = previewAssistantFlow(definition);
    expect(initial.current?.field).toBe('purpose');
    const countLabel = definition.steps.purpose!.options!.find((option) => option.value === 'count')!.label;
    const next = previewAssistantFlow(definition, { purpose: countLabel });
    expect(next.current?.field).toBe('count-question');
    expect(next.availableFields?.some((field) => field.field === 'count-options')).toBe(true);
  });
});
