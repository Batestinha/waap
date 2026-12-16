import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { MemoryWorkflowRunStore } from '../src/platform/workflows/memoryStore';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { StaticAssistantToolRegistry, type AssistantToolContext } from '../src/platform/nlAssistant/tools';
import type { AssistantModelTurn } from '../src/platform/nlAssistant/assistant';
import {
  ASSISTANT_TASK_INPUT_PURPOSE, acceptPrivateTaskAnswer, approvedFieldFits, assistantInteractionPolicy, assistantTaskQuotedMessageId, assistantTaskResultChat,
  runConfirmedAssistant, taskContinuation
} from '../.cache/official-plugin-tests/legacy-assistant/taskWorkflow';
import { CommandConversationService, commandConversationExecution } from '../src/adminBot/router/commandConversation';
import type { CommandInteractionPolicy } from '../packages/plugin-sdk/src/command-interaction';
import type { FlowPromptLock } from '../packages/plugin-sdk/src/flow-prompts';
import { commandConversationDatabase } from './support/commandConversationDatabase';
import { testMessageActor } from './identityAddressTestDouble';

const specification = { summary: 'Collect crashpad counts for Saturday.', steps: [
  { id: 'poll', tool: 'test.create', input: { target: 'Saturday' }, inputs: [{ field: 'question', label: 'Poll question', values: ['How many crashpads?'] }] }
] };

function fixture(chatId = 'group@g.us') {
  const store = new MemoryWorkflowRunStore();
  const promptChoice = vi.fn(async (_input: Record<string, unknown>) => {
    const index = promptChoice.mock.calls.length;
    return { flowPromptId: `prompt-${index}`, messageIds: [`prompt-message-${index}`] };
  });
  const enqueueWorkflowRun = vi.fn(async () => undefined);
  const acknowledgePromptLock = vi.fn(async () => undefined);
  const commandConversations = new CommandConversationService(commandConversationDatabase());
  const cancelPromptBySubject = vi.fn(async () => 1);
  const engine = { workflowRuns: store, workflowRuntimeBindingId: 'runtime', promptChoice, enqueueWorkflowRun,
    acknowledgePromptLock, commandConversations, cancelPromptBySubject,
    withAssistantWorkflow: async (_owner: unknown, execute: () => Promise<unknown>) => execute(),
    inspectAssistantWorkflow: vi.fn(async () => ({ inputs: [], sessions: [], pendingHandlers: 0 })) };
  const context = {
    assistantConfig: parseAssistantConfig({ enabled: true, requireConfirmation: false }),
    actor: testMessageActor('requester@c.us', undefined, { identityId: 'requester' }),
    scopeId: 'scope', plane: 'managed_group', invocation: 'mention',
    chatSurface: chatId.endsWith('@g.us') ? 'group' : 'private', threadRole: 'new',
    message: { id: 'request', chatId, timestamp: new Date(), body: 'Organise Saturday' },
    context: { caller: { permission: { allowed: true } } }, flowEngine: engine
  } as unknown as AssistantToolContext;
  const registry = new StaticAssistantToolRegistry([{
    descriptor: { name: 'test.create', description: 'Create a request', inputSchema: {}, outputSchema: {}, mutation: 'durable', dangerous: false, approval: 'never' },
    inputSchema: z.object({ target: z.string() }), outputSchema: z.unknown(), run: () => ({ content: {} })
  }]);
  const modelInputs: unknown[] = [];
  const run = (turns: AssistantModelTurn[], existing?: Awaited<ReturnType<typeof store.get>>, workerPass = false) => runConfirmedAssistant({
    question: context.message.body, context: context.context, config: context.assistantConfig, workerPass,
    toolContext: context, registry, run: existing, tools: registry.list().map((tool) => tool.descriptor),
    model: { decide: vi.fn(async (input: unknown) => { modelInputs.push(input); return turns.shift() ?? { kind: 'final', text: 'Done.' }; }) },
    executeTool: vi.fn(), executeApproved: vi.fn()
  });
  const answer = async (id: string, body: string) => {
    context.message = { ...context.message, id, body };
    return (await store.list())[0]!;
  };
  return { store, engine, context, run, answer, promptChoice, enqueueWorkflowRun, acknowledgePromptLock, modelInputs, cancelPromptBySubject };
}

function lock(flowPromptId: string, subjectId: string, label: string, voterIdentityId = 'requester'): FlowPromptLock {
  return { flowPromptId, subjectId, voterIdentityId, voterWid: 'requester@c.us', purpose: ASSISTANT_TASK_INPUT_PURPOSE,
    selectedOptions: [{ id: 'answer', label, isFreeText: true }] } as unknown as FlowPromptLock;
}

describe('assistant group task conversations', () => {
  it('keeps two questions in the group, asks the third privately, and resumes the task with its answer', async () => {
    const f = fixture();
    expect(await f.run([{ kind: 'clarify', question: 'Which Saturday?' }])).toMatchObject({ kind: 'clarify', text: 'Which Saturday?' });
    let task = await f.answer('answer-1', 'The 6th');
    expect(await f.run([{ kind: 'clarify', question: 'Which crag?' }], task)).toMatchObject({ kind: 'clarify', text: 'Which crag?' });
    task = await f.answer('answer-2', 'Sintra');
    expect(await f.run([{ kind: 'clarify', question: 'What time?' }], task)).toMatchObject({ kind: 'tool_response_dispatched', text: '' });

    expect(f.promptChoice).toHaveBeenCalledTimes(1);
    const saved = (await f.store.get(task.id))!;
    const conversation = taskContinuation(saved).conversation!;
    expect(conversation).toMatchObject({ originChatId: 'group@g.us', originContext: 'group', originMessageId: 'request',
      policy: { kind: 'brief', conversationAudience: 'requester', resultAudience: 'invoking_chat' } });
    expect(conversation.requesterChatId).not.toBe('group@g.us');
    // The engine's delivery of that private question announces the move in the group.
    await f.engine.commandConversations.beforePrivateDelivery(conversation, conversation.requesterChatId,
      { sendText: vi.fn(async () => ({ messageId: 'notice' })) } as never, ((key: string) => key) as never);
    expect(f.promptChoice.mock.calls[0]![0]).toMatchObject({ commandConversationId: conversation.id,
      purpose: ASSISTANT_TASK_INPUT_PURPOSE, subjectId: task.id, question: 'What time?',
      recipientWids: [conversation.requesterChatId], eligibleVoterIdentityIds: ['requester'], freeTextOption: { id: 'answer' } });
    expect(saved.status).toBe('awaiting_input');
    expect(taskContinuation(saved).replyMessageIds).toContain('prompt-message-1');

    expect(await acceptPrivateTaskAnswer(f.engine as never, lock('prompt-1', task.id, '10:00'))).toBe(true);
    const resumed = (await f.store.get(task.id))!;
    expect(resumed.status).toBe('preparing');
    expect(taskContinuation(resumed).userInputs?.at(-1)).toEqual({ messageId: 'assistant-input:prompt-1', text: '10:00' });
    expect(taskContinuation(resumed).pending.message.id).toBe('assistant-input:prompt-1');
    expect(assistantTaskQuotedMessageId(resumed, taskContinuation(resumed).pending.message.id)).toBe('request');
    expect(f.enqueueWorkflowRun).toHaveBeenLastCalledWith(task.id, 0);
    expect(f.acknowledgePromptLock).toHaveBeenCalledWith('prompt-1');

    // Redelivery of the same answer neither appends it again nor loses the queued pass.
    await acceptPrivateTaskAnswer(f.engine as never, lock('prompt-1', task.id, '10:00'));
    expect(taskContinuation((await f.store.get(task.id))!).userInputs).toHaveLength(3);
    expect(f.enqueueWorkflowRun).toHaveBeenCalledTimes(2);

    // The queued worker pass resumes from the saved group context; its next question stays private.
    const queued = (await f.store.get(task.id))!;
    f.context.message = { ...taskContinuation(queued).pending.message, timestamp: new Date() };
    expect(await f.run([{ kind: 'clarify', question: 'How many people?' }], queued, true))
      .toMatchObject({ kind: 'tool_response_dispatched' });
    expect(f.promptChoice).toHaveBeenCalledTimes(2);
    expect(f.promptChoice.mock.calls[1]![0]).toMatchObject({ purpose: ASSISTANT_TASK_INPUT_PURPOSE, question: 'How many people?' });
    expect((await f.store.get(task.id))!.state.principal.chatId).toBe('group@g.us');
    // Only the pass after the move is told that its words now reach the requester privately.
    const told = f.modelInputs.map((input) => JSON.stringify(input).includes('"taskConversation":{"continuesIn":"requester_private_chat"}'));
    expect(told[0]).toBe(false);
    expect(told.at(-1)).toBe(true);
  });

  it('acknowledges an answer to a question that is no longer open without resuming the task', async () => {
    const f = fixture();
    await f.run([{ kind: 'clarify', question: 'Which Saturday?' }]);
    const task = (await f.store.list())[0]!;
    expect(await acceptPrivateTaskAnswer(f.engine as never, lock('stale', task.id, 'Too late', 'someone-else'))).toBe(true);
    expect(f.acknowledgePromptLock).toHaveBeenCalledWith('stale');
    expect(f.enqueueWorkflowRun).not.toHaveBeenCalled();
    expect(taskContinuation((await f.store.get(task.id))!).userInputs ?? []).toHaveLength(0);
  });

  it('keeps a private task in its chat without a conversation', async () => {
    const f = fixture('requester@c.us');
    expect(await f.run([{ kind: 'clarify', question: 'Which Saturday?' }])).toMatchObject({ kind: 'clarify', text: 'Which Saturday?' });
    for (let index = 1; index <= 3; index++) {
      const task = await f.answer(`answer-${index}`, `Answer ${index}`);
      expect((await f.run([{ kind: 'clarify', question: `Question ${index}?` }], task)).kind).toBe('clarify');
    }
    expect(f.promptChoice).not.toHaveBeenCalled();
    expect(taskContinuation((await f.store.list())[0]!).conversation).toBeUndefined();
  });

  it('sends a group task’s approval through its conversation', async () => {
    const f = fixture();
    const result = await f.run([{ kind: 'tool_calls', calls: [{ id: 'propose', name: 'assistant.task.propose', input: specification }] }]);
    expect(result.kind).toBe('pending_approval');
    const task = (await f.store.list())[0]!;
    const conversation = taskContinuation(task).conversation!;
    expect(f.promptChoice.mock.calls[0]![0]).toMatchObject({ commandConversationId: conversation.id, subjectId: task.id });
  });

  it.each([['declared', true], ['undeclared', false]] as const)('runs an approved %s command inside the task conversation only when it declares its policy', async (_label, declared) => {
    const f = fixture();
    const guided = { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } as const;
    Object.assign(f.context.assistantConfig, { allowCommandExecution: true });
    Object.assign(f.context, {
      commandInventory: () => [{ namespace: 'event', subcommand: 'new', metadata: { plane: 'group_operation', conversation: 'group_to_private', ...(declared ? { interactionPolicy: guided } : {}) } }],
      preflightCommand: vi.fn(async () => ({ status: 'allowed', binding: 'binding-1' }))
    });
    const seen: unknown[] = [];
    const executeApproved = vi.fn(async (toolCall: { id: string; name: string; input: unknown }) => {
      seen.push(commandConversationExecution.getStore());
      return { ...toolCall, status: 'ok' as const, content: { outcome: 'executed', handled: true } };
    });
    const commandTool = { descriptor: { name: 'command.execute', description: 'Run a command', inputSchema: {}, outputSchema: {}, mutation: 'durable', dangerous: false, approval: 'always' },
      inputSchema: z.object({ body: z.string(), targetId: z.string().optional() }), outputSchema: z.unknown(), run: () => ({ content: {} }) };
    const registry = new StaticAssistantToolRegistry([commandTool as never]);
    const run = (turns: AssistantModelTurn[], existing?: Awaited<ReturnType<typeof f.store.get>>) => runConfirmedAssistant({
      question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig, toolContext: f.context,
      registry, run: existing, tools: registry.list().map((tool) => tool.descriptor),
      model: { decide: vi.fn(async () => turns.shift() ?? { kind: 'final', text: 'Done.' }) }, executeTool: vi.fn(), executeApproved
    });
    const step = { id: 'event', tool: 'command.execute', input: { body: '/event new' }, inputs: [] };
    await run([{ kind: 'tool_calls', calls: [{ id: 'propose', name: 'assistant.task.propose', input: { summary: 'Create the event.', steps: [step] } }] }]);
    const proposed = (await f.store.list())[0]!;
    const conversation = taskContinuation(proposed).conversation!;
    expect(conversation.policy).toEqual(guided);
    expect(await f.store.approve(proposed.id, 'requester', proposed.state.proposalDigest!, 'confirm')).toBe(true);
    await run([{ kind: 'tool_calls', calls: [{ id: 'run', name: 'command.execute', input: step.input }] }], await f.store.get(proposed.id));
    expect(executeApproved).toHaveBeenCalledOnce();
    // An unmigrated command keeps its own handling, even though its implied policy shaped the task.
    if (declared) expect(seen[0]).toMatchObject({ id: conversation.id, policy: guided });
    else expect(seen[0]).toBeUndefined();
  });

  it('sends a result privately only once a personal guided conversation has moved there', async () => {
    const f = fixture();
    await f.run([{ kind: 'clarify', question: 'Which Saturday?' }]);
    const task = (await f.store.list())[0]!;
    // A brief task answers where it was asked.
    expect(await assistantTaskResultChat(f.engine as never, task.id)).toBeUndefined();
    const guided = { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } as const;
    const conversation = { ...taskContinuation(task).conversation!, policy: guided };
    await f.engine.commandConversations.classify(conversation);
    const current = (await f.store.get(task.id))!;
    current.state.continuation = { ...current.state.continuation, conversation } as never;
    expect(await f.store.save(current)).toBe(true);
    // Not moved yet: a result never starts the move on its own.
    expect(await assistantTaskResultChat(f.engine as never, task.id)).toBeUndefined();
    const sendText = vi.fn(async () => ({ messageId: 'notice' }));
    await f.engine.commandConversations.beforePrivateDelivery(conversation, conversation.requesterChatId,
      { sendText } as never, ((key: string) => key) as never);
    expect(await assistantTaskResultChat(f.engine as never, task.id)).toBe(conversation.requesterChatId);
    // Without conversation support the result keeps its chat.
    expect(await assistantTaskResultChat({ workflowRuns: f.store } as never, task.id)).toBeUndefined();
  });

  it('ends a task that runs out of turns plainly instead of leaving it paused', async () => {
    const f = fixture();
    await f.run([{ kind: 'clarify', question: 'Which Saturday?' }]);
    const task = await f.answer('answer-1', 'The 6th');
    f.context.assistantConfig = parseAssistantConfig({ enabled: true, requireConfirmation: false, maxWorkflowTurns: 1 });
    const cancelAssistantWorkflow = vi.fn(async () => undefined);
    Object.assign(f.engine, { cancelAssistantWorkflow });
    expect(await f.run([{ kind: 'final', text: 'Not reached.' }], task)).toMatchObject({
      kind: 'stopped', text: expect.stringContaining('I used every step this task may take') });
    expect((await f.store.get(task.id))!.status).toBe('cancelled');
    // Nothing was approved, so the task holds no flows to release.
    expect(cancelAssistantWorkflow).not.toHaveBeenCalled();
  });

  it('matches an approved field to a flow step by its trailing words only when that is unambiguous', () => {
    expect(approvedFieldFits('decide-question', 'decide-question', ['decide-question'])).toBe(true);
    expect(approvedFieldFits('decide-question', 'question', ['purpose', 'question', 'options'])).toBe(true);
    expect(approvedFieldFits('ballot-delivery', 'ballotDelivery', ['question', 'ballotDelivery'])).toBe(true);
    expect(approvedFieldFits('decide-question', 'options', ['question', 'options'])).toBe(false);
    expect(approvedFieldFits('decide-question', 'tion', ['tion'])).toBe(false);
    expect(approvedFieldFits('question', 'decide-question', ['decide-question'])).toBe(false);
    // Two approved fields could name the step: only the exact one counts.
    expect(approvedFieldFits('decide-question', 'question', ['question', 'decide-question'])).toBe(false);
    // Leading words count when no approved field fits by its trailing words.
    expect(approvedFieldFits('outcome-enabled', 'outcome', ['question', 'outcome', 'ballotDelivery'])).toBe(true);
    expect(approvedFieldFits('decide-question', 'decide', ['decide', 'question'])).toBe(false);
    expect(approvedFieldFits('decide-question', 'question', ['decide', 'question'])).toBe(true);
    expect(approvedFieldFits('outcome-enabled', 'outcome', ['outcome', 'outcomeEnabledNote'])).toBe(true);
  });

  it('combines the task policy with the commands it prepares', () => {
    const brief: CommandInteractionPolicy = { kind: 'brief', conversationAudience: 'requester', resultAudience: 'invoking_chat' };
    const guided: CommandInteractionPolicy = { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' };
    const shared: CommandInteractionPolicy = { kind: 'guided', conversationAudience: 'invoking_chat', resultAudience: 'invoking_chat' };
    expect(assistantInteractionPolicy()).toEqual(brief);
    expect(assistantInteractionPolicy(undefined, guided)).toEqual(guided);
    expect(assistantInteractionPolicy(guided, brief).kind).toBe('guided');
    expect(assistantInteractionPolicy(undefined, { ...brief, kind: 'immediate' }).kind).toBe('brief');
    // An unmigrated same-chat command keeps the exchange where it was invoked.
    expect(assistantInteractionPolicy(undefined, shared)).toEqual(shared);
  });
});

describe('assistant questions with likely answers', () => {
  it('asks several questions with likely answers as one form, and reads the submitted answers with their questions', async () => {
    const f = fixture('requester@c.us');
    const questions = [{ question: 'Which day?', options: ['Saturday', 'Sunday'] }, { question: 'Which crag?', options: ['Sintra', 'Cascais'] }];
    expect(await f.run([{ kind: 'clarify', question: 'A few details:', questions }]))
      .toMatchObject({ kind: 'tool_response_dispatched', text: '' });
    const task = (await f.store.list())[0]!;
    expect(f.promptChoice).toHaveBeenCalledTimes(1);
    expect(f.promptChoice.mock.calls[0]![0]).toMatchObject({ purpose: ASSISTANT_TASK_INPUT_PURPOSE, subjectId: task.id, question: 'A few details:',
      nativeSpec: { kind: 'form', fields: [{ id: 'q1', label: 'Which day?' }, { id: 'q2', label: 'Which crag?' }] },
      options: [{ id: 'submit' }], freeTextOption: { id: 'answer' } });

    const submitted = { ...lock('prompt-1', task.id, 'Submit'), selectedOptions: [{ id: 'submit', label: 'Submit', number: 1 }],
      formAnswers: { q1: 'q1o1', q2: 'q2o2' } } as FlowPromptLock;
    expect(await acceptPrivateTaskAnswer(f.engine as never, submitted)).toBe(true);
    const continuation = taskContinuation((await f.store.get(task.id))!);
    expect(continuation.userInputs?.at(-1)).toEqual({ messageId: 'assistant-input:prompt-1', text: 'Which day?: Saturday\nWhich crag?: Cascais' });
    expect(continuation).not.toHaveProperty('questionForm');
  });

  it('asks the questions as text when the form cannot be shown', async () => {
    const f = fixture('requester@c.us');
    f.promptChoice.mockRejectedValueOnce(new Error('The saved native flow presentation is unavailable.'));
    const questions = [{ question: 'Which day?', options: ['Saturday', 'Sunday'] }, { question: 'Which crag?', options: ['Sintra', 'Cascais'] }];
    expect(await f.run([{ kind: 'clarify', question: 'A few details:', questions }]))
      .toMatchObject({ kind: 'tool_response_dispatched', text: '' });
    const task = (await f.store.list())[0]!;
    expect(f.cancelPromptBySubject).toHaveBeenCalledWith({ purpose: ASSISTANT_TASK_INPUT_PURPOSE, subjectId: task.id });
    const text = f.promptChoice.mock.calls[1]![0];
    expect(text).toMatchObject({ question: 'A few details:\n\n1. Which day?\n• Saturday\n• Sunday\n\n2. Which crag?\n• Sintra\n• Cascais',
      options: [], freeTextOption: { id: 'answer' } });
    expect(text).not.toHaveProperty('nativeSpec');
    expect(taskContinuation((await f.store.get(task.id))!)).not.toHaveProperty('questionForm');
  });

  it('offers likely answers with images as a carousel WABP may show', async () => {
    const f = fixture('requester@c.us');
    expect(await f.run([{ kind: 'clarify', question: 'Which photo?', options: ['Left', 'Right'],
      optionImages: ['false_requester@c.us_A', 'false_requester@c.us_B'] }])).toMatchObject({ kind: 'tool_response_dispatched' });
    expect(f.promptChoice.mock.calls[0]![0]).toMatchObject({ options: [{ id: 'option:1', label: 'Left' }, { id: 'option:2', label: 'Right' }],
      nativeSpec: { kind: 'carousel', cards: [
        { imageId: 'false_requester@c.us_A', description: 'Left', optionIds: ['option:1'] },
        { imageId: 'false_requester@c.us_B', description: 'Right', optionIds: ['option:2'] }
      ] } });
  });

  it('offers a private question’s likely answers as a choice, and a tapped one continues the task as its label', async () => {
    const f = fixture('requester@c.us');
    expect(await f.run([{ kind: 'clarify', question: 'Which crag?', options: ['Sintra', 'Cascais'] }]))
      .toMatchObject({ kind: 'tool_response_dispatched', text: '' });
    const task = (await f.store.list())[0]!;
    expect(f.promptChoice.mock.calls[0]![0]).toMatchObject({ purpose: ASSISTANT_TASK_INPUT_PURPOSE, subjectId: task.id,
      question: 'Which crag?', options: [{ id: 'option:1', label: 'Sintra' }, { id: 'option:2', label: 'Cascais' }],
      freeTextOption: { id: 'answer' }, recipientWids: ['requester@c.us'], eligibleVoterIdentityIds: ['requester'] });
    expect(f.promptChoice.mock.calls[0]![0]).not.toHaveProperty('commandConversationId');
    expect((await f.store.get(task.id))!.status).toBe('awaiting_input');

    const tapped = { ...lock('prompt-1', task.id, 'Cascais'), selectedOptions: [{ id: 'option:2', label: 'Cascais', number: 2 }] } as FlowPromptLock;
    expect(await acceptPrivateTaskAnswer(f.engine as never, tapped)).toBe(true);
    expect(taskContinuation((await f.store.get(task.id))!).userInputs?.at(-1)).toEqual({ messageId: 'assistant-input:prompt-1', text: 'Cascais' });
  });

  it('asks an open private question as text, as before', async () => {
    const f = fixture('requester@c.us');
    expect(await f.run([{ kind: 'clarify', question: 'What should the poll ask?' }]))
      .toMatchObject({ kind: 'clarify', text: 'What should the poll ask?' });
    expect(f.promptChoice).not.toHaveBeenCalled();
  });
});
