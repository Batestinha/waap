import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { MemoryWorkflowRunStore } from '../src/platform/workflows/memoryStore';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { StaticAssistantToolRegistry, type AssistantToolContext } from '../src/platform/nlAssistant/tools';
import { runAssistant, type AssistantModelTurn } from '../src/platform/nlAssistant/assistant';
import { matchAssistantTask, normalizeAssistantProposalIds, runConfirmedAssistant, taskContinuation, registerAssistantTaskApproval, ASSISTANT_TASK_INPUT_PURPOSE } from '../src/plugins/official/nl-assistant/taskWorkflow';
import { scheduleAssistantPreparationProgress, rememberAssistantTaskResponse } from '../src/plugins/official/nl-assistant/commands';
import { MemoryAssistantThreadStore } from '../src/platform/nlAssistant/quoteThread';
import { renderAssistantAcknowledgement } from '../src/plugins/official/nl-assistant/service';
import { testMessageActor } from './identityAddressTestDouble';
import { previewAssistantFlow } from '../src/adminBot/flows/assistantFlowPreview';
import { createPollCreationFlowDefinition } from '../.cache/official-plugin-tests/poll-assistant/src/flow';
import { pollAssistantMessages } from '../.cache/official-plugin-tests/poll-assistant/src/messages';
import type { WorkflowNode } from '../src/platform/workflows/contracts';
import { canonicalJson } from '../src/platform/workflows/contracts';
import type { TranslateFn } from '../packages/plugin-sdk/src/i18n';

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
  const engine = { commandConversations: { classify: vi.fn().mockResolvedValue(undefined), currentChat: vi.fn().mockResolvedValue('group@g.us') },
    sendConversationResult: vi.fn().mockResolvedValue(undefined), workflowRuns: store, workflowRuntimeBindingId: 'runtime', promptChoice,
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
  it('accepts a private prompt reply without changing the original group authority', async () => {
    const f = fixture();
    const handlers = new Map<string, (lock: any) => Promise<boolean>>();
    const enqueueWorkflowRun = vi.fn().mockResolvedValue(undefined);
    const acknowledgePromptLock = vi.fn().mockResolvedValue(true);
    Object.assign(f.context.flowEngine!, { registerPromptHandler: (purpose: string, handler: any) => handlers.set(purpose, handler),
      registerWorkflowRunHandler: vi.fn(), enqueueWorkflowRun, acknowledgePromptLock });
    registerAssistantTaskApproval(f.context.flowEngine, vi.fn());
    await f.run([{ kind: 'clarify', question: 'Which place?' }]);
    const run = (await f.store.list())[0]!;
    const lock = { flowPromptId: 'private-reply', subjectId: run.id, voterIdentityId: 'requester', voterWid: 'requester@c.us',
      selectedOptions: [{ id: 'answer', label: 'Sintra', isFreeText: true, number: 0 }] };
    expect(await handlers.get(ASSISTANT_TASK_INPUT_PURPOSE)!({ ...lock, voterIdentityId: 'someone-else' })).toBe(false);
    expect(await handlers.get(ASSISTANT_TASK_INPUT_PURPOSE)!(lock)).toBe(true);
    const saved = (await f.store.get(run.id))!;
    expect(saved.status).toBe('preparing');
    expect(saved.state.principal.chatId).toBe('group@g.us');
    expect(saved.state.principal.scopeId).toBe('scope');
    expect(taskContinuation(saved).pending.chatId).toBe('group@g.us');
    expect(taskContinuation(saved).userInputs).toEqual([{ messageId: 'assistant-input:private-reply', text: 'Sintra' }]);
    expect(taskContinuation(saved).question).toBeUndefined();
    expect(enqueueWorkflowRun).toHaveBeenLastCalledWith(run.id, 1000);
    expect(acknowledgePromptLock).toHaveBeenCalledWith('private-reply');
  });

  it('recovers an unsent clarification without another model turn or a new delivery key', async () => {
    const f = fixture();
    f.promptChoice.mockRejectedValueOnce(new Error('delivery unavailable'));
    await expect(f.run([{ kind: 'clarify', question: 'Which place?' }])).rejects.toThrow('delivery unavailable');
    const saved = (await f.store.list())[0]!;
    expect(saved.status).toBe('awaiting_input');
    expect(taskContinuation(saved).question?.delivered).toBe(false);
    const first = f.promptChoice.mock.calls[0]![0];
    const decide = vi.fn();
    await runConfirmedAssistant({ run: saved, workerPass: true, question: saved.state.request,
      context: f.context.context, config: f.context.assistantConfig, toolContext: f.context,
      registry: f.registry, tools: [], model: { decide }, executeTool: vi.fn(), executeApproved: vi.fn() });
    expect(decide).not.toHaveBeenCalled();
    expect(f.promptChoice.mock.lastCall?.[0]).toEqual(first);
    expect(taskContinuation((await f.store.get(saved.id))!).question?.delivered).toBe(true);
  });

  it('persists clarification answers and bounded context before queuing, and reuses them after a provider failure', async () => {
    const f = fixture();
    await f.run([{ kind: 'clarify', question: 'Which event and should I ask before applying the winner?' }]);
    const initial = (await f.store.list())[0]!;
    const enqueue = vi.fn().mockResolvedValue(undefined);
    Object.assign(f.context.flowEngine!, { enqueueWorkflowRun: enqueue });
    f.context.message = { ...f.context.message, id: 'clarification', body: 'This group’s event; ask for confirmation.' };
    f.context.context.conversation = { source: 'quote_thread', partial: false, messages: [] } as never;
    const decide = vi.fn().mockRejectedValue(new Error('Assistant model turn timed out'));
    const options = { question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: f.registry, tools: [], model: { decide }, executeTool: vi.fn(), executeApproved: vi.fn() };
    expect((await runConfirmedAssistant({ ...options, run: initial, deferPreparation: true })).kind).toBe('continuing');
    expect(decide).not.toHaveBeenCalled();
    let saved = (await f.store.get(initial.id))!;
    expect(saved.status).toBe('preparing');
    expect(taskContinuation(saved).userInputs).toEqual([{ messageId: 'clarification', text: f.context.message.body }]);
    expect(taskContinuation(saved).pending.conversationContext?.conversation).toEqual(f.context.context.conversation);
    await expect(runConfirmedAssistant({ ...options, run: saved, workerPass: true })).rejects.toThrow('timed out');
    saved = (await f.store.get(initial.id))!;
    expect(saved.leaseToken).toBeUndefined();
    expect(taskContinuation(saved).pending.message.id).toBe('clarification');
    decide.mockResolvedValueOnce({ kind: 'clarify', question: 'Which Éden location?' });
    await runConfirmedAssistant({ ...options, run: saved, workerPass: true });
    expect(decide.mock.lastCall?.[0].question).toContain('This group’s event; ask for confirmation.');
    expect(decide.mock.lastCall?.[0].question).toContain('Make a crashpad poll');
    // Redelivery of a processed answer neither appends it twice nor calls the model.
    decide.mockClear();
    saved = (await f.store.get(initial.id))!;
    await runConfirmedAssistant({ ...options, run: saved, deferPreparation: true });
    expect(decide).not.toHaveBeenCalled();
    expect(taskContinuation((await f.store.get(initial.id))!).userInputs).toHaveLength(1);
    expect(matchAssistantTask([saved], { id: 'clarification' })?.id).toBe(initial.id);
    // A stale worker cannot continue without the next user answer.
    await runConfirmedAssistant({ ...options, run: saved, workerPass: true });
    expect(decide).not.toHaveBeenCalled();
  });

  it('honours the configured model deadline and aborts without executing a late result', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const config = parseAssistantConfig({ model: { turnTimeoutSeconds: 120 } });
      let signal: AbortSignal | undefined;
      const executeTool = vi.fn();
      const pending = runAssistant({ question: 'Slow turn', context: f.context.context, config, tools: [], executeTool,
        model: { decide: async input => { signal = input.signal; return new Promise(() => undefined); } } });
      const rejection = expect(pending).rejects.toThrow('Assistant model turn timed out');
      await vi.advanceTimersByTimeAsync(45_001);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(75_000);
      await rejection;
      expect(signal?.aborted).toBe(true);
      expect(executeTool).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('records a worker response in the original quote thread', async () => {
    const f = fixture();
    const threads = new MemoryAssistantThreadStore();
    await threads.remember({ scopeId: 'scope', message: f.context.message, role: 'user', source: 'assistant.mention' });
    await f.run([{ kind: 'clarify', question: 'Ask before applying the winner?' }]);
    const pending = taskContinuation((await f.store.list())[0]!).pending;
    await rememberAssistantTaskResponse({ getCurrentBotWid: async () => 'bot@lid',
      rememberAssistantQuoteThreadMessage: async input => { await threads.remember(input); }
    }, pending, 'Ask before applying the winner?', 'worker-reply');
    const original = await threads.get('group@g.us', 'request');
    const reply = await threads.get('group@g.us', 'worker-reply');
    expect(reply?.threadId).toBe(original?.threadId);
    expect(reply?.parentId).toBe(original?.id);
    expect(reply?.actorWid).toBe('bot@lid');
  });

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
    expect(enqueueWorkflowRun).toHaveBeenCalledWith((await f.store.list())[0]!.id, 1000);
    expect(((await f.store.list())[0]!.state.continuation as { diagnostics: { sourceMessageId: string; workflowId: string; lastStage: string } }).diagnostics)
      .toMatchObject({ sourceMessageId: 'request', workflowId: (await f.store.list())[0]!.id, lastStage: 'queued' });
  });

  it('retains a preparing workflow when enqueue fails so startup recovery can schedule it', async () => {
    const f = fixture();
    Object.assign(f.context.flowEngine!, { enqueueWorkflowRun: vi.fn().mockRejectedValue(new Error('queue unavailable')) });
    await expect(runConfirmedAssistant({
      question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: f.registry, tools: [], model: { decide: vi.fn() },
      executeTool: vi.fn(), executeApproved: vi.fn(), deferPreparation: true
    })).rejects.toThrow('queue unavailable');
    expect((await f.store.list())[0]?.status).toBe('preparing');
  });

  it('sends one localized acknowledgement after ten seconds of unfinished preparation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    try {
      const f = fixture();
      Object.assign(f.context.flowEngine!, { enqueueWorkflowRun: vi.fn().mockResolvedValue(undefined) });
      await runConfirmedAssistant({ question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
        toolContext: f.context, registry: f.registry, tools: [], model: { decide: vi.fn() },
        executeTool: vi.fn(), executeApproved: vi.fn(), deferPreparation: true });
      const run = (await f.store.list())[0]!;
      const sender = { sendText: vi.fn().mockResolvedValue({ messageId: 'progress' }) };
      const stop = scheduleAssistantPreparationProgress(f.context.flowEngine as never, run, sender as never, 'Estou a pensar…');
      await vi.advanceTimersByTimeAsync(9_999);
      expect(sender.sendText).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await stop();
      expect(sender.sendText).toHaveBeenCalledOnce();
      expect(sender.sendText).toHaveBeenCalledWith('group@g.us', 'Estou a pensar…',
        { idempotencyKey: `${run.id}:acknowledgement`, quotedMessageId: 'request' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a clarification its own acknowledgement key and quoted input', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      Object.assign(f.context.flowEngine!, { enqueueWorkflowRun: vi.fn().mockResolvedValue(undefined) });
      await f.run([{ kind: 'clarify', question: 'Which event?' }]);
      f.context.message = { ...f.context.message, id: 'answer', body: 'This group’s event' };
      await runConfirmedAssistant({ run: (await f.store.list())[0]!, question: f.context.message.body,
        context: f.context.context, config: f.context.assistantConfig, toolContext: f.context,
        registry: f.registry, tools: [], model: { decide: vi.fn() }, executeTool: vi.fn(),
        executeApproved: vi.fn(), deferPreparation: true });
      const run = (await f.store.list())[0]!;
      const sender = { sendText: vi.fn().mockResolvedValue({ messageId: 'progress-answer' }) };
      const stop = scheduleAssistantPreparationProgress(f.context.flowEngine as never, run, sender as never, 'A preparar…');
      await vi.advanceTimersByTimeAsync(10_000);
      await stop();
      expect(sender.sendText).toHaveBeenCalledWith('group@g.us', 'A preparar…', {
        idempotencyKey: `${run.id}:acknowledgement:answer`, quotedMessageId: 'answer'
      });
    } finally { vi.useRealTimers(); }
  });

  it('rechecks clarification state after acquiring a worker lease', async () => {
    const f = fixture();
    Object.assign(f.context.flowEngine!, { enqueueWorkflowRun: vi.fn().mockResolvedValue(undefined) });
    const options = { question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: f.registry, tools: [], model: { decide: vi.fn() },
      executeTool: vi.fn(), executeApproved: vi.fn() };
    await runConfirmedAssistant({ ...options, deferPreparation: true });
    const stale = (await f.store.list())[0]!;
    const newer = (await f.store.get(stale.id))!;
    newer.status = 'awaiting_input';
    await f.store.save(newer);
    await runConfirmedAssistant({ ...options, run: stale, workerPass: true });
    expect(options.model.decide).not.toHaveBeenCalled();
    expect((await f.store.get(stale.id))?.leaseToken).toBeUndefined();
  });

  it('does not choose a variant when preparation finishes before the delay', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    try {
      const f = fixture();
      Object.assign(f.context.flowEngine!, { enqueueWorkflowRun: vi.fn().mockResolvedValue(undefined) });
      await runConfirmedAssistant({ question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
        toolContext: f.context, registry: f.registry, tools: [], model: { decide: vi.fn() },
        executeTool: vi.fn(), executeApproved: vi.fn(), deferPreparation: true });
      const run = (await f.store.list())[0]!;
      const sender = { sendText: vi.fn() };
      const render = vi.fn().mockResolvedValue({ text: 'A variant' });
      const stop = scheduleAssistantPreparationProgress(f.context.flowEngine as never, run, sender as never, render);
      await vi.advanceTimersByTimeAsync(5_000);
      await stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(render).not.toHaveBeenCalled();
      expect(sender.sendText).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the scoped acknowledgement template and delay for queued preparation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    try {
      const f = fixture();
      const config = parseAssistantConfig({ enabled: true, acknowledgement: {
        text: 'Estou a pensar um bocado antes de te responder…', delaySeconds: 20
      } });
      Object.assign(f.context.flowEngine!, { enqueueWorkflowRun: vi.fn().mockResolvedValue(undefined) });
      await runConfirmedAssistant({ question: f.context.message.body, context: f.context.context, config,
        toolContext: f.context, registry: f.registry, tools: [], model: { decide: vi.fn() },
        executeTool: vi.fn(), executeApproved: vi.fn(), deferPreparation: true });
      const run = (await f.store.list())[0]!;
      const rendered = await renderAssistantAcknowledgement(config, undefined, {
        message: f.context.message, actor: f.context.actor, scopeId: f.context.scopeId,
        chatSurface: f.context.chatSurface, invocation: f.context.invocation,
        runtime: { templateMentions: {} }
      });
      const sender = { sendText: vi.fn().mockResolvedValue({ messageId: 'progress' }) };
      const stop = scheduleAssistantPreparationProgress(f.context.flowEngine as never, run, sender as never,
        rendered.text, config.acknowledgement.delaySeconds, rendered.mentions);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sender.sendText).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      await stop();
      expect(sender.sendText).toHaveBeenCalledWith('group@g.us', config.acknowledgement.text,
        { idempotencyKey: `${run.id}:acknowledgement`, quotedMessageId: 'request' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('repairs duplicate proposal IDs without changing field labels or values', () => {
    const proposed = { summary: 'Create two polls', steps: [
      { id: 'poll', tool: 'test.create', input: { target: 'A' }, inputs: [
        { field: 'question', sourceField: 'forged-purpose', label: 'First question', values: ['A?'] },
        { field: 'question', label: 'Second question', values: ['B?'] }
      ] },
      { id: 'poll', tool: 'test.create', input: { target: 'B' }, inputs: [] }
    ] };
    const normalized = normalizeAssistantProposalIds(proposed) as typeof proposed;
    expect(normalized.steps.map((step) => step.id)).toEqual(['poll', 'poll_2']);
    expect(normalized.steps[0]?.inputs).toMatchObject([
      { field: 'question', label: 'First question', values: ['A?'] },
      { field: 'question_2', sourceField: 'question', label: 'Second question', values: ['B?'] }
    ]);
    expect(normalized.steps[0]?.inputs[0]).not.toHaveProperty('sourceField');
  });

  it('records a six-turn preparation with two validation errors and one confirmation', async () => {
    const f = fixture();
    const reads = [1, 2, 3].map((number) => call('test.read', { number }));
    const invalid = call('assistant.task.propose', { ...specification, steps: [{ ...specification.steps[0], input: {} }] });
    const turns = [...reads, invalid, invalid, call('assistant.task.propose', specification)];
    const readTool = { descriptor: { name: 'test.read', description: 'Read only', inputSchema: {}, outputSchema: {}, mutation: 'none' as const, dangerous: false, approval: 'never' as const },
      inputSchema: z.object({ number: z.number() }), outputSchema: z.unknown(), run: () => ({ content: {} }) };
    const registry = new StaticAssistantToolRegistry([...f.registry.list(), readTool]);
    const result = await runConfirmedAssistant({
      question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry, tools: registry.list().map((tool) => tool.descriptor),
      model: { decide: vi.fn(async () => turns.shift() ?? finish) },
      executeTool: async (toolCall) => ({ ...toolCall, status: 'ok', content: toolCall.input }), executeApproved: vi.fn()
    });
    const saved = (await f.store.list())[0]!;
    expect(result.kind).toBe('pending_approval');
    expect(result.text).toBe('');
    expect(f.promptChoice).toHaveBeenCalledOnce();
    expect((saved.state.continuation as { diagnostics: { sourceMessageId: string; workflowId: string; modelTurns: number; validationErrors: unknown[]; promptMessageIds: string[]; lastStage: string } }).diagnostics)
      .toMatchObject({ sourceMessageId: 'request', workflowId: saved.id, modelTurns: 6,
        validationErrors: [expect.objectContaining({ turn: 4 }), expect.objectContaining({ turn: 5 })],
        promptMessageIds: ['approval-message'], lastStage: 'prompt_delivered' });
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
  it('revises a quoted proposal and rejects its old approval digest', async () => {
    const f = fixture();
    const save = f.store.save.bind(f.store);
    vi.spyOn(f.store, 'save').mockImplementation(async (record) => {
      canonicalJson(record.state);
      return save(record);
    });
    const cancelPromptBySubject = vi.fn(async () => undefined);
    Object.assign(f.context.flowEngine!, { cancelPromptBySubject });
    await f.run([call('assistant.task.propose', specification)]);
    const original = (await f.store.list())[0]!;
    f.context.message = { ...f.context.message, id: 'correction', body: 'Change the question to Sunday',
      replyTo: { messageId: 'approval-message' } };
    const deliveryLease = await f.store.claim(original.id);
    expect(deliveryLease).toBeDefined();
    setTimeout(() => { void f.store.release(deliveryLease!); }, 20);
    const revised = { ...specification, summary: 'A Sunday poll', steps: [{ ...specification.steps[0],
      inputs: [{ field: 'question', label: 'Poll question', values: ['How many crashpads can you bring on Sunday?'] }] }] };
    const result = await f.run([call('assistant.task.propose', revised)], await f.store.get(original.id));
    const current = (await f.store.list())[0]!;
    expect(result.kind).toBe('pending_approval');
    expect(cancelPromptBySubject).toHaveBeenCalledWith(expect.objectContaining({ subjectId: original.id }));
    expect(current.state.proposalDigest).not.toBe(original.state.proposalDigest);
    expect(await f.store.approve(current.id, 'requester', original.state.proposalDigest!, 'confirm')).toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
    expect((f.promptChoice.mock.calls[1]?.[0] as { question: string }).question).toContain('Sunday?');
  });
  it('executes the approved prepared action without letting a later model turn replace it', async () => {
    const f = fixture();
    const prepare = vi.fn(async (_principal: unknown, node: WorkflowNode) => ({
      input: node.input, guard: { revision: 'approved' }, effects: [], summary: 'Create a count poll'
    }));
    const execute = vi.fn(async (_principal: unknown, _node: WorkflowNode) =>
      ({ status: 'completed' as const, output: { pollId: 'poll-1' }, summary: 'Poll created' }));
    Object.assign(f.context.flowEngine!, { workflowActions: { prepare, execute, inspect: vi.fn() } });
    const approvedAction = { actionId: 'fixture.poll.create', version: 1, input: { options: [1, 3] } };
    await f.run([call('assistant.task.propose', {
      summary: 'Create the corrected count poll.', steps: [{
        id: 'poll', tool: 'assistant.actions.execute', input: approvedAction, inputs: []
      }]
    })]);
    const approved = await f.approve();
    await f.run([call('assistant.task.propose', {
      summary: 'Wrong new proposal', steps: [{ id: 'poll', tool: 'assistant.actions.execute',
        input: { ...approvedAction, input: { options: [1, 2] } }, inputs: [] }]
    })], approved);

    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[1]).toMatchObject({ input: { options: [1, 3] } });
    expect(f.promptChoice).toHaveBeenCalledOnce();
    expect((await f.store.get(approved!.id))?.status).toBe('completed');
  });
  it('prepares declared actions on the server and waits for a real publication receipt', async () => {
    const f = fixture();
    const translate: TranslateFn = vi.fn((key, values) =>
      key === 'official.nl-assistant.task.proposal' ? `${values?.fields}\n\nPosso avançar?` : key);
    f.context.translate = translate;
    const prepare = vi.fn(async (_principal: unknown, node: WorkflowNode) => ({ input: node.input, guard: { version: 'reviewed' }, effects: [], summary: 'Publish a crashpad count poll for Saturday.',
      proposalText: '*Pergunta*\nCrashpads?\n\n*Opções*\n1) - 2\n2) - 3\n\n*Regra*: Somar as quantidades',
      entries: [{ title: 'Opções', value: '2, 3' }, { title: 'Regra', value: 'Sum the votes' }] }));
    const execute = vi.fn(async () => ({ status: 'pending', operationId: 'op', summary: 'Publishing' }));
    const inspect = vi.fn(async () => ({ status: 'pending', operationId: 'op', summary: 'Publishing' }));
    Object.assign(f.context.flowEngine!, { workflowActions: { prepare, execute, inspect }, enqueueWorkflowRun: vi.fn(async () => undefined) });
    const action = { actionId: 'fixture.poll.create', version: 1, input: { question: 'Crashpads?' } };
    await f.run([call('assistant.actions.execute', action), call('assistant.task.propose', {
      summary: 'Create the requested poll.', steps: [{ id: 'poll', tool: 'assistant.actions.execute', input: action, inputs: [] }]
    })]);
    expect(execute).not.toHaveBeenCalled();
    expect(f.promptChoice).toHaveBeenCalledWith(expect.objectContaining({ question: expect.stringContaining('*Opções*') }));
    expect((f.promptChoice.mock.calls[0]?.[0] as { question: string }).question).toContain('1) - 2');
    expect((f.promptChoice.mock.calls[0]?.[0] as { question: string }).question.match(/\*Regra\*/g)).toHaveLength(1);
    expect(f.promptChoice).toHaveBeenCalledWith(expect.objectContaining({ t: translate }));
    expect((f.promptChoice.mock.calls[0]?.[0] as { question: string }).question).not.toContain('Publish a crashpad count poll');
    const run = await f.approve();
    const pending = await f.run([call('assistant.actions.execute', action), finish], run);
    expect(pending.kind).toBe('tool_response_dispatched');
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
    expect(response.kind).toBe('tool_response_dispatched');
    expect(response.text).toBe('');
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
