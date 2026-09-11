import { z } from 'zod';
import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { AssistantFlowOwner } from '../../../adminBot/flows/assistantFlow';
import { requireStableIdentityAddress } from '../../../platform/identity/messageActor';
import { runAssistant, type AssistantRunInput, type AssistantRunResult, type AssistantTurnHistoryEntry } from '../../../platform/nlAssistant/assistant';
import type { AssistantToolCall, AssistantToolContext, AssistantToolDescriptor, AssistantToolRegistry, AssistantToolResult } from '../../../platform/nlAssistant/tools';
import { workflowDigest } from '../../../platform/workflows/contracts';
import type { WorkflowRunRecord } from '../../../platform/workflows/store';
import type { PendingAssistantToolExecution } from './execution';
import { assistantMessages } from './messages';
import { commandExecutionRejection } from '../../../platform/nlAssistant/coreTools';
import type { TransportAdapter } from '../../../platform/transport/transportTypes';
import { parseCommand } from '../../../adminBot/router/commandParser';
import { resolveCommandRoute } from '../../../adminBot/router/commandRoute';

export const ASSISTANT_TASK_APPROVAL_PURPOSE = 'official.nl-assistant.task.confirm.v1';
const fieldSchema = z.object({ field: z.string().min(1).max(300), label: z.string().min(1).max(300), values: z.array(z.string().max(12000)).min(1).max(100) }).strict();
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
interface Continuation {
  pending: PendingAssistantToolExecution;
  specification?: Specification | undefined;
  history: AssistantTurnHistoryEntry[];
  receipts: Record<string, { status: 'running' | 'completed' | 'uncertain'; result?: AssistantToolResult | undefined }>;
  quotaReserved: boolean;
  answeredFields?: Record<string, string[]> | undefined;
}

const answerSchema = z.object({
  step: z.string(), id: z.string(), type: z.enum(['prompt', 'session']), revision: z.string(),
  approvedField: z.string(), optionIds: z.array(z.string()).optional(), text: z.string().max(12000).optional()
}).strict();
const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const stringSchema = { type: 'string' };
export const assistantTaskDescriptors: AssistantToolDescriptor[] = [
  {
    name: 'assistant.task.propose', description: 'Prepare a complete task for the original requester to confirm before commands or live menus start. Include exact tools, inputs and menu field values (field = step ID or standalone purpose). Replaces an earlier proposal; changed values need fresh approval.',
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
    name: 'assistant.commands.prepare', description: 'Read the registered command preparation contract and available menu fields without running a command or starting a live flow.',
    inputSchema: objectSchema({ body: stringSchema, answers: { type: 'object', additionalProperties: { type: 'string' } } }, ['body']), outputSchema: { type: 'object' }, mutation: 'none', dangerous: false, approval: 'never'
  }
];

export function taskContinuation(run: WorkflowRunRecord): Continuation {
  return run.state.continuation as unknown as Continuation;
}

export async function findAssistantTask(context: AssistantToolContext): Promise<WorkflowRunRecord | undefined> {
  if (!context.flowEngine?.workflowRuns) return undefined;
  const runs = await context.flowEngine.workflowRuns.list({ actorIdentityId: requireStableIdentityAddress(context.actor).identityId, chatId: context.message.chatId });
  const matching = runs.filter((run) => run.state.kind === 'assistant' && run.state.principal.scopeId === context.scopeId);
  // An unrelated new request must not accidentally continue a task in another reply branch.
  return matching.find((run) => run.state.sourceKey === context.message.id)
    ?? (context.message.replyTo && matching.length === 1 ? matching[0] : undefined);
}

export async function runConfirmedAssistant(input: AssistantRunInput & {
  toolContext: AssistantToolContext; registry: AssistantToolRegistry;
  run?: WorkflowRunRecord | undefined;
  executeApproved(call: AssistantToolCall, context: AssistantToolContext): Promise<AssistantToolResult>;
}): Promise<AssistantRunResult> {
  const context = input.toolContext;
  const engine = context.flowEngine;
  if (!engine?.workflowRuns) {
    return runAssistant({ ...input, executeTool: async (call) => {
      return !taskCallNeedsApproval(context, input.registry, call) ? input.executeTool(call)
        : result(call, 'denied', { error: 'Confirmed task execution is unavailable in this runtime.' });
    } });
  }
  const store = engine.workflowRuns;
  const actorIdentityId = requireStableIdentityAddress(context.actor).identityId;
  let run = input.run ?? await findAssistantTask(context) ?? await store.create({
    kind: 'assistant', principal: { runtimeBindingId: engine.workflowRuntimeBindingId, scopeId: context.scopeId,
      actorIdentityId, chatId: context.message.chatId, source: 'assistant',
      ...(context.groupId ? { groupId: context.groupId } : {}), ...(context.groupWid ? { groupWid: context.groupWid } : {}) },
    sourceKey: context.message.id, request: input.question, summary: '', nodes: {},
    continuation: clean({ pending: pendingContext(context), history: [], receipts: {}, quotaReserved: true })
  }, 'preparing');
  if (run.state.principal.actorIdentityId !== actorIdentityId || run.state.principal.scopeId !== context.scopeId) throw new Error('Task ownership mismatch');
  if (run.status === 'awaiting_approval') {
    if (Date.parse(run.state.approvalExpiresAt ?? '') > Date.now()) return { kind: 'pending_approval', text: '', history: taskContinuation(run).history };
    run.status = 'awaiting_input';
    if (!await store.save(run)) throw new Error('Task changed while renewing an expired proposal');
  }
  const claimed = await store.claim(run.id);
  if (!claimed) return { kind: 'stopped', text: taskText(context, 'busy'), history: [] };
  run = claimed;
  let continuation = taskContinuation(run);
  const persist = async () => {
    run.state.continuation = clean(continuation);
    if (!await store.save(run)) throw new Error('Task changed or was cancelled');
  };
  const owner = (step: string): AssistantFlowOwner => ({ runId: run.id, operationId: step,
    runtimeBindingId: engine.workflowRuntimeBindingId, scopeId: context.scopeId, actorIdentityId });
  const inspect = async () => Promise.all((continuation.specification?.steps ?? []).map(async (step) => ({
    step: step.id, receipt: continuation.receipts[step.id] ?? null, ...await engine.inspectAssistantWorkflow(owner(step.id))
  })));
  const ensureApproved = () => {
    if (!run.state.approvedDigest || run.state.approvedDigest !== run.state.proposalDigest) throw new Error('Prepare a task proposal and wait for the requester to confirm it first.');
    if (!context.assistantConfig.enabled || !context.context.caller.permission.allowed || !context.assistantConfig.allowCommandExecution) throw new Error('Task permission is no longer available');
  };
  try {
    if (run.state.approvedDigest) {
      run.status = 'running';
      continuation.history = continuation.history.map((entry) => ({ ...entry, results: entry.results.map((result) =>
        result.name === 'assistant.task.propose' && result.status === 'needs_approval'
          ? { ...result, status: 'ok' as const, content: { approved: true, specification: continuation.specification } } : result) }));
      await persist();
    }
    const resumed = continuation.history.length > 0;
    const response = await runAssistant({ ...input,
      question: resumed ? `${run.state.request}\n${taskText(context, 'continuation')}: ${input.question}` : input.question,
      tools: [...input.tools, ...assistantTaskDescriptors], history: continuation.history,
      continueAfterDispatch: true,
      onHistory: async (history) => { continuation.history = history; await persist(); },
      executeTool: async (call) => {
        try {
          if (call.name === 'assistant.commands.prepare') {
            const { body, answers } = z.object({ body: z.string().min(1).max(2000), answers: z.record(z.string()).optional() }).strict().parse(call.input);
            const rejection = commandExecutionRejection(context, body);
            if (rejection) throw new Error(rejection.reason);
            return result(call, 'ok', await engine.prepareAssistantCommand({ body, context, answers }));
          }
          if (call.name === 'assistant.task.propose') {
            const specification = assistantTaskSpecificationSchema.parse(call.input);
            for (const step of specification.steps) {
              const tool = input.registry.get(step.tool);
              if (!tool || step.tool.startsWith('assistant.task.') || step.tool.startsWith('assistant.flow.')) throw new Error(`Unavailable task tool ${step.tool}`);
              tool.inputSchema.parse(step.input);
              if (step.tool === 'command.execute') {
                const rejection = commandExecutionRejection(context, String(step.input.body));
                if (rejection) throw new Error(rejection.reason);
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
            run.state.summary = specification.summary;
            run.state.continuation = clean(continuation);
            run = await store.propose(run, new Date(Date.now() + 10 * 60_000));
            continuation = taskContinuation(run);
            await engine.promptChoice({ purpose: ASSISTANT_TASK_APPROVAL_PURPOSE, subjectType: 'AssistantTask', subjectId: run.id,
              question: renderTaskProposal(context, specification),
              options: [{ id: `confirm:${run.state.proposalDigest}`, label: taskText(context, 'confirm') }, { id: `cancel:${run.state.proposalDigest}`, label: taskText(context, 'cancel') }],
              recipientWids: [context.message.chatId], eligibleVoterIdentityIds: [actorIdentityId], expiresAt: new Date(run.state.approvalExpiresAt!),
              questionSendOptions: { idempotencyKey: `${run.id}:proposal:${run.revision}` }
            });
            return result(call, 'needs_approval', { summary: specification.summary, taskId: run.id });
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
            if (!prompt || (prompt.stepId ?? prompt.purpose) !== field.field) throw new Error('Approved field does not match this prompt');
            const values = answer.text !== undefined ? [answer.text] : (answer.optionIds ?? []).map((id) => {
              const option = prompt.options.find((candidate) => candidate.id === id);
              if (!option) throw new Error('Unknown option');
              return option.label;
            });
            if (workflowDigest([...values].sort()) !== workflowDigest([...field.values].sort())) throw new Error('Answer differs from the confirmed values; prepare an updated proposal');
            const applied = await engine.answerAssistantWorkflow({ ...answer, owner: owner(answer.step), actor: context.actor });
            if (applied.accepted) {
              continuation.answeredFields = { ...(continuation.answeredFields ?? {}), [`${answer.step}:${field.field}`]: field.values };
              await persist();
            }
            return result(call, 'ok', applied);
          }
          const tool = input.registry.get(call.name);
          if (!taskCallNeedsApproval(context, input.registry, call)) return input.executeTool(call);
          ensureApproved();
          const matches = continuation.specification!.steps.filter((step) => step.tool === call.name && workflowDigest(step.input) === workflowDigest(call.input));
          const step = matches.find((candidate) => !continuation.receipts[candidate.id]) ?? matches.at(-1);
          if (!step) throw new Error('Tool call is outside the confirmed specification');
          const receipt = continuation.receipts[step.id];
          if (receipt?.result) return { ...receipt.result, id: call.id };
          if (receipt) return result(call, 'error', { error: 'The previous attempt has no conclusive receipt. Inspect its flow before retrying; this command will not be repeated automatically.' });
          continuation.receipts[step.id] = { status: 'running' };
          await persist();
          const executed = await engine.withAssistantWorkflow(owner(step.id), () => input.executeApproved(call, { ...context, workflowOperationId: `${run.id}:${step.id}` }));
          continuation.receipts[step.id] = { status: executed.status === 'ok' ? 'completed' : 'uncertain', result: executed };
          await persist();
          return executed;
        } catch (error) { return result(call, 'error', { error: error instanceof Error ? error.message : String(error) }); }
      }
    });
    continuation.history = response.history;
    if (response.kind === 'pending_approval') { await persist(); return response; }
    if (response.kind === 'clarify' || response.kind === 'stopped') run.status = 'awaiting_input';
    else if (response.kind === 'cancelled' || response.kind === 'refusal') run.status = 'cancelled';
    else if (!continuation.specification) run.status = 'completed';
    else {
      ensureApproved();
      const snapshots = await inspect();
      const finished = snapshots.every((snapshot) => snapshot.receipt?.status === 'completed' && !snapshot.inputs.length && !snapshot.pendingHandlers
        && snapshot.sessions.every((session) => session.status === 'COMPLETED'));
      run.status = finished ? 'completed' : 'awaiting_input';
      if (!finished) { await persist(); return { ...response, kind: 'stopped', text: taskText(context, 'paused') }; }
    }
    await persist();
    return response;
  } finally { await store.release(run); }
}

export function registerAssistantTaskApproval(engine: FlowEngine | undefined, resume: (run: WorkflowRunRecord, transport: TransportAdapter) => Promise<void>): void {
  if (typeof engine?.registerPromptHandler !== 'function') return;
  engine.registerWorkflowRunHandler?.('assistant', resume);
  engine.registerPromptHandler(ASSISTANT_TASK_APPROVAL_PURPOSE, async (lock, transport) => {
    if (!lock.subjectId || lock.selectedOptions.length !== 1) return false;
    const [decision, digest] = lock.selectedOptions[0]!.id.split(':');
    if (!digest || (decision !== 'confirm' && decision !== 'cancel')) return false;
    const store = engine.workflowRuns;
    await store.approve(lock.subjectId, lock.voterIdentityId, digest, decision);
    const run = await store.get(lock.subjectId);
    if (!run || run.state.principal.actorIdentityId !== lock.voterIdentityId || run.state.proposalDigest !== digest) return false;
    if (decision === 'confirm' && ['ready', 'running', 'pending'].includes(run.status)) {
      await engine.enqueueWorkflowRun?.(run.id, 30000);
      await resume(run, transport);
    }
    const current = await store.get(run.id);
    if (current?.leaseToken && ['ready', 'running', 'pending'].includes(current.status)) throw new Error('Task execution is already claimed; retry its approval continuation');
    await engine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }, { recoverLocked: true });
}

function result(call: AssistantToolCall, status: AssistantToolResult['status'], content: unknown): AssistantToolResult {
  return { id: call.id, name: call.name, status, content };
}
function taskCallNeedsApproval(context: AssistantToolContext, registry: AssistantToolRegistry, call: AssistantToolCall): boolean {
  const tool = registry.get(call.name);
  if (!tool) return false; // The regular executor returns an unknown-tool error.
  if (call.name === 'command.execute') {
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
    actorIdentityId: requireStableIdentityAddress(context.actor).identityId, scopeId: context.scopeId,
    ...(context.groupId ? { groupId: context.groupId } : {}), ...(context.groupWid ? { groupWid: context.groupWid } : {}),
    ...(context.managementMode ? { managementMode: context.managementMode } : {}), createdAt: new Date().toISOString() };
}
function taskText(context: AssistantToolContext, key: string, values: Record<string, string> = {}): string {
  const name = `official.nl-assistant.task.${key}`;
  if (context.translate) return context.translate(name, values);
  return (assistantMessages[name] ?? name).replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}
function renderTaskProposal(context: AssistantToolContext, specification: Specification): string {
  const fields = specification.steps.flatMap((step) => step.inputs.map((field) => `${field.label}: ${field.values.join(', ')}`));
  return taskText(context, 'proposal', { summary: specification.summary, fields: fields.join('\n') });
}
