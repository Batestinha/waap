import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { MemoryWorkflowRunStore } from '../src/platform/workflows/memoryStore';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { StaticAssistantToolRegistry, type AssistantToolContext } from '../src/platform/nlAssistant/tools';
import type { AssistantModelTurn } from '../src/platform/nlAssistant/assistant';
import { runConfirmedAssistant } from '../src/plugins/official/nl-assistant/taskWorkflow';
import { testMessageActor } from './identityAddressTestDouble';
import { previewAssistantFlow } from '../src/adminBot/flows/assistantFlowPreview';
import { createPollCreationFlowDefinition } from '../src/plugins/official/poll-assistant/flow';
import { pollAssistantMessages } from '../src/plugins/official/poll-assistant/messages';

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
  return { store, context, run, execute, promptChoice, answer, inspect, approve };
}

describe('confirmed assistant tasks', () => {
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
