import { z } from 'zod';
import type { AssistantTargetGroup, FlowEngine, FlowPromptLock, FlowPromptLockHandler } from '../../../adminBot/flows/flowEngine';
import type { AssistantFlowInput, AssistantFlowOwner } from '../../../adminBot/flows/assistantFlow';
import { requireStableIdentityAddress } from '../../../platform/identity/messageActor';
import { runAssistant, type AssistantRunInput, type AssistantRunResult, type AssistantTurnHistoryEntry } from '../../../platform/nlAssistant/assistant';
import type { AssistantToolCall, AssistantToolContext, AssistantToolDescriptor, AssistantToolRegistry, AssistantToolResult } from '../../../platform/nlAssistant/tools';
import { workflowDigest, type WorkflowNode, type WorkflowActionResult, type WorkflowPrincipal } from '../../../platform/workflows/contracts';
import { assistantActionDescriptors, assistantActionInputSchema, assistantActionNode } from './actionTools';
import type { WorkflowRunRecord } from '../../../platform/workflows/store';
import type { PendingAssistantToolExecution } from './execution';
import { assistantMessages } from './messages';
import { commandExecutionRejection, commandExecuteInputSchema, commandInputForAssistant } from '../../../platform/nlAssistant/coreTools';
import { parseCommand } from '../../../adminBot/router/commandParser';
import { resolveCommandRoute } from '../../../adminBot/router/commandRoute';
import type { NormalizedMessage } from '../../../platform/transport/transportTypes';
import { commandConversationExecution, commandConversationId } from '../../../adminBot/router/commandConversation';
import { effectiveInteractionPolicy } from '../../../adminBot/router/commandMetadata';
import type { CommandConversationContext, CommandInteractionPolicy } from '../../../../packages/plugin-sdk/src/command-interaction';
import {
  assistantClarifyFormAnswerText, assistantClarifyFormFields, assistantClarifyQuestionsFitForm, assistantClarifyQuestionsText,
  type AssistantClarifyAsk, type AssistantClarifyFormField
} from '../../../platform/nlAssistant/clarifyOptions';

export const ASSISTANT_TASK_APPROVAL_PURPOSE = 'official.nl-assistant.task.confirm.v1';
/** A group task's question that moved to the requester's private chat. */
export const ASSISTANT_TASK_INPUT_PURPOSE = 'official.nl-assistant.task.input.v1';
const fieldSchema = z.object({
  field: z.string().min(1).max(300), sourceField: z.string().min(1).max(300).optional(),
  label: z.string().min(1).max(300), values: z.array(z.string().max(12000)).min(1).max(100),
  choice: z.object({ promptId: z.string(), revision: z.string(), optionIds: z.array(z.string()) }).strict().optional()
}).strict();
export const assistantTaskSpecificationSchema = z.object({
  summary: z.string().min(1).max(12000),
  steps: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    tool: z.string().min(1).max(160), input: z.record(z.unknown()),
    inputs: z.array(fieldSchema).max(100)
  }).strict()).min(1).max(64)
}).strict().superRefine((specification, context) => {
  if (new Set(specification.steps.map((step) => step.id)).size !== specification.steps.length) {
    context.addIssue({ code: 'custom', message: 'Step IDs must be unique' });
  }
  for (const step of specification.steps) if (new Set(step.inputs.map((field) => field.field)).size !== step.inputs.length) {
    context.addIssue({ code: 'custom', message: `Duplicate fields in ${step.id}` });
  }
});
type Specification = z.infer<typeof assistantTaskSpecificationSchema>;
interface TaskReceipt {
  status: 'running' | 'pending' | 'completed' | 'uncertain';
  result?: AssistantToolResult | undefined;
  requesterHandoff?: true | undefined;
  /** Provider executions started for this step. Receipts saved before this field count as one. */
  attempts?: number | undefined;
}
interface Continuation {
  pending: PendingAssistantToolExecution;
  /** A group task's conversation with its requester: where its questions and approvals go. */
  conversation?: CommandConversationContext | undefined;
  userInputs?: Array<{ messageId: string; text: string }> | undefined;
  specification?: Specification | undefined;
  history: AssistantTurnHistoryEntry[];
  receipts: Record<string, TaskReceipt>;
  /** Consecutive checks of a pending operation, for backing off the wait. */
  pendingChecks?: number | undefined;
  /** A pending task is not inspected again before this time. */
  nextCheckAt?: string | undefined;
  preparedActions?: Record<string, WorkflowNode> | undefined;
  preparedCommands?: Record<string, string> | undefined;
  replyMessageIds?: string[] | undefined;
  quotaReserved: boolean;
  failureCount?: number | undefined;
  answeredFields?: Record<string, string[]> | undefined;
  preparationStartedAt?: string | undefined;
  clarificationAskedAt?: string | undefined;
  /** The form a question was sent as, so its submitted answers read as the questions they answer. */
  questionForm?: { flowPromptId: string; fields: AssistantClarifyFormField[] } | undefined;
  menuReplyMessageId?: string | undefined;
  /** Display name of the group a step acts in when the task was requested privately. */
  stepGroups?: Record<string, string> | undefined;
  diagnostics?: {
    sourceMessageId: string; workflowId: string; modelTurns: number;
    validationErrors: Array<{ turn: number; tool: string; error: string }>;
    lastStage: string; promptDeliveredAt?: string | undefined; promptMessageIds?: string[] | undefined;
  } | undefined;
}

const answerSchema = z.object({
  step: z.string(), id: z.string(), type: z.enum(['prompt', 'session']), revision: z.string(),
  approvedField: z.string(), optionIds: z.array(z.string()).optional(), text: z.string().max(12000).optional()
}).strict();
const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const stringSchema = { type: 'string' };
export const assistantTaskDescriptors: AssistantToolDescriptor[] = [
  ...assistantActionDescriptors,
  {
    name: 'assistant.task.propose', description: 'Prepare a complete task for the original requester to confirm. Write the summary to the requester in plain language, describing what will happen, the target, and the consequential values. Keep command syntax in the step input. Include exact tools and any menu values the requester already supplied. For a choice in an open menu, use the option IDs from inspection.',
    inputSchema: objectSchema({ summary: stringSchema, steps: { type: 'array', items: objectSchema({
      id: stringSchema, tool: stringSchema, input: { type: 'object', additionalProperties: true },
      inputs: { type: 'array', items: objectSchema({ field: stringSchema, label: stringSchema, values: { type: 'array', items: stringSchema } }, ['field', 'label', 'values']) }
    }, ['id', 'tool', 'input', 'inputs']) } }, ['summary', 'steps']),
    outputSchema: { type: 'object' }, mutation: 'none', dangerous: false, approval: 'never'
  },
  {
    name: 'assistant.flow.inspect', description: 'Inspect this confirmed task: exact current menu fields and stable option IDs, completed commands and pending handlers. Never inspect another task or a human-owned flow.',
    inputSchema: objectSchema({}), outputSchema: { type: 'object' }, mutation: 'none', dangerous: false, approval: 'never'
  },
  {
    name: 'assistant.flow.answer', description: 'Advance a specific task menu using its exact revision and approved field values. Supply stable option IDs or text. Any new value requires a new proposal. Media requires the requester to provide it.',
    inputSchema: objectSchema({ step: stringSchema, id: stringSchema, type: { type: 'string', enum: ['prompt', 'session'] }, revision: stringSchema,
      approvedField: stringSchema, optionIds: { type: 'array', items: stringSchema }, text: stringSchema }, ['step', 'id', 'type', 'revision', 'approvedField']),
    outputSchema: { type: 'object' }, mutation: 'durable', dangerous: false, approval: 'never'
  },
  {
    name: 'assistant.commands.prepare', description: 'Check the exact command and target as this requester, and read any registered preview, without running a command or starting a flow.',
    inputSchema: objectSchema({ body: stringSchema, targetId: stringSchema, answers: { type: 'object', additionalProperties: { type: 'string' } } }, ['body']), outputSchema: { type: 'object' }, mutation: 'none', dangerous: false, approval: 'never'
  }
];

/** Repair only identifier collisions; validation of tools, values and actions stays strict. */
export function normalizeAssistantProposalIds(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const proposal = input as Record<string, unknown>;
  if (!Array.isArray(proposal.steps)) return input;
  const usedSteps = new Set<string>();
  return { ...proposal, steps: proposal.steps.map((rawStep: unknown) => {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return rawStep;
    const step = rawStep as Record<string, unknown>;
    const id = typeof step.id === 'string' ? distinctId(step.id, usedSteps, 80) : step.id;
    if (!Array.isArray(step.inputs)) return { ...step, id };
    const usedFields = new Set<string>();
    return { ...step, id, inputs: step.inputs.map((rawField: unknown) => {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) return rawField;
      const field = rawField as Record<string, unknown>;
      // Only the workflow can bind a proposed field to a menu.
      const { sourceField: _sourceField, choice: _choice, ...untrustedField } = field;
      if (typeof field.field !== 'string') return untrustedField;
      const original = field.field;
      const distinct = distinctId(original, usedFields, 300);
      return { ...untrustedField, field: distinct, ...(distinct !== original ? { sourceField: original } : {}) };
    }) };
  }) };
}

function resolveMenuChoices(prompt: AssistantFlowInput, values: string[]): AssistantFlowInput['options'] | undefined {
  const selected: AssistantFlowInput['options'] = [];
  for (const value of values) {
    const matches = prompt.options.filter((option) => !option.freeText && (option.id === value || option.label === value));
    if (matches.length !== 1 || selected.some((option) => option.id === matches[0]!.id)) return undefined;
    selected.push(matches[0]!);
  }
  return selected;
}

function sameMenuValues(left: string[], right: string[]): boolean {
  return workflowDigest([...left].sort()) === workflowDigest([...right].sort());
}

function distinctId(value: string, used: Set<string>, limit: number): string {
  let candidate = value;
  for (let number = 2; used.has(candidate); number += 1) {
    const suffix = `_${number}`;
    candidate = value.slice(0, limit - suffix.length) + suffix;
  }
  used.add(candidate);
  return candidate;
}

function updateTaskDiagnostics(run: WorkflowRunRecord, continuation: Continuation, stage: string): void {
  const validationErrors = continuation.history.flatMap((entry, index) => entry.results.flatMap((item) => {
    if (item.status !== 'error' && item.status !== 'denied') return [];
    const content = item.content;
    const error = content && typeof content === 'object' && 'error' in content ? String(content.error) : String(content);
    return [{ turn: index + 1, tool: item.name, error: error.slice(0, 1000) }];
  })).slice(-30);
  continuation.diagnostics = {
    ...continuation.diagnostics,
    sourceMessageId: run.state.sourceKey,
    workflowId: run.id,
    modelTurns: continuation.history.length,
    validationErrors,
    lastStage: stage === 'awaiting_approval' && continuation.diagnostics?.promptDeliveredAt ? 'prompt_delivered' : stage
  };
}

/**
 * The interaction a group task has with its requester. A task about a command takes that
 * command's policy, declared or implied by its interaction profile. A personal guided
 * workflow keeps the whole exchange private, and any other task is brief: two questions
 * in the group, then private.
 */
export function assistantInteractionPolicy(prior?: CommandInteractionPolicy, command?: CommandInteractionPolicy): CommandInteractionPolicy {
  const selected = command ?? prior ?? { kind: 'brief', conversationAudience: 'requester', resultAudience: 'invoking_chat' };
  const guided = [prior, command].find((policy) => policy?.kind === 'guided' && policy.conversationAudience === 'requester')
    ?? [prior, command].find((policy) => policy?.kind === 'guided');
  return { kind: guided ? 'guided' : 'brief',
    conversationAudience: guided?.conversationAudience ?? 'requester',
    resultAudience: guided?.conversationAudience === 'requester' ? 'requester' : selected.resultAudience };
}

function samePolicy(left: CommandInteractionPolicy, right: CommandInteractionPolicy): boolean {
  return left.kind === right.kind && left.conversationAudience === right.conversationAudience && left.resultAudience === right.resultAudience;
}

function declaredCommandPolicy(context: AssistantToolContext, body: string): CommandInteractionPolicy | undefined {
  const parsed = parseCommand(body);
  return parsed ? resolveCommandRoute(context.commandInventory?.() ?? [], parsed)?.metadata.interactionPolicy : undefined;
}

function commandPolicyFor(context: AssistantToolContext, body: string): CommandInteractionPolicy | undefined {
  const parsed = parseCommand(body);
  const route = parsed ? resolveCommandRoute(context.commandInventory?.() ?? [], parsed) : undefined;
  return route ? effectiveInteractionPolicy(route.metadata) : undefined;
}

/** Creates or reclassifies a group task's conversation; the caller saves the continuation. */
async function groupTaskConversation(engine: FlowEngine, context: AssistantToolContext, run: WorkflowRunRecord,
  continuation: Continuation, commandPolicy?: CommandInteractionPolicy): Promise<CommandConversationContext | undefined> {
  const principal = run.state.principal;
  // Without conversation support (an engine that predates it) the task keeps its chat.
  const conversations = (engine as Partial<Pick<FlowEngine, 'commandConversations'>>).commandConversations;
  if (!principal.chatId.endsWith('@g.us') || !conversations) return undefined;
  const prior = continuation.conversation;
  const policy = assistantInteractionPolicy(prior?.policy, commandPolicy);
  if (prior && samePolicy(prior.policy, policy)) return prior;
  const address = requireStableIdentityAddress(context.actor);
  const conversation: CommandConversationContext = { ...(prior ?? {
    id: commandConversationId(engine.workflowRuntimeBindingId, `assistant:${run.id}`),
    runtimeBindingId: engine.workflowRuntimeBindingId, actorIdentityId: principal.actorIdentityId,
    originChatId: principal.chatId, originContext: 'group' as const, originMessageId: run.state.sourceKey,
    ...(principal.groupWid ? { targetGroupWid: principal.groupWid } : {}),
    requesterChatId: address.deliveryChatId, requesterMentionWid: address.mentionWid
  }), policy };
  await conversations.classify(conversation);
  continuation.conversation = conversation;
  return conversation;
}

/**
 * Sends a group task's question privately when its conversation has moved there: after the
 * group notice, as a free-text prompt whose answer resumes the task. Returns false when the
 * question stays in the group, where the caller replies as before.
 */
async function deliverPrivateTaskQuestion(engine: FlowEngine, context: AssistantToolContext, run: WorkflowRunRecord,
  continuation: Continuation, conversation: CommandConversationContext | undefined, text: string, persist: () => Promise<void>,
  ask: AssistantClarifyAsk = {}): Promise<boolean> {
  const deliveryKey = `${run.id}:question:${continuation.history.length}`;
  // A group task asks in the requester's private conversation; a private task asks in its own chat.
  const chatId = conversation ? await engine.commandConversations.question(conversation, deliveryKey) : run.state.principal.chatId;
  if (chatId.endsWith('@g.us')) return false;
  delete continuation.questionForm;
  // Saved first, so an answer arriving at once finds the task waiting for it.
  await persist();
  const common = {
    ...(conversation ? { commandConversationId: conversation.id } : {}), purpose: ASSISTANT_TASK_INPUT_PURPOSE,
    subjectType: 'AssistantTask', subjectId: run.id,
    // Anything typed is still an answer.
    freeTextOption: { id: 'answer' },
    recipientWids: [conversation?.requesterChatId ?? chatId],
    eligibleVoterIdentityIds: [conversation?.actorIdentityId ?? run.state.principal.actorIdentityId],
    announceLock: false, expirationNoticeText: false as const, expiresAt: new Date(Date.now() + PRIVATE_FOLLOW_UP_MS),
    ...(context.translate ? { t: context.translate } : {})
  };
  const questions = ask.questions ?? [];
  let prompt: Awaited<ReturnType<FlowEngine['promptChoice']>> | undefined;
  // Several questions with likely answers go as one form where the account allows forms; its answers come back together.
  const fields = questions.length && assistantClarifyQuestionsFitForm(questions)
    && (await engine.readNativeControlPolicy?.().catch(() => undefined))?.form !== false ? assistantClarifyFormFields(questions) : undefined;
  if (fields) {
    try {
      prompt = await engine.promptChoice({
        ...common, question: text, nativeSpec: { kind: 'form', fields },
        options: [{ id: 'submit', label: context.translate?.('core.flow.native.submit') ?? 'Submit' }],
        questionSendOptions: { idempotencyKey: `${deliveryKey}:form` }
      });
      continuation.questionForm = { flowPromptId: prompt.flowPromptId, fields };
    } catch {
      // The form cannot be shown here or WhatsApp refused it: the questions go as text, answered in one reply.
      await engine.cancelPromptBySubject({ purpose: ASSISTANT_TASK_INPUT_PURPOSE, subjectId: run.id });
    }
  }
  if (!prompt) {
    const options = questions.length ? [] : ask.options ?? [];
    const images = ask.optionImages?.length === options.length ? ask.optionImages : undefined;
    prompt = await engine.promptChoice({
      ...common,
      question: questions.length ? `${text}\n\n${assistantClarifyQuestionsText(questions)}` : text,
      // The model's likely answers. waap picks buttons, a list or numbered text, or a carousel when each has an image
      // it can show in this chat.
      options: options.map((label, index) => ({ id: `option:${index + 1}`, label })),
      ...(images && options.length ? { nativeSpec: { kind: 'carousel' as const, cards: options.map((label, index) => ({
        imageId: images[index]!, description: label, optionIds: [`option:${index + 1}`]
      })) } } : {}),
      questionSendOptions: { idempotencyKey: deliveryKey }
    });
  }
  continuation.replyMessageIds = [...new Set([...(continuation.replyMessageIds ?? []), ...(prompt.messageIds ?? [])])].slice(-100);
  continuation.clarificationAskedAt = new Date().toISOString();
  await persist();
  return true;
}

function clarifyAsk(response: AssistantRunResult): AssistantClarifyAsk {
  return {
    ...(response.options ? { options: response.options } : {}),
    ...(response.optionImages ? { optionImages: response.optionImages } : {}),
    ...(response.questions ? { questions: response.questions } : {})
  };
}

export function taskContinuation(run: WorkflowRunRecord): Continuation {
  return run.state.continuation as unknown as Continuation;
}

/** A failed or blocked task is finished: a later message starts a new request instead of reopening it. */
export function isOpenAssistantTask(run: WorkflowRunRecord): boolean {
  return run.state.kind === 'assistant' && run.status !== 'failed' && run.status !== 'blocked';
}

/** Provider executions a step may start when the provider reports that the operation never took effect. */
const MAX_ACTION_ATTEMPTS = 3;
const PENDING_CHECK_FIRST_MS = 30_000;
const PENDING_CHECK_MAX_MS = 10 * 60_000;

/** Waits between checks of a pending operation: 30 s, doubling to 10 min. */
export function pendingCheckDelayMs(checks: number): number {
  return Math.min(PENDING_CHECK_MAX_MS, PENDING_CHECK_FIRST_MS * 2 ** Math.max(0, Math.min(checks - 1, 10)));
}

/** Milliseconds until a waiting task is due for its next check; 0 when it is due now. */
export function assistantTaskCheckDelayMs(run: WorkflowRunRecord, now = Date.now()): number {
  if (run.status !== 'pending') return 0;
  const at = Date.parse(taskContinuation(run).nextCheckAt ?? '');
  return Number.isFinite(at) && at > now ? at - now : 0;
}

function receiptAction(receipt: TaskReceipt | undefined): WorkflowActionResult | undefined {
  const content = receipt?.result?.content;
  return content && typeof content === 'object' && 'status' in content ? content as WorkflowActionResult : undefined;
}

function completedTaskReceipt(receipt: TaskReceipt | null | undefined): boolean {
  if (receipt?.status !== 'completed') return false;
  if (receipt.result?.name !== 'command.execute') return true;
  const outcome = (receipt.result.content as { outcome?: unknown } | undefined)?.outcome;
  return outcome === 'executed' || outcome === 'needs_input';
}

/**
 * The provider reported that the operation did not take effect and may run
 * again (for example a crash before it recorded anything). Execution is
 * idempotent per operation ID, so another attempt cannot duplicate it.
 */
function mayExecuteAgain(receipt: TaskReceipt | undefined): boolean {
  const action = receiptAction(receipt);
  return Boolean(receipt && receipt.status === 'uncertain' && action?.status === 'failed' && action.retryable
    && (receipt.attempts ?? 1) < MAX_ACTION_ATTEMPTS);
}

export async function findAssistantTask(context: AssistantToolContext): Promise<WorkflowRunRecord | undefined> {
  if (!context.flowEngine?.workflowRuns) return undefined;
  const runs = await context.flowEngine.workflowRuns.list({ actorIdentityId: requireStableIdentityAddress(context.actor).identityId, chatId: context.message.chatId });
  const matching = runs.filter((run) => isOpenAssistantTask(run) && run.state.principal.scopeId === context.scopeId);
  // An unrelated new request must not accidentally continue a task in another reply branch.
  return matchAssistantTask(matching, context.message, context.context.conversation?.messages.map((message) => message.waMsgId));
}

export function matchAssistantTask(runs: WorkflowRunRecord[], message: Pick<NormalizedMessage, 'id' | 'replyTo'>, threadIds: string[] = []): WorkflowRunRecord | undefined {
  return runs.find((run) => run.state.sourceKey === message.id || taskContinuation(run).userInputs?.some((input) => input.messageId === message.id))
    ?? runs.find((run) => message.replyTo && (message.replyTo.messageId === run.state.sourceKey
      || taskContinuation(run).replyMessageIds?.includes(message.replyTo.messageId)))
    ?? [...runs].sort((a, b) => threadIds.indexOf(b.state.sourceKey) - threadIds.indexOf(a.state.sourceKey)).find((run) => threadIds.includes(run.state.sourceKey));
}

/** How long a private clarification question waits for an unquoted answer. */
const PRIVATE_FOLLOW_UP_MS = 30 * 60_000;

/**
 * People answer in a private chat without quoting. A plain message there
 * continues the requester's latest task that is waiting on a clarification.
 */
export function privateFollowUpTask(runs: WorkflowRunRecord[], now = Date.now()): WorkflowRunRecord | undefined {
  const askedAt = (run: WorkflowRunRecord) => {
    const continuation = taskContinuation(run);
    return Date.parse(continuation.clarificationAskedAt ?? continuation.preparationStartedAt ?? '');
  };
  return runs.filter((run) => awaitingAssistantClarification(run) && now - askedAt(run) < PRIVATE_FOLLOW_UP_MS)
    .sort((left, right) => askedAt(right) - askedAt(left))[0];
}

function awaitingAssistantClarification(run: WorkflowRunRecord): boolean {
  return run.status === 'awaiting_input' && taskContinuation(run).history.at(-1)?.turn.kind === 'clarify';
}

export async function recordAssistantTaskReply(engine: FlowEngine, runId: string, messageId: string): Promise<void> {
  const run = await engine.workflowRuns.get(runId);
  if (!run || run.leaseToken || run.status === 'cancelled') return;
  const continuation = taskContinuation(run);
  continuation.replyMessageIds = [...new Set([...(continuation.replyMessageIds ?? []), messageId])].slice(-100);
  run.state.continuation = clean(continuation);
  await engine.workflowRuns.save(run);
}

async function deliverTaskProposal(engine: FlowEngine, context: AssistantToolContext, run: WorkflowRunRecord): Promise<void> {
  const continuation = taskContinuation(run);
  if (!continuation.specification || !run.state.proposalDigest || !run.state.approvalExpiresAt) throw new Error('Saved task proposal is incomplete');
  const recoveredMessageIds = await engine.recoverAssistantProposalPrompt?.(ASSISTANT_TASK_APPROVAL_PURPOSE, run.id, run.state.proposalDigest);
  // A group task's approval counts as one of its questions: it may move to the requester's private chat.
  const conversation = recoveredMessageIds ? undefined : await groupTaskConversation(engine, context, run, continuation);
  const prompt = recoveredMessageIds ? { messageIds: recoveredMessageIds } : await engine.promptChoice({
    ...(conversation ? { commandConversationId: conversation.id } : {}),
    purpose: ASSISTANT_TASK_APPROVAL_PURPOSE, subjectType: 'AssistantTask', subjectId: run.id,
    question: renderTaskProposal(context, continuation),
    options: [
      { id: `confirm:${run.state.proposalDigest}`, label: taskText(context, 'confirm'), replyAliases: taskAliases(context, 'confirmAliases') },
      { id: `cancel:${run.state.proposalDigest}`, label: taskText(context, 'cancel'), replyAliases: taskAliases(context, 'cancelAliases') }
    ],
    // Any other text from the requester corrects the proposal instead of being
    // rejected as an unknown option, in private chats and quoted group replies.
    freeTextOption: { id: `revise:${run.state.proposalDigest}`, label: taskText(context, 'revise'), suppressLockNotice: true },
    recipientWids: [run.state.principal.chatId],
    eligibleVoterIdentityIds: [run.state.principal.actorIdentityId],
    expiresAt: new Date(run.state.approvalExpiresAt),
    questionSendOptions: { idempotencyKey: `${run.id}:proposal:${run.state.proposalVersion}` },
    ...(context.translate ? { t: context.translate } : {})
  });
  continuation.replyMessageIds = [...new Set([...(continuation.replyMessageIds ?? []), ...(prompt.messageIds ?? [])])].slice(-100);
  continuation.failureCount = 0;
  updateTaskDiagnostics(run, continuation, 'prompt_delivered');
  continuation.diagnostics!.promptDeliveredAt = new Date().toISOString();
  continuation.diagnostics!.promptMessageIds = prompt.messageIds ?? [];
  run.state.continuation = clean(continuation);
  if (!await engine.workflowRuns.save(run)) throw new Error('Task changed while recording proposal delivery');
}

export async function runConfirmedAssistant(input: AssistantRunInput & {
  toolContext: AssistantToolContext; registry: AssistantToolRegistry;
  run?: WorkflowRunRecord | undefined;
  deferPreparation?: boolean | undefined;
  workerPass?: boolean | undefined;
  executeApproved(call: AssistantToolCall, context: AssistantToolContext): Promise<AssistantToolResult>;
  /**
   * Sends a task's final outcome to the requester before the task is marked
   * finished, so a crash in between repeats the send under the same key
   * instead of losing it. Returns the sent message ID. Without it the outcome
   * is returned as the result text.
   */
  deliverOutcome?: ((text: string, idempotencyKey: string) => Promise<string | undefined>) | undefined;
}): Promise<AssistantRunResult> {
  const context = input.toolContext;
  const engine = context.flowEngine;
  if (!engine?.workflowRuns) {
    return runAssistant({ ...input, executeTool: async (call) => {
      return !await taskCallNeedsApproval(context, input.registry, call) ? input.executeTool(call)
        : result(call, 'denied', { error: 'Confirmed task execution is unavailable in this runtime.' });
    } });
  }
  const store = engine.workflowRuns;
  const actorIdentityId = requireStableIdentityAddress(context.actor).identityId;
  const existingRun = input.run ?? await findAssistantTask(context);
  let run = existingRun ?? await store.create({
    kind: 'assistant', principal: { runtimeBindingId: engine.workflowRuntimeBindingId, scopeId: context.scopeId,
      actorIdentityId, chatId: context.message.chatId, source: 'assistant',
      ...(context.groupId ? { groupId: context.groupId } : {}), ...(context.groupWid ? { groupWid: context.groupWid } : {}) },
    sourceKey: context.message.id, request: input.question, summary: '', nodes: {},
    continuation: clean({ pending: pendingContext(context), history: [], receipts: {}, quotaReserved: true,
      preparationStartedAt: new Date().toISOString() })
  }, 'preparing');
  if (run.state.principal.actorIdentityId !== actorIdentityId || run.state.principal.scopeId !== context.scopeId
    || run.state.principal.chatId !== context.message.chatId) throw new Error('Task ownership mismatch');
  if (!input.workerPass && (run.status === 'awaiting_approval' || run.status === 'preparing') && run.leaseToken
    && context.message.id !== run.state.sourceKey) {
    // The proposal body can be quoted while the following choice message is
    // still being delivered under the worker lease. Wait for that delivery to
    // finish so the correction cannot race with its saved proposal state.
    const deadline = Date.now() + 45_000;
    while (run.leaseToken && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const current = await store.get(run.id);
      if (!current) throw new Error('Assistant task disappeared while receiving a correction');
      run = current;
    }
    if (run.leaseToken) return { kind: 'stopped', text: taskText(context, 'busy'), history: taskContinuation(run).history };
  }
  // A stale queue delivery must not answer its own clarification or replay a
  // request whose retry budget is exhausted. Only fresh user input resumes it.
  if (input.workerPass && run.status === 'awaiting_input') {
    return { kind: 'stopped', text: '', history: taskContinuation(run).history };
  }
  const claimed = await store.claim(run.id);
  if (!claimed) {
    if (input.workerPass) {
      await engine.enqueueWorkflowRun?.(run.id, 30000);
      return { kind: 'continuing', text: '', history: [] };
    }
    return { kind: 'stopped', text: taskText(context, 'busy'), history: [] };
  }
  run = claimed;
  let continuation = taskContinuation(run);
  // Queued only after this pass releases its lease, so the next pass can claim at once.
  let followUpDelay: number | undefined;
  const privateRun = !run.state.principal.chatId.endsWith('@g.us');
  let targetGroupList: AssistantTargetGroup[] | undefined;
  const targetGroups = async (): Promise<AssistantTargetGroup[]> => {
    targetGroupList ??= privateRun && engine.assistantTargetGroups
      ? await engine.assistantTargetGroups(run.state.principal).catch(() => []) : [];
    return targetGroupList;
  };
  /** An action runs in the group its input names, if the requester may use that group from here. */
  const principalFor = async (actionInput: unknown): Promise<WorkflowPrincipal> => {
    const principal = run.state.principal;
    const named = actionInput && typeof actionInput === 'object' && !Array.isArray(actionInput)
      ? (actionInput as Record<string, unknown>).groupWid : undefined;
    const groupWid = typeof named === 'string' ? named.trim() : undefined;
    // Without a managed-group target (platform administration) the plugin
    // checks the named group's permissions itself, as before.
    if (!groupWid || groupWid === principal.groupWid || !principal.groupWid) return principal;
    const target = privateRun ? (await targetGroups()).find((group) => group.groupWid === groupWid) : undefined;
    if (!target) {
      throw new Error(privateRun
        ? 'That group is not in context.targetGroups. Use the groupWid of a listed group, or ask the requester which group they mean.'
        : 'An action requested in a group chat runs in that group.');
    }
    return { ...principal, groupWid: target.groupWid, groupId: target.groupId };
  };
  const groupNameFor = async (actionInput: unknown): Promise<string | undefined> => {
    if (!privateRun) return undefined;
    const principal = await principalFor(actionInput);
    return (await targetGroups()).find((group) => group.groupWid === principal.groupWid)?.displayName;
  };
  /** Discovery facts every task needs, given up front instead of costing model turns. */
  const taskModelContext = async (base: AssistantRunInput['context']): Promise<AssistantRunInput['context']> => {
    if ('mode' in base) return base;
    // Discovery is a shortcut only: the tools still answer if it fails.
    const [actions, groups] = await Promise.all([
      (async () => engine.workflowActions ? engine.workflowActions.list(run.state.principal) : [])().catch(() => []),
      targetGroups()
    ]);
    // Tells the model where its words now arrive, so it does not speak as if it were still in the group.
    const conversation = continuation.conversation;
    const conversations = (engine as Partial<Pick<FlowEngine, 'commandConversations'>>).commandConversations;
    const continuesPrivately = Boolean(conversation && conversations && conversation.originContext === 'group'
      && conversation.policy.conversationAudience === 'requester' && await conversations.movedToPrivate(conversation).catch(() => false));
    return { ...base,
      ...(actions.length ? { workflowActions: actions.map((action) => ({ actionId: action.actionId, version: action.version,
        pluginId: action.pluginId, inputSchema: action.inputSchema })) } : {}),
      ...(groups.length ? { targetGroups: groups.map((group) => ({ name: group.displayName, groupWid: group.groupWid })) } : {}),
      ...(continuesPrivately ? { taskConversation: { continuesIn: 'requester_private_chat' as const } } : {}) };
  };
  const persist = async (stage: string = run.status) => {
    updateTaskDiagnostics(run, continuation, stage);
    run.state.continuation = clean(continuation);
    if (!await store.save(run)) throw new Error('Task changed or was cancelled');
  };
  const owner = (step: string): AssistantFlowOwner => ({ runId: run.id, operationId: step,
    runtimeBindingId: engine.workflowRuntimeBindingId, scopeId: context.scopeId, actorIdentityId });
  // Command approval binds the original message and quote. Menu replies add
  // information to that request without replacing the bound message.
  const commandContext = (): AssistantToolContext => {
    const message = continuation.pending.message;
    return context.message.id === message.id ? context : { ...context, message: { ...message, timestamp: new Date(message.timestamp) } };
  };
  const inspect = async () => Promise.all((continuation.specification?.steps ?? []).map(async (step) => {
    const snapshot = await engine.inspectAssistantWorkflow(owner(step.id));
    const outcome = step.tool === 'command.execute' && !snapshot.inputs.length && !snapshot.pendingHandlers
      ? await engine.verifyAssistantCommand?.(String(step.input.body), owner(step.id), snapshot.sessions) : undefined;
    return { step: step.id, receipt: continuation.receipts[step.id] ?? null, ...snapshot, ...(outcome ? { outcome } : {}) };
  }));
  const commandDispatchedOutcome = (snapshots: Awaited<ReturnType<typeof inspect>>): boolean => {
    const snapshot = snapshots.length === 1 ? snapshots[0] : undefined;
    return snapshot?.outcome?.status === 'completed' && snapshot.outcome.output.assistantResponseDispatched === true
      && completedTaskReceipt(snapshot.receipt) && !snapshot.inputs.length && !snapshot.pendingHandlers
      && snapshot.sessions.every((session) => session.status === 'COMPLETED');
  };
  const ensureApproved = () => {
    if (!run.state.approvedDigest || run.state.approvedDigest !== run.state.proposalDigest) throw new Error('Prepare a task proposal and wait for the requester to confirm it first.');
    if (!context.assistantConfig.enabled || !context.context.caller.permission.allowed || !context.assistantConfig.allowCommandExecution) throw new Error('Task permission is no longer available');
  };
  const recordActionResult = async (step: string, call: AssistantToolCall, action: WorkflowActionResult) => {
    const response = result(call, ['completed', 'pending'].includes(action.status) ? 'ok' : 'error', action);
    const attempts = continuation.receipts[step]?.attempts;
    continuation.receipts[step] = { status: action.status === 'completed' ? 'completed' : action.status === 'pending' ? 'pending' : 'uncertain', result: response,
      ...(attempts ? { attempts } : {}) };
    await persist();
    return response;
  };
  /** Starts the approved operation under its stable ID; execution is idempotent per ID. */
  const executeAction = async (step: string, node: WorkflowNode, call: AssistantToolCall) => {
    continuation.receipts[step] = { status: 'running', attempts: (continuation.receipts[step]?.attempts ?? 0) + 1 };
    await persist();
    const principal = await principalFor(node.input);
    return recordActionResult(step, call, await engine.withAssistantWorkflow(owner(step), () =>
      engine.workflowActions!.execute(principal, node, node.prepared!.input, `${run.id}:${step}`, {})));
  };
  /** Records when a pending task should next be checked and returns the wait. */
  const schedulePendingCheck = () => {
    const checks = (continuation.pendingChecks ?? 0) + 1;
    const delay = pendingCheckDelayMs(checks);
    continuation.pendingChecks = checks;
    continuation.nextCheckAt = new Date(Date.now() + delay).toISOString();
    return delay;
  };
  const clearPendingCheck = () => {
    delete continuation.pendingChecks;
    delete continuation.nextCheckAt;
  };
  /**
   * The requester's report for a finished step. A private request names the
   * group it changed; in a group the result is already visible there, so only
   * a failure is reported.
   */
  const outcomeText = async (stepId: string, receipt: TaskReceipt): Promise<string> => {
    const action = receiptAction(receipt);
    const group = continuation.stepGroups?.[stepId]
      ?? (privateRun ? (await targetGroups()).find((candidate) => candidate.groupWid === run.state.principal.groupWid)?.displayName : undefined);
    const groupLine = privateRun && group ? `\n*${taskText(context, 'group')}*: ${group.replace(/[\r\n*]/g, ' ').trim()}` : '';
    if (action?.status === 'completed') {
      return privateRun ? `${action.summary.trim() || taskText(context, 'done')}${groupLine}` : '';
    }
    const reason = action && (action.status === 'failed' || action.status === 'blocked') ? action.reason.trim() : '';
    return `${taskText(context, 'failed', { reason: reason || taskText(context, 'failedUnknown') })}${groupLine}`;
  };
  /** Sends the outcome before the task is marked finished; returns text for the caller to send otherwise. */
  const reportOutcome = async (stepId: string, receipt: TaskReceipt): Promise<string> => {
    const text = await outcomeText(stepId, receipt);
    if (!text || !input.deliverOutcome) return text;
    const messageId = await input.deliverOutcome(text, `${run.id}:outcome:${stepId}`);
    if (messageId) continuation.replyMessageIds = [...new Set([...(continuation.replyMessageIds ?? []), messageId])].slice(-100);
    return '';
  };
  try {
    if (run.status === 'awaiting_approval' && !(Date.parse(run.state.approvalExpiresAt ?? '') > Date.now())) {
      await engine.cancelPromptBySubject({ purpose: ASSISTANT_TASK_APPROVAL_PURPOSE, subjectId: run.id, includeLocked: true });
      await engine.cancelAssistantWorkflow(run.id, actorIdentityId);
      run.status = 'cancelled';
      await persist();
      return { kind: 'stopped', text: taskText(context, 'expired'), history: continuation.history };
    }
    if (input.workerPass && run.status === 'awaiting_input') {
      return { kind: 'stopped', text: '', history: continuation.history };
    }
    if (input.workerPass && continuation.pending.message.id !== context.message.id) {
      // A clarification was accepted while this worker rebuilt its context.
      followUpDelay = 0;
      return { kind: 'continuing', text: '', history: continuation.history };
    }
    const answeringApprovedMenu = Boolean(run.state.approvedDigest) && awaitingAssistantClarification(run);
    let acceptedMenuReply = false;
    if (!input.workerPass && (!run.state.approvedDigest || answeringApprovedMenu) && context.message.id !== run.state.sourceKey
      && input.question.trim()) {
      if (continuation.userInputs?.some((entry) => entry.messageId === context.message.id)) {
        if (run.status === 'preparing' || run.status === 'ready') followUpDelay = 0;
        return { kind: 'continuing', text: '', history: continuation.history };
      }
      if ((continuation.userInputs?.length ?? 0) >= 128) {
        return { kind: 'stopped', text: taskText(context, 'paused'), history: continuation.history };
      }
      const invalidateApproval = run.status === 'awaiting_approval';
      continuation.userInputs = [...(continuation.userInputs ?? []), { messageId: context.message.id, text: input.question }];
      continuation.failureCount = 0;
      if (answeringApprovedMenu) {
        continuation.menuReplyMessageId = context.message.id;
        acceptedMenuReply = true;
        run.status = 'ready';
      } else {
        delete run.state.proposalDigest;
        delete run.state.approvalExpiresAt;
        continuation.pending = pendingContext(context);
        continuation.preparationStartedAt = new Date().toISOString();
        run.status = 'preparing';
      }
      // Save the answer before queuing or making a provider call.
      await persist();
      if (invalidateApproval) await engine.cancelPromptBySubject({ purpose: ASSISTANT_TASK_APPROVAL_PURPOSE, subjectId: run.id, includeLocked: true });
    }
    if (input.deferPreparation && (run.status === 'preparing' || acceptedMenuReply)) {
      await persist('queued');
      if (!engine.enqueueWorkflowRun) throw new Error('Workflow continuation queue is unavailable');
      followUpDelay = 0;
      return { kind: 'continuing', text: '', history: continuation.history };
    }
    if (run.status === 'awaiting_approval') {
      if (!input.workerPass) return { kind: 'pending_approval', text: '', history: continuation.history };
      await deliverTaskProposal(engine, context, run);
      return { kind: 'pending_approval', text: '', history: continuation.history };
    }
    if (run.state.approvedDigest) {
      ensureApproved();
      run.status = 'running';
      continuation.history = continuation.history.map((entry) => ({ ...entry, results: entry.results.map((result) =>
        result.name === 'assistant.task.propose' && result.status === 'needs_approval'
          ? { ...result, status: 'ok' as const, content: { approved: true, specification: continuation.specification } } : result) }));
      await persist();
      // Waiting for a durable provider operation needs receipt inspection, not another model turn.
      // A crash after an operation started leaves a running receipt: inspect it, never repeat it blindly.
      const inspected = new Set<string>();
      for (const [step, node] of Object.entries(continuation.preparedActions ?? {})) {
        const receipt = continuation.receipts[step];
        if (receipt && ['pending', 'running'].includes(receipt.status) && engine.workflowActions) {
          const action = await engine.workflowActions.inspect(await principalFor(node.input), node, `${run.id}:${step}`);
          await recordActionResult(step, { id: receipt.result?.id ?? step, name: 'assistant.actions.execute', input: {} }, action);
          inspected.add(step);
        }
      }
      const tasks = continuation.specification?.steps ?? [];
      const standalone = privateRun && tasks.length === 1 ? tasks[0] : undefined;
      const commandBinding = standalone && continuation.preparedCommands?.[standalone.id];
      if (standalone?.tool === 'command.execute' && !standalone.inputs.length && commandBinding) {
        const receipt = continuation.receipts[standalone.id];
        if (receipt?.requesterHandoff && !receipt.result) {
          run.status = 'failed';
          await persist();
          return { kind: 'stopped', text: taskText(context, 'paused'), history: continuation.history };
        }
        if (!receipt) {
          const call = { id: standalone.id, name: standalone.tool, input: standalone.input };
          continuation.receipts[standalone.id] = { status: 'running', requesterHandoff: true };
          await persist();
          // The requester confirmed this exact invocation. Native menus keep
          // their own recipients, permissions, and confirmation rules.
          const executed = await input.executeApproved(call, {
            ...commandContext(), workflowOperationId: `${run.id}:${standalone.id}`, approvedCommandBinding: commandBinding
          });
          const content = executed.content as { outcome?: string; handled?: boolean; selection?: unknown; assistantResponseDispatched?: boolean } | undefined;
          const handedOff = executed.status === 'ok' && content?.handled && !content.selection
            && (content.outcome === 'executed' || content.outcome === 'needs_input');
          continuation.receipts[standalone.id] = {
            status: handedOff ? 'completed' : 'uncertain', requesterHandoff: true, result: executed
          };
          run.status = handedOff ? 'completed' : content?.outcome === 'denied' || content?.outcome === 'blocked' ? 'blocked' : 'failed';
          await persist();
          if (handedOff || content?.assistantResponseDispatched) return { kind: 'tool_response_dispatched', text: '', history: continuation.history };
          return { kind: 'stopped', text: taskText(context, 'paused'), history: continuation.history };
        }
      }
      const commandSnapshots = tasks.some((step) => step.tool === 'command.execute') ? await inspect() : [];
      if (commandDispatchedOutcome(commandSnapshots)) {
        clearPendingCheck();
        run.status = 'completed';
        await persist();
        return { kind: 'tool_response_dispatched', text: '', history: continuation.history };
      }
      if (commandSnapshots.some((snapshot) => snapshot.outcome?.status === 'pending')
        && commandSnapshots.every((snapshot) => completedTaskReceipt(snapshot.receipt) && !snapshot.inputs.length && !snapshot.pendingHandlers)
        && input.question === run.state.request) {
        const delay = schedulePendingCheck();
        run.status = 'pending'; await persist(); await engine.enqueueWorkflowRun?.(run.id, delay);
        return { kind: 'tool_response_dispatched', text: '', history: continuation.history };
      }
      if (tasks.length && tasks.every((step) => ['completed', 'pending'].includes(continuation.receipts[step.id]?.status ?? ''))
        && Object.values(continuation.receipts).some((receipt) => receipt.status === 'pending') && input.question === run.state.request) {
        const delay = schedulePendingCheck();
        run.status = 'pending'; await persist(); await engine.enqueueWorkflowRun?.(run.id, delay);
        return { kind: 'tool_response_dispatched', text: '', history: continuation.history };
      }
      // A single prepared action has all of its inputs fixed by the approval.
      // Execute that exact preparation instead of asking the model to plan again.
      if (tasks.length === 1 && tasks[0]!.tool === 'assistant.actions.execute') {
        const step = tasks[0]!;
        const node = continuation.preparedActions?.[step.id];
        if (!node?.prepared || !engine.workflowActions) throw new Error('Approved action preparation is unavailable');
        const call = { id: step.id, name: step.tool, input: step.input };
        let receipt = continuation.receipts[step.id];
        if (receipt && ['running', 'pending'].includes(receipt.status) && !inspected.has(step.id)) {
          await recordActionResult(step.id, call, await engine.workflowActions.inspect(await principalFor(node.input), node, `${run.id}:${step.id}`));
          receipt = continuation.receipts[step.id];
        }
        // Not started yet, or the provider reports that an earlier start never took effect.
        if (!receipt || mayExecuteAgain(receipt)) {
          await executeAction(step.id, node, call);
          receipt = continuation.receipts[step.id];
        }
        if (receipt?.status === 'completed') {
          const text = await reportOutcome(step.id, receipt);
          clearPendingCheck();
          run.status = 'completed';
          await persist();
          return { kind: 'final', text, history: continuation.history };
        }
        // A pending operation, or one the provider says may start again, waits with a growing interval.
        if (receipt?.status === 'pending' || mayExecuteAgain(receipt)) {
          const delay = schedulePendingCheck();
          run.status = 'pending';
          await persist();
          await engine.enqueueWorkflowRun?.(run.id, delay);
          return { kind: 'tool_response_dispatched', text: '', history: continuation.history };
        }
        const action = receiptAction(receipt);
        if (receipt && (action?.status === 'failed' || action?.status === 'blocked')) {
          // A definite failure ends the task and tells the requester why.
          const text = await reportOutcome(step.id, receipt);
          clearPendingCheck();
          run.status = action.status;
          await persist();
          return { kind: 'stopped', text, history: continuation.history };
        }
        run.status = 'awaiting_input';
        await persist();
        return { kind: 'stopped', text: taskText(context, 'paused'), history: continuation.history };
      }
    }
    const resumed = continuation.history.length > 0;
    const remainingTurns = (input.config.maxWorkflowTurns ?? 32) - continuation.history.length;
    if (remainingTurns <= 0) {
      if (Object.values(continuation.receipts).some((receipt) => receipt.status === 'pending')) {
        run.status = 'awaiting_input';
        await persist();
        return { kind: 'stopped', text: taskText(context, 'paused'), history: continuation.history };
      }
      // Out of turns the task cannot advance any more: end it plainly and release the flows it holds,
      // so the requester can start them again themselves.
      if (run.state.approvedDigest) await engine.cancelAssistantWorkflow(run.id, actorIdentityId);
      run.status = 'cancelled';
      await persist();
      return { kind: 'stopped', text: taskText(context, 'turnLimit'), history: continuation.history };
    }
    const response = await runAssistant({ ...input,
      context: await taskModelContext(input.context),
      diagnostics: { workflowId: run.id, inputMessageId: continuation.pending.message.id,
        attempt: (continuation.failureCount ?? 0) + 1 },
      question: continuation.userInputs?.length
        ? [run.state.request, ...continuation.userInputs.map((entry) => `${taskText(context, 'continuation')}: ${entry.text}`)].join('\n')
        : resumed && !input.workerPass ? `${run.state.request}\n${taskText(context, 'continuation')}: ${input.question}` : run.state.request,
      tools: [...input.tools, ...assistantTaskDescriptors], history: continuation.history,
      ...(input.workerPass ? { maxSteps: 1, yieldAtStepLimit: true } : {}),
      continueAfterDispatch: Boolean(run.state.approvedDigest),
      onHistory: async (history) => { continuation.history = history; continuation.failureCount = 0; await persist(); },
      executeTool: async (call) => {
        try {
          if (call.name.startsWith('assistant.actions.') && call.name !== 'assistant.actions.execute') {
            if (!engine.workflowActions) throw new Error('Action catalog unavailable');
            if (call.name === 'assistant.actions.list') return result(call, 'ok', { actions: await engine.workflowActions.list(run.state.principal) });
            const action = assistantActionInputSchema.parse(call.input);
            const principal = await principalFor(action.input);
            if (call.name === 'assistant.actions.describe') return result(call, 'ok', await engine.workflowActions.describe(principal, action.actionId, action.version, action.input));
            if (call.name === 'assistant.actions.prepare') return result(call, 'ok', await engine.workflowActions.prepare(principal, assistantActionNode('preview', action)));
            throw new Error('Unknown action tool');
          }
          if (call.name === 'assistant.commands.prepare') {
            const { body, targetId, answers } = commandExecuteInputSchema.extend({ answers: z.record(z.string()).optional() }).parse(call.input);
            if (!context.assistantConfig.allowCommandExecution) throw new Error('Command execution is disabled');
            if (!privateRun) await groupTaskConversation(engine, context, run, continuation, commandPolicyFor(context, body));
            if (context.preflightCommand) {
              const verdict = await context.preflightCommand(commandInputForAssistant(commandContext(), body, targetId));
              if (verdict.status !== 'allowed') return result(call, verdict.status === 'denied' ? 'denied' : 'ok', verdict);
              const { binding: _binding, ...visible } = verdict;
              const preparation = visible.preview ?? await engine.prepareAssistantCommand({ body, context: commandContext(), answers });
              return result(call, 'ok', { ...visible, preparation });
            }
            const rejection = commandExecutionRejection(context, body);
            if (rejection) throw new Error(rejection.reason);
            return result(call, 'ok', await engine.prepareAssistantCommand({ body, context, answers }));
          }
          if (call.name === 'assistant.task.propose') {
            let openSteps: Awaited<ReturnType<typeof inspect>> = [];
            if (run.state.approvedDigest) {
              ensureApproved();
              if (continuation.menuReplyMessageId) openSteps = await inspect();
              if (!openSteps.some((step) => step.inputs.length)) {
                throw new Error('Only revise a confirmed task after the requester replies to an open menu question');
              }
            }
            const specification = assistantTaskSpecificationSchema.parse(normalizeAssistantProposalIds(call.input));
            for (const step of specification.steps) {
              const openInputs = openSteps.find((candidate) => candidate.step === step.id)?.inputs ?? [];
              const prior = continuation.specification?.steps.find((candidate) => candidate.id === step.id);
              for (const field of step.inputs) {
                const previous = prior?.inputs.find((candidate) => candidate.field === field.field);
                if (previous?.choice && continuation.answeredFields?.[`${step.id}:${field.field}`]) {
                  if (sameMenuValues(field.values, previous.choice.optionIds)) field.values = previous.values;
                  field.choice = previous.choice;
                  continue;
                }
                const prompts = openInputs.filter((prompt) => prompt.type === 'prompt'
                  && (prompt.stepId ?? prompt.purpose) === (field.sourceField ?? field.field));
                if (prompts.length > 1) throw new Error('The proposed field matches more than one open menu');
                const prompt = prompts[0];
                if (!prompt) continue;
                const choices = resolveMenuChoices(prompt, field.values);
                if (!choices && field.values.length === 1 && prompt.options.some((option) => option.freeText)) continue;
                if (!choices || choices.length < prompt.minSelections || choices.length > prompt.maxSelections) {
                  throw new Error('Use the exact option IDs and selection limits from the open menu');
                }
                field.values = choices.map((option) => option.label);
                field.choice = { promptId: prompt.id, revision: prompt.revision, optionIds: choices.map((option) => option.id) };
              }
            }
            const preparedActions: Record<string, WorkflowNode> = {};
            const preparedCommands: Record<string, string> = {};
            const stepGroups: Record<string, string> = {};
            for (const step of specification.steps) {
              if (step.tool === 'assistant.actions.execute') {
                if (!engine.workflowActions) throw new Error('Action catalog unavailable');
                const node = assistantActionNode(step.id, step.input);
                preparedActions[step.id] = continuation.receipts[step.id] && continuation.preparedActions?.[step.id]
                  ? continuation.preparedActions[step.id]! : { ...node, prepared: await engine.workflowActions.prepare(await principalFor(node.input), node) };
                const groupName = await groupNameFor(node.input);
                if (groupName) stepGroups[step.id] = groupName;
                continue;
              }
              const tool = input.registry.get(step.tool);
              if (!tool || step.tool.startsWith('assistant.task.') || step.tool.startsWith('assistant.flow.')) throw new Error(`Unavailable task tool ${step.tool}`);
              tool.inputSchema.parse(step.input);
              if (step.tool === 'command.execute') {
                const { body, targetId } = commandExecuteInputSchema.parse(step.input);
                if (!privateRun) await groupTaskConversation(engine, context, run, continuation, commandPolicyFor(context, body));
                if (context.preflightCommand) {
                  if (continuation.receipts[step.id] && continuation.preparedCommands?.[step.id]) {
                    preparedCommands[step.id] = continuation.preparedCommands[step.id]!;
                    const group = continuation.stepGroups?.[step.id];
                    if (group) stepGroups[step.id] = group;
                    continue;
                  }
                  const verdict = await context.preflightCommand(commandInputForAssistant(commandContext(), body, targetId), { includePreview: false });
                  if (verdict.status !== 'allowed') throw new Error(verdict.reason ?? 'Use command preparation to resolve the command and target');
                  preparedCommands[step.id] = verdict.binding;
                  const group = privateRun && verdict.groupWid
                    ? (await targetGroups()).find(group => group.groupWid === verdict.groupWid)?.displayName : undefined;
                  if (group) stepGroups[step.id] = group;
                } else {
                  const rejection = commandExecutionRejection(context, body);
                  if (rejection) throw new Error(rejection.reason);
                }
              }
            }
            if (continuation.specification) for (const prior of continuation.specification.steps) {
              const next = specification.steps.find((step) => step.id === prior.id);
              if (continuation.receipts[prior.id] && (!next || next.tool !== prior.tool || workflowDigest(next.input) !== workflowDigest(prior.input))) {
                throw new Error('Keep already-started commands unchanged and append a new step for additional work');
              }
              for (const field of prior.inputs) {
                const answered = continuation.answeredFields?.[`${prior.id}:${field.field}`];
                if (answered && workflowDigest(answered) !== workflowDigest(next?.inputs.find((candidate) => candidate.field === field.field)?.values ?? null)) {
                  throw new Error('An already-applied field cannot be changed by revising a proposal');
                }
              }
            }
            continuation.specification = specification;
            continuation.preparedActions = preparedActions;
            continuation.preparedCommands = Object.keys(preparedCommands).length ? preparedCommands : undefined;
            continuation.stepGroups = stepGroups;
            delete continuation.menuReplyMessageId;
            run.state.summary = specification.summary;
            run.state.continuation = clean(continuation);
            run = await store.propose(run, new Date(Date.now() + 10 * 60_000));
            continuation = taskContinuation(run);
            await deliverTaskProposal(engine, context, run);
            continuation = taskContinuation((await store.get(run.id))!);
            return result(call, 'needs_approval', { summary: specification.summary, taskId: run.id, specification });
          }
          if (call.name === 'assistant.flow.inspect') { ensureApproved(); return result(call, 'ok', { steps: await inspect() }); }
          if (call.name === 'assistant.flow.answer') {
            ensureApproved();
            const answer = answerSchema.parse(call.input);
            const step = continuation.specification?.steps.find((candidate) => candidate.id === answer.step);
            const field = step?.inputs.find((candidate) => candidate.field === answer.approvedField);
            if (!field) throw new Error('This field needs a new proposal and requester confirmation');
            const snapshot = await engine.inspectAssistantWorkflow(owner(answer.step));
            const prompt = snapshot.inputs.find((candidate) => candidate.id === answer.id && candidate.type === answer.type);
            const approvedFields = step!.inputs.map((candidate) => candidate.sourceField ?? candidate.field);
            if (!prompt || !approvedFieldFits(prompt.stepId ?? prompt.purpose, field.sourceField ?? field.field, approvedFields)) {
              throw new Error('Approved field does not match this prompt');
            }
            if (field.choice && (field.choice.promptId !== prompt.id || field.choice.revision !== prompt.revision)) {
              throw new Error('The confirmed menu has changed; prepare an updated proposal');
            }
            const expected = field.choice?.optionIds ?? (answer.text === undefined
              ? resolveMenuChoices(prompt, field.values)?.map((option) => option.id) : field.values);
            const actual = answer.text === undefined ? answer.optionIds ?? [] : field.choice ? undefined : [answer.text];
            if (!expected || !actual || !sameMenuValues(actual, expected)) {
              throw new Error('Answer differs from the confirmed values; prepare an updated proposal');
            }
            const applied = await engine.answerAssistantWorkflow({ ...answer, owner: owner(answer.step), actor: context.actor });
            if (applied.accepted) {
              continuation.answeredFields = { ...(continuation.answeredFields ?? {}), [`${answer.step}:${field.field}`]: field.values };
              await persist();
            }
            return result(call, 'ok', applied);
          }
          const inProposal = Boolean(run.state.approvedDigest && continuation.specification?.steps.some(
            step => step.tool === call.name && workflowDigest(step.input) === workflowDigest(call.input)));
          if (!inProposal && !await taskCallNeedsApproval(context, input.registry, call)) return input.executeTool(call);
          ensureApproved();
          const matches = continuation.specification!.steps.filter((step) => step.tool === call.name && workflowDigest(step.input) === workflowDigest(call.input));
          const step = matches.find((candidate) => !continuation.receipts[candidate.id]) ?? matches.at(-1);
          if (!step) throw new Error('Tool call is outside the confirmed specification');
          const receipt = continuation.receipts[step.id];
          if (call.name === 'assistant.actions.execute') {
            const node = continuation.preparedActions?.[step.id];
            if (!node || !engine.workflowActions) throw new Error('No approved action preparation');
            if (receipt?.status === 'completed') return { ...receipt.result!, id: call.id };
            if (receipt) {
              // An earlier attempt is inspected, not repeated, unless the provider reports it never took effect.
              const inspected = await recordActionResult(step.id, call,
                await engine.workflowActions.inspect(await principalFor(node.input), node, `${run.id}:${step.id}`));
              if (!mayExecuteAgain(continuation.receipts[step.id])) return inspected;
            }
            return executeAction(step.id, node, call);
          }
          if (receipt?.result) return { ...receipt.result, id: call.id };
          if (receipt) return result(call, 'error', { error: 'The previous attempt has no conclusive receipt. Inspect its flow before retrying; this command will not be repeated automatically.' });
          continuation.receipts[step.id] = { status: 'running' };
          await persist();
          const execute = () => engine.withAssistantWorkflow(owner(step.id), () => input.executeApproved(call, {
            ...commandContext(), workflowOperationId: `${run.id}:${step.id}`, approvedCommandBinding: continuation.preparedCommands?.[step.id]
          }));
          // A command that declares its interaction continues the task's conversation, so it
          // shares the requester's handoff and question budget instead of announcing again.
          const taskConversation = step.tool === 'command.execute' && continuation.conversation
            && declaredCommandPolicy(context, String(step.input.body)) ? continuation.conversation : undefined;
          const executed = await (taskConversation ? commandConversationExecution.run(taskConversation, execute) : execute());
          const content = executed.content as { outcome?: unknown } | undefined;
          const snapshot = step.tool === 'command.execute' && (content?.outcome === 'executed' || content?.outcome === 'needs_input')
            ? await engine.inspectAssistantWorkflow(owner(step.id)) : undefined;
          const response = snapshot?.inputs.length || snapshot?.pendingHandlers
            ? { ...executed, content: { ...content, outcome: 'needs_input', inputs: snapshot.inputs } } : executed;
          const executionRecorded = executed.status === 'ok' && (step.tool !== 'command.execute'
            || content?.outcome === 'executed'
            || (content?.outcome === 'needs_input' && Boolean(snapshot?.sessions.length || snapshot?.inputs.length || snapshot?.pendingHandlers)));
          continuation.receipts[step.id] = { status: executionRecorded ? 'completed' : 'uncertain', result: response };
          await persist();
          return response;
        } catch (error) {
          if (call.name === 'assistant.task.propose' && run.status === 'awaiting_approval') throw error;
          return result(call, 'error', { error: error instanceof Error ? error.message : String(error) });
        }
      }
    });
    continuation.history = response.history;
    if (response.kind === 'pending_approval') { await persist(); return response; }
    if (response.kind === 'continuing') {
      await persist();
      followUpDelay = 0;
      return response;
    }
    delete continuation.menuReplyMessageId;
    if (response.kind === 'clarify') continuation.clarificationAskedAt = new Date().toISOString();
    if (response.kind === 'clarify' || response.kind === 'stopped') {
      run.status = response.kind === 'stopped' && Object.values(continuation.receipts).some((receipt) => receipt.status === 'pending') ? 'pending' : 'awaiting_input';
      if (run.status === 'pending') await engine.enqueueWorkflowRun?.(run.id, 30000);
    }
    else if (response.kind === 'cancelled' || response.kind === 'refusal') {
      if (run.state.approvedDigest) await engine.cancelAssistantWorkflow(run.id, actorIdentityId);
      run.status = 'cancelled';
    }
    else if (!continuation.specification) run.status = 'completed';
    // The model answered a correction without proposing again: keep the task
    // open for the requester instead of treating the old proposal as approved.
    else if (!run.state.approvedDigest) run.status = 'awaiting_input';
    else {
      ensureApproved();
      const snapshots = await inspect();
      const finished = snapshots.every((snapshot) => completedTaskReceipt(snapshot.receipt) && !snapshot.inputs.length && !snapshot.pendingHandlers
        && snapshot.sessions.every((session) => session.status === 'COMPLETED') && (!snapshot.outcome || snapshot.outcome.status === 'completed'));
      run.status = finished ? 'completed' : snapshots.some((snapshot) => snapshot.outcome?.status === 'pending')
        || Object.values(continuation.receipts).some((receipt) => receipt.status === 'pending') ? 'pending' : 'awaiting_input';
      if (run.status === 'pending') await engine.enqueueWorkflowRun?.(run.id, 30000);
      if (!finished) { await persist(); return { ...response, kind: 'stopped', text: taskText(context, 'paused') }; }
      if (commandDispatchedOutcome(snapshots)) {
        clearPendingCheck();
        await persist();
        return { ...response, kind: 'tool_response_dispatched', text: '' };
      }
    }
    if (response.kind === 'clarify' && !privateRun && response.text.trim() && run.status === 'awaiting_input') {
      const conversation = await groupTaskConversation(engine, context, run, continuation);
      if (conversation && await deliverPrivateTaskQuestion(engine, context, run, continuation, conversation, response.text, persist,
        clarifyAsk(response))) {
        return { ...response, kind: 'tool_response_dispatched', text: '' };
      }
    }
    // A private question with likely answers is offered as a choice (or several as a form); the reply, tapped, submitted or
    // typed, continues the task.
    if (response.kind === 'clarify' && privateRun && (response.options?.length || response.questions?.length) && response.text.trim()
      && run.status === 'awaiting_input'
      && await deliverPrivateTaskQuestion(engine, context, run, continuation, undefined, response.text, persist, clarifyAsk(response))) {
      return { ...response, kind: 'tool_response_dispatched', text: '' };
    }
    await persist();
    return response;
  } finally {
    await store.release(run);
    if (followUpDelay !== undefined) await engine.enqueueWorkflowRun?.(run.id, followUpDelay);
  }
}

type AssistantTaskResumer = Parameters<FlowEngine['registerWorkflowRunHandler']>[1];
/** Localized "updating the proposal" text for a run, or undefined to stay silent. */
export type AssistantRevisionNotice = (run: WorkflowRunRecord) => Promise<string | undefined>;
const taskResumers = new WeakMap<FlowEngine, AssistantTaskResumer>();
const revisionNotices = new WeakMap<FlowEngine, AssistantRevisionNotice>();
export function registerAssistantTaskApproval(engine: FlowEngine | undefined, resume: AssistantTaskResumer,
  options: { revisionNotice?: AssistantRevisionNotice | undefined } = {}): void {
  if (typeof engine?.registerPromptHandler !== 'function') return;
  const registered = taskResumers.has(engine);
  taskResumers.set(engine, resume);
  if (options.revisionNotice) revisionNotices.set(engine, options.revisionNotice);
  if (registered) return;
  engine.registerWorkflowRunHandler?.('assistant', (run, transport) => taskResumers.get(engine)!(run, transport));
  engine.registerPromptHandler(ASSISTANT_TASK_APPROVAL_PURPOSE, async (lock, transport) => {
    if (!lock.subjectId || lock.selectedOptions.length !== 1) return false;
    const selected = lock.selectedOptions[0]!;
    const [decision, digest] = selected.id.split(':');
    if (decision === 'revise' && digest && selected.isFreeText) {
      return reviseAssistantTask(engine, lock, digest, selected.label, transport, revisionNotices.get(engine));
    }
    if (!digest || (decision !== 'confirm' && decision !== 'cancel')) return false;
    const store = engine.workflowRuns;
    await store.approve(lock.subjectId, lock.voterIdentityId, digest, decision);
    const run = await store.get(lock.subjectId);
    if (!run || run.state.principal.actorIdentityId !== lock.voterIdentityId || run.state.proposalDigest !== digest) return false;
    if (decision === 'confirm' && ['ready', 'running', 'pending'].includes(run.status)) {
      await engine.enqueueWorkflowRun?.(run.id);
    }
    if (decision === 'cancel' && run.status === 'cancelled') {
      await engine.cancelAssistantWorkflow(run.id, lock.voterIdentityId);
    }
    await engine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }, { recoverLocked: true });
  engine.registerPromptHandler(ASSISTANT_TASK_INPUT_PURPOSE, (lock) => acceptPrivateTaskAnswer(engine, lock), { recoverLocked: true });
}

/**
 * An answer to a group task's private question: saved as the requester's input, and the task
 * resumes in a worker pass with its original group context, so its authority does not change.
 */
export async function acceptPrivateTaskAnswer(engine: FlowEngine, lock: FlowPromptLock): Promise<boolean> {
  const selected = lock.selectedOptions[0];
  // A tapped likely answer is its label; a typed one is the text; a submitted form is read with its questions below.
  const answer = selected ? selected.label.trim() : '';
  if (!lock.subjectId || lock.selectedOptions.length !== 1 || (!answer && !lock.formAnswers)) return false;
  const store = engine.workflowRuns;
  const inputId = `assistant-input:${lock.flowPromptId}`;
  const owned = (run: WorkflowRunRecord | undefined): run is WorkflowRunRecord => Boolean(run
    && run.state.kind === 'assistant' && run.state.principal.actorIdentityId === lock.voterIdentityId);
  const accepted = (run: WorkflowRunRecord) => taskContinuation(run).userInputs?.some((entry) => entry.messageId === inputId) ?? false;
  const current = await store.get(lock.subjectId);
  if (!owned(current) || (current.status !== 'awaiting_input' && !accepted(current))) {
    // The question was answered another way, cancelled or superseded.
    await engine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  let claimed = await store.claim(lock.subjectId);
  for (const deadline = Date.now() + 15_000; !claimed && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    claimed = await store.claim(lock.subjectId);
  }
  // Locked-prompt recovery retries an answer that could not be recorded yet.
  if (!claimed) return false;
  let queued = false;
  try {
    if (accepted(claimed)) queued = true;
    else if (owned(claimed) && claimed.status === 'awaiting_input') {
      const continuation = taskContinuation(claimed);
      const answeringApprovedMenu = Boolean(claimed.state.approvedDigest) && awaitingAssistantClarification(claimed);
      const form = lock.formAnswers && continuation.questionForm?.flowPromptId === lock.flowPromptId ? continuation.questionForm : undefined;
      const text = form ? assistantClarifyFormAnswerText(form.fields, lock.formAnswers!) : answer;
      if (form) delete continuation.questionForm;
      continuation.userInputs = [...(continuation.userInputs ?? []), { messageId: inputId, text }].slice(-128);
      continuation.failureCount = 0;
      if (answeringApprovedMenu) {
        // An approved command stays bound to its original message; the answer only adds to it.
        continuation.menuReplyMessageId = inputId;
        claimed.status = 'ready';
      } else {
        continuation.pending = { ...continuation.pending, message: { ...continuation.pending.message, id: inputId } };
        delete claimed.state.proposalDigest;
        delete claimed.state.approvalExpiresAt;
        continuation.preparationStartedAt = new Date().toISOString();
        claimed.status = 'preparing';
      }
      updateTaskDiagnostics(claimed, continuation, claimed.status);
      claimed.state.continuation = clean(continuation);
      if (!await store.save(claimed)) throw new Error('Task changed while recording an answer');
      queued = true;
    }
  } finally {
    await store.release(claimed);
  }
  await engine.acknowledgePromptLock(lock.flowPromptId);
  if (queued) await engine.enqueueWorkflowRun?.(claimed.id, 0);
  return true;
}

/**
 * Where a task's result goes: the requester's private chat when the group task's conversation has
 * moved there and gives its result to the requester (a personal guided workflow); otherwise the
 * requesting chat. A result never starts a move on its own.
 */
export async function assistantTaskResultChat(engine: FlowEngine | undefined, runId: string): Promise<string | undefined> {
  const conversations = (engine as Partial<Pick<FlowEngine, 'commandConversations'>> | undefined)?.commandConversations;
  const run = conversations ? await engine!.workflowRuns.get(runId) : undefined;
  const conversation = run ? taskContinuation(run).conversation : undefined;
  if (!conversations || !conversation || conversation.originContext !== 'group' || conversation.policy.resultAudience !== 'requester') return undefined;
  return await conversations.movedToPrivate(conversation) ? conversation.requesterChatId : undefined;
}

/**
 * Whether an approved field names this prompt. A proposal written before its flow started may name a step
 * by its trailing words ("question" for "decide-question", "ballotDelivery" for "ballot-delivery") or, when
 * no approved field does that, by its leading words ("outcome" for "outcome-enabled"). Either counts only
 * when no other approved field fits the prompt the same way; the answer must still be the approved value.
 */
export function approvedFieldFits(promptField: string, approved: string, approvedFields: readonly string[]): boolean {
  if (promptField === approved) return true;
  const words = (field: string) => field.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const target = words(promptField);
  const fitsAt = (field: string, fromEnd: boolean) => {
    const candidate = words(field);
    const offset = fromEnd ? target.length - candidate.length : 0;
    return candidate.length > 0 && candidate.length <= target.length
      && candidate.every((word, index) => word === target[offset + index]);
  };
  for (const fromEnd of [true, false]) {
    const fitting = new Set(approvedFields.filter((field) => fitsAt(field, fromEnd)));
    if (fitting.size) return fitting.size === 1 && fitting.has(approved);
  }
  return false;
}

/** The message a reply about this task quotes; an answer given privately is not a group message. */
export function assistantTaskQuotedMessageId(run: WorkflowRunRecord, messageId: string): string {
  return messageId.startsWith('assistant-input:') ? run.state.sourceKey : messageId;
}

/**
 * A typed reply to an open proposal is a correction: it is saved with the run,
 * the old proposal is withdrawn and the task is planned again with the text.
 */
async function reviseAssistantTask(engine: FlowEngine, lock: FlowPromptLock, digest: string, text: string,
  transport: Parameters<FlowPromptLockHandler>[1] | undefined, revisionNotice: AssistantRevisionNotice | undefined): Promise<boolean> {
  const store = engine.workflowRuns;
  const correction = text.trim();
  const isCurrent = (run: WorkflowRunRecord | undefined): run is WorkflowRunRecord => Boolean(run
    && run.state.kind === 'assistant' && run.status === 'awaiting_approval'
    && run.state.principal.actorIdentityId === lock.voterIdentityId
    && run.state.proposalDigest === digest && correction);
  if (!isCurrent(await store.get(lock.subjectId!))) {
    // A correction for a proposal that was already replaced or decided.
    await engine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  let claimed = await store.claim(lock.subjectId!);
  for (const deadline = Date.now() + 15_000; !claimed && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    claimed = await store.claim(lock.subjectId!);
  }
  // Locked-prompt recovery retries a correction that could not be recorded yet.
  if (!claimed) return false;
  let queued = false;
  try {
    if (isCurrent(claimed)) {
      const continuation = taskContinuation(claimed);
      const messageId = `prompt:${lock.flowPromptId}`;
      if (!continuation.userInputs?.some((entry) => entry.messageId === messageId)) {
        continuation.userInputs = [...(continuation.userInputs ?? []), { messageId, text: correction }].slice(-128);
      }
      delete claimed.state.proposalDigest;
      delete claimed.state.approvalExpiresAt;
      delete claimed.state.approvedDigest;
      continuation.preparationStartedAt = new Date().toISOString();
      continuation.failureCount = 0;
      claimed.status = 'preparing';
      updateTaskDiagnostics(claimed, continuation, 'preparing');
      claimed.state.continuation = clean(continuation);
      if (!await store.save(claimed)) throw new Error('Task changed while recording a correction');
      queued = true;
    }
  } finally {
    await store.release(claimed);
  }
  await engine.acknowledgePromptLock(lock.flowPromptId);
  if (!queued) return true;
  await engine.enqueueWorkflowRun?.(claimed.id, 0);
  const notice = transport && revisionNotice ? await revisionNotice(claimed).catch(() => undefined) : undefined;
  if (notice && transport) {
    const conversation = taskContinuation(claimed).conversation;
    const chatId = conversation && await engine.commandConversations.movedToPrivate(conversation)
      ? conversation.requesterChatId : claimed.state.principal.chatId;
    await engine.sendWorkflowNotice(transport, chatId, notice, `${claimed.id}:revision:${lock.flowPromptId}`).catch(() => undefined);
  }
  return true;
}

function taskAliases(context: AssistantToolContext, key: string): string[] {
  return [...new Set(taskText(context, key).split(',').map((alias) => alias.trim()).filter(Boolean))];
}

function result(call: AssistantToolCall, status: AssistantToolResult['status'], content: unknown): AssistantToolResult {
  return { id: call.id, name: call.name, status, content };
}
async function taskCallNeedsApproval(context: AssistantToolContext, registry: AssistantToolRegistry, call: AssistantToolCall): Promise<boolean> {
  if (call.name === 'assistant.actions.execute') return true;
  const tool = registry.get(call.name);
  if (!tool) return false; // The regular executor returns an unknown-tool error.
  if (call.name === 'command.execute') {
    if (context.preflightCommand) {
      const parsed = commandExecuteInputSchema.safeParse(call.input);
      if (!parsed.success) return false;
      const { body, targetId } = parsed.data;
      const verdict = await context.preflightCommand(commandInputForAssistant(context, body, targetId), { includePreview: false });
      return verdict.status === 'allowed' && verdict.requiresConfirmation;
    }
    const body = (call.input as { body?: unknown } | null)?.body;
    if (typeof body !== 'string' || commandExecutionRejection(context, body)) return false;
    const command = parseCommand(body);
    const route = command ? resolveCommandRoute(context.commandInventory?.() ?? [], command) : undefined;
    if (route?.metadata.mutation === 'none' && !route.metadata.dangerous) return false;
  }
  return tool.descriptor.mutation !== 'none' || tool.descriptor.dangerous;
}
function clean(value: unknown): Record<string, unknown> { return JSON.parse(JSON.stringify(value)) as Record<string, unknown>; }
function pendingContext(context: AssistantToolContext): PendingAssistantToolExecution {
  return { id: context.message.id, plane: context.plane, invocation: context.invocation, chatSurface: context.chatSurface,
    threadRole: context.threadRole, calls: [], chatId: context.message.chatId, message: context.message,
    ...(context.context.message?.botIdentityId ? { botIdentityId: context.context.message.botIdentityId } : {}),
    actorIdentityId: requireStableIdentityAddress(context.actor).identityId, scopeId: context.scopeId,
    ...(context.groupId ? { groupId: context.groupId } : {}), ...(context.groupWid ? { groupWid: context.groupWid } : {}),
    ...(context.managementMode ? { managementMode: context.managementMode } : {}), createdAt: new Date().toISOString(),
    conversationContext: {
      ...(context.context.conversation ? { conversation: context.context.conversation } : {}),
      ...(context.context.ambientConversation ? { ambientConversation: context.context.ambientConversation } : {}),
      ...(context.context.quotedMessage ? { quotedMessage: context.context.quotedMessage } : {})
    } };
}
function taskText(context: AssistantToolContext, key: string, values: Record<string, string> = {}): string {
  const name = `official.nl-assistant.task.${key}`;
  if (context.translate) return context.translate(name, values);
  return (assistantMessages[name] ?? name).replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}
function renderTaskProposal(context: AssistantToolContext, continuation: Continuation): string {
  const specification = continuation.specification;
  const steps = specification?.steps ?? [];
  const standaloneCommand = steps.length === 1 && steps[0]?.tool === 'command.execute';
  const details = steps.map((step) => {
    const body = renderTaskStep(step, continuation, standaloneCommand);
    // A private request names the group it changes; the chat itself does not show it.
    const group = continuation.stepGroups?.[step.id];
    const target = group && `*${taskText(context, 'group')}*: ${group.replace(/[\r\n*]/g, ' ').trim()}`;
    return [target, body].filter(Boolean).join('\n\n');
  }).filter(Boolean).join('\n\n');
  const fields = standaloneCommand ? [specification?.summary, details].filter(Boolean).join('\n\n') : details;
  return taskText(context, 'proposal', { fields });
}
function renderTaskStep(step: Specification['steps'][number], continuation: Continuation, hideCommand: boolean): string {
  const prepared = continuation.preparedActions?.[step.id]?.prepared;
  if (prepared?.proposalText) return prepared.proposalText;
  const entries = [
    ...(prepared?.entries?.length ? prepared.entries : prepared
      ? Object.entries(prepared.input).map(([title, value]) => ({
        title, value: typeof value === 'string' ? value : JSON.stringify(value)
      })) : []),
    ...(prepared?.entries?.length ? [] : step.inputs.map((field) => ({ title: field.label, value: field.values.join(', ') })))
  ];
  const command = step.tool === 'command.execute' && !hideCommand ? String(step.input.body) : '';
  return [command, ...entries.map(({ title, value }) => `*${title.replace(/[\r\n*]/g, ' ').trim()}*\n${value}`)].filter(Boolean).join('\n\n');
}
