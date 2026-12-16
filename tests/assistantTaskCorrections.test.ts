import { describe, expect, it, vi } from 'vitest';
import { MemoryWorkflowRunStore } from '../src/platform/workflows/memoryStore';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { StaticAssistantToolRegistry, type AssistantToolContext } from '../src/platform/nlAssistant/tools';
import type { AssistantModelTurn } from '../src/platform/nlAssistant/assistant';
import type { AssistantModel } from '../src/platform/nlAssistant/model';
import type { AssistantContext } from '../src/platform/nlAssistant/context';
import {
  privateFollowUpTask, registerAssistantTaskApproval, runConfirmedAssistant, taskContinuation
} from '../.cache/official-plugin-tests/legacy-assistant/taskWorkflow';
import { scheduleAssistantPreparationProgress } from '../.cache/official-plugin-tests/legacy-assistant/commands';
import { testMessageActor } from './identityAddressTestDouble';
import type { WorkflowNode, WorkflowPrincipal } from '../src/platform/workflows/contracts';
import type { FlowPromptLock } from '../src/adminBot/flows/flowEngine';

const call = (name: string, input: unknown, id = name): AssistantModelTurn => ({ kind: 'tool_calls', calls: [{ id, name, input }] });
const pollAction = (groupWid: string, question = 'Como se vai chamar o meu gato?') => ({
  actionId: 'official.poll-assistant.create', version: 1, input: { groupWid, definition: { question } }
});
const proposal = (groupWid: string, question?: string) => ({
  summary: 'Criar a sondagem.', steps: [{ id: 'poll', tool: 'assistant.actions.execute', input: pollAction(groupWid, question), inputs: [] }]
});
const groups = [
  { groupId: 'g-parent', groupWid: 'parent@g.us', displayName: 'Topo & Maré' },
  { groupId: 'g-event', groupWid: 'event@g.us', displayName: "Bloco em 'Setor dos que secam rápido'" },
  { groupId: 'g-main', groupWid: 'main@g.us', displayName: 'Topo & Maré - Principal' }
];

function privateFixture() {
  const store = new MemoryWorkflowRunStore();
  const promptChoice = vi.fn(async (_input: Record<string, unknown>) => ({ flowPromptId: 'approval', messageIds: ['approval-message'] }));
  const prepare = vi.fn(async (_principal: WorkflowPrincipal, node: WorkflowNode) => ({
    input: node.input, guard: { digest: 'ok' }, effects: [], summary: 'Criar votação', proposalText: '*Pergunta*\nComo se vai chamar o meu gato?'
  }));
  const describe = vi.fn(async (principal: WorkflowPrincipal) => ({ groupWid: principal.groupWid }));
  const list = vi.fn(async () => [{ actionId: 'official.poll-assistant.create', version: 1, pluginId: 'official.poll-assistant',
    inputSchema: { type: 'object' } }]);
  const handlers = new Map<string, (lock: FlowPromptLock, transport: unknown) => Promise<boolean>>();
  const engine = {
    workflowRuns: store, workflowRuntimeBindingId: 'runtime', promptChoice,
    workflowActions: { list, describe, prepare, execute: vi.fn(), inspect: vi.fn() },
    assistantTargetGroups: vi.fn(async () => groups),
    enqueueWorkflowRun: vi.fn(async () => undefined),
    acknowledgePromptLock: vi.fn(async () => true),
    cancelPromptBySubject: vi.fn(async () => undefined),
    sendWorkflowNotice: vi.fn(async (transport: { sendText: (chatId: string, text: string, options: unknown) => Promise<unknown> }, chatId: string, text: string, idempotencyKey: string) => {
      await transport.sendText(chatId, text, { idempotencyKey });
    }),
    registerWorkflowRunHandler: vi.fn(),
    registerPromptHandler: vi.fn((purpose: string, handler: (lock: FlowPromptLock, transport: unknown) => Promise<boolean>) => {
      handlers.set(purpose, handler);
    }),
    withAssistantWorkflow: async (_owner: unknown, execute: () => Promise<unknown>) => execute(),
    inspectAssistantWorkflow: vi.fn(async () => ({ inputs: [], sessions: [], pendingHandlers: 0 }))
  };
  const context = {
    assistantConfig: parseAssistantConfig({ enabled: true }),
    actor: testMessageActor('requester@c.us', undefined, { identityId: 'requester' }),
    scopeId: 'scope', groupId: 'g-parent', groupWid: 'parent@g.us', plane: 'managed_group', invocation: 'direct',
    chatSurface: 'private', threadRole: 'new',
    message: { id: 'request', chatId: 'requester@lid', timestamp: new Date(),
      body: "faz uma sondagem no grupo 'Topo & Maré - Principal' para o nome do meu gato" },
    context: { caller: { permission: { allowed: true } } }, flowEngine: engine
  } as unknown as AssistantToolContext;
  const registry = new StaticAssistantToolRegistry([]);
  const decide = vi.fn<AssistantModel['decide']>(async () => ({ kind: 'final', text: 'ok' }) as AssistantModelTurn);
  const run = (turns: AssistantModelTurn[], options: { workerPass?: boolean } = {}) => {
    decide.mockImplementation(async () => turns.shift() ?? { kind: 'final', text: 'ok' });
    return runConfirmedAssistant({
      question: context.message.body, context: context.context, config: context.assistantConfig,
      toolContext: context, registry, tools: [], model: { decide }, executeTool: vi.fn(), executeApproved: vi.fn(),
      ...(options.workerPass ? { workerPass: true } : {})
    });
  };
  return { store, engine, context, run, decide, prepare, describe, promptChoice, handlers };
}

describe('assistant task corrections and private targets', () => {
  it('acts in the group named from a private chat and shows that group in the proposal', async () => {
    const f = privateFixture();
    const result = await f.run([call('assistant.task.propose', proposal('main@g.us'))]);
    expect(result.kind).toBe('pending_approval');
    // Discovery facts arrive with the first turn instead of costing extra turns.
    const firstContext = f.decide.mock.calls[0]![0].context as AssistantContext;
    expect(firstContext.targetGroups).toEqual(groups.map((group) => ({ name: group.displayName, groupWid: group.groupWid })));
    expect(firstContext.workflowActions).toEqual([expect.objectContaining({ actionId: 'official.poll-assistant.create', version: 1 })]);
    expect(f.prepare).toHaveBeenCalledWith(expect.objectContaining({ groupWid: 'main@g.us', groupId: 'g-main' }), expect.anything());
    const prompt = f.promptChoice.mock.calls[0]![0] as { question: string; freeTextOption: { id: string; suppressLockNotice?: true };
      options: Array<{ id: string; replyAliases?: string[] }> };
    expect(prompt.question.startsWith('*Group*: Topo & Maré - Principal\n\n*Pergunta*')).toBe(true);
    const digest = (await f.store.list())[0]!.state.proposalDigest!;
    expect(prompt.freeTextOption).toEqual({ id: `revise:${digest}`, label: 'Correct the proposal', suppressLockNotice: true });
    expect(prompt.options[0]).toMatchObject({ id: `confirm:${digest}`, replyAliases: expect.arrayContaining(['yes', 'ok']) });
    expect(prompt.options[1]).toMatchObject({ id: `cancel:${digest}`, replyAliases: expect.arrayContaining(['no', 'cancel']) });
  });

  it('refuses a group the requester did not get from this private chat', async () => {
    const f = privateFixture();
    await f.run([call('assistant.actions.describe', pollAction('elsewhere@g.us')), { kind: 'clarify', question: 'Qual grupo?' }]);
    const history = taskContinuation((await f.store.list())[0]!).history;
    expect(history[0]!.results[0]).toMatchObject({ status: 'error', content: { error: expect.stringContaining('context.targetGroups') } });
    expect(f.describe).not.toHaveBeenCalled();
    await f.run([call('assistant.actions.describe', pollAction('main@g.us')), { kind: 'clarify', question: 'Qual grupo?' }]);
    expect(f.describe).toHaveBeenCalledWith(expect.objectContaining({ groupWid: 'main@g.us' }), 'official.poll-assistant.create', 1, expect.anything());
  });

  it('turns a typed reply to the proposal into a correction and plans again with it', async () => {
    const f = privateFixture();
    registerAssistantTaskApproval(f.engine as never, vi.fn(), { revisionNotice: async () => 'Entendido, vou atualizar a proposta.' });
    await f.run([call('assistant.task.propose', proposal('main@g.us'))]);
    const proposed = (await f.store.list())[0]!;
    const handler = f.handlers.get('official.nl-assistant.task.confirm.v1')!;
    const transport = { sendText: vi.fn(async () => ({ messageId: 'notice' })) };
    const correction = "a pergunta deve ser 'Como se vai chamar o gato do Bruno?'";
    await expect(handler({ flowPromptId: 'approval', purpose: 'official.nl-assistant.task.confirm.v1', subjectType: 'AssistantTask',
      subjectId: proposed.id, voterIdentityId: 'requester', voterWid: 'requester@c.us', selectionRule: 'SINGLE',
      selectedOptions: [{ id: `revise:${proposed.state.proposalDigest}`, label: correction, number: 0, isFreeText: true }] }, transport)).resolves.toBe(true);
    const revised = (await f.store.get(proposed.id))!;
    expect(revised.status).toBe('preparing');
    expect(revised.state.proposalDigest).toBeUndefined();
    expect(revised.leaseToken).toBeUndefined();
    expect(taskContinuation(revised).userInputs).toEqual([{ messageId: 'prompt:approval', text: correction }]);
    expect(f.engine.acknowledgePromptLock).toHaveBeenCalledWith('approval');
    expect(f.engine.enqueueWorkflowRun).toHaveBeenCalledWith(proposed.id, 0);
    expect(transport.sendText).toHaveBeenCalledWith('requester@lid', 'Entendido, vou atualizar a proposta.', expect.anything());
    // The worker plans again with the correction appended to the original request.
    await runConfirmedAssistant({ question: revised.state.request, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: new StaticAssistantToolRegistry([]), tools: [], run: revised, workerPass: true,
      model: { decide: f.decide.mockImplementationOnce(async () => call('assistant.task.propose', proposal('main@g.us', 'Como se vai chamar o gato do Bruno?'))) },
      executeTool: vi.fn(), executeApproved: vi.fn() });
    expect(f.decide.mock.lastCall![0].question).toContain(correction);
    const reproposed = (await f.store.get(proposed.id))!;
    expect(reproposed.status).toBe('awaiting_approval');
    expect(reproposed.state.proposalDigest).not.toBe(proposed.state.proposalDigest);
  });

  it('closes a stale correction lock without touching a newer proposal', async () => {
    const f = privateFixture();
    registerAssistantTaskApproval(f.engine as never, vi.fn());
    await f.run([call('assistant.task.propose', proposal('main@g.us'))]);
    const proposed = (await f.store.list())[0]!;
    await expect(f.handlers.get('official.nl-assistant.task.confirm.v1')!({ flowPromptId: 'old', purpose: 'official.nl-assistant.task.confirm.v1',
      subjectId: proposed.id, voterIdentityId: 'requester', voterWid: 'requester@c.us', selectionRule: 'SINGLE',
      selectedOptions: [{ id: 'revise:superseded', label: 'muda', number: 0, isFreeText: true }] }, undefined)).resolves.toBe(true);
    expect((await f.store.get(proposed.id))!.status).toBe('awaiting_approval');
    expect(f.engine.acknowledgePromptLock).toHaveBeenCalledWith('old');
    expect(f.engine.enqueueWorkflowRun).not.toHaveBeenCalled();
  });

  it('keeps the task open when the model answers a correction without proposing again', async () => {
    const f = privateFixture();
    await f.run([call('assistant.task.propose', proposal('main@g.us'))]);
    const proposed = (await f.store.list())[0]!;
    f.context.message = { ...f.context.message, id: 'question', body: 'o que é votação por aprovação?' };
    const answer = await runConfirmedAssistant({ question: f.context.message.body, context: f.context.context, config: f.context.assistantConfig,
      toolContext: f.context, registry: new StaticAssistantToolRegistry([]), tools: [], run: proposed,
      model: { decide: vi.fn(async () => ({ kind: 'final', text: 'Cada pessoa pode aprovar vários nomes.' }) as AssistantModelTurn) },
      executeTool: vi.fn(), executeApproved: vi.fn() });
    expect(answer).toMatchObject({ kind: 'final', text: 'Cada pessoa pode aprovar vários nomes.' });
    expect((await f.store.get(proposed.id))!.status).toBe('awaiting_input');
  });

  it('continues the latest private clarification for an unquoted answer', async () => {
    const f = privateFixture();
    await f.run([{ kind: 'clarify', question: 'Em que grupo?' }]);
    const asked = (await f.store.list())[0]!;
    expect(asked.status).toBe('awaiting_input');
    expect(privateFollowUpTask([asked])?.id).toBe(asked.id);
    expect(privateFollowUpTask([asked], Date.now() + 31 * 60_000)).toBeUndefined();
    const answered = { ...asked, status: 'completed' as const };
    expect(privateFollowUpTask([answered])).toBeUndefined();
  });

  it('announces task preparation early once the model starts working on a task', async () => {
    vi.useFakeTimers();
    try {
      const f = privateFixture();
      await f.run([call('assistant.actions.describe', pollAction('main@g.us')), { kind: 'clarify', question: '?' }]);
      const preparing = { ...(await f.store.list())[0]!, status: 'preparing' as const };
      preparing.state.continuation = { ...taskContinuation(preparing), preparationStartedAt: new Date().toISOString() } as never;
      const sender = { sendText: vi.fn(async () => ({ messageId: 'progress' })) };
      const engine = { workflowRuns: { get: async () => preparing } };
      const stop = scheduleAssistantPreparationProgress(engine as never, preparing, sender as never, 'A preparar…', 90);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(sender.sendText).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sender.sendText).toHaveBeenCalledOnce();
      await stop();
      // A plain question without task tools keeps the configured delay.
      const chat = { ...preparing, state: { ...preparing.state, continuation: { ...taskContinuation(preparing), history: [] } } };
      const quiet = { sendText: vi.fn(async () => ({ messageId: 'progress' })) };
      const stopQuiet = scheduleAssistantPreparationProgress({ workflowRuns: { get: async () => chat } } as never, chat as never, quiet as never, 'A preparar…', 90);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(quiet.sendText).not.toHaveBeenCalled();
      await stopQuiet();
    } finally { vi.useRealTimers(); }
  });
});
