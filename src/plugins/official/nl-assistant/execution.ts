import { randomUUID } from 'node:crypto';
import { PollSelectionRule } from '@prisma/client';
import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import { requireStableIdentityAddress, type MessageActor } from '../../../platform/identity/messageActor';
import type {
  AssistantConfig,
  AssistantChatSurface,
  AssistantInvocationKind,
  AssistantThreadRole,
  AssistantPlane,
  AssistantTool,
  AssistantToolCall,
  AssistantToolContext,
  AssistantToolRegistry,
  AssistantToolResult
} from '../../../platform/nlAssistant';
import { isAssistantCancellation, throwIfAborted } from '../../../platform/nlAssistant';
import type { PluginCommandExecutionResult } from '../../../platform/pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import { requiredQuotePolicy, type NormalizedMessage, type SendTextOptions } from '../../../platform/transport/transportTypes';

export const ASSISTANT_TOOL_APPROVAL_PURPOSE = 'official.nl-assistant.tool.confirm';

const PENDING_TOOL_TTL_SECONDS = 10 * 60;

export interface AssistantToolExecutionRuntime {
  flowEngine?: FlowEngine | undefined;
  ephemeralStore: PluginEphemeralStore;
  toolRegistry: AssistantToolRegistry;
}

export interface AssistantToolExecutionInput {
  /** Set only by the durable task executor after checking the saved approval. */
  approvedWorkflow?: boolean | undefined;
  call: AssistantToolCall;
  config: AssistantConfig;
  plane: AssistantPlane;
  invocation: AssistantInvocationKind;
  chatSurface: AssistantChatSurface;
  threadRole: AssistantThreadRole;
  message: NormalizedMessage;
  actor: MessageActor;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  toolContext: AssistantToolContext;
  runtime: AssistantToolExecutionRuntime;
  signal?: AbortSignal | undefined;
}

export interface AssistantToolApprovalRuntime {
  flowEngine?: FlowEngine | undefined;
  ephemeralStore: PluginEphemeralStore;
  toolRegistry(): AssistantToolRegistry;
  createToolContext(pending: PendingAssistantToolExecution): Promise<AssistantToolContext>;
  executePluginActions?(input: {
    tool: AssistantTool;
    pending: PendingAssistantToolExecution;
    toolContext: AssistantToolContext;
    actions: PluginAction[];
    signal?: AbortSignal | undefined;
  }): Promise<void>;
}

export interface PendingAssistantToolExecution {
  botIdentityId?: string | undefined;
  id: string;
  plane: AssistantPlane;
  invocation: AssistantInvocationKind;
  chatSurface: AssistantChatSurface;
  threadRole: AssistantThreadRole;
  calls: AssistantToolCall[];
  chatId: string;
  message: NormalizedMessage;
  actorIdentityId: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  createdAt: string;
  /** Bounded conversational evidence only; permissions and capabilities are rechecked on recovery. */
  conversationContext?: Pick<import('../../../platform/nlAssistant/context').AssistantContext,
    'conversation' | 'ambientConversation'> | undefined;
}

export async function executeAssistantToolCall(input: AssistantToolExecutionInput): Promise<{
  result: AssistantToolResult;
  pluginActions: PluginAction[];
}> {
  throwIfAborted(input.signal);
  const tool = input.runtime.toolRegistry.get(input.call.name);
  if (!tool) {
    return {
      result: {
        id: input.call.id,
        name: input.call.name,
        status: 'error',
        content: { error: `Unknown assistant tool: ${input.call.name}` }
      },
      pluginActions: []
    };
  }

  const parsed = tool.inputSchema.safeParse(input.call.input);
  throwIfAborted(input.signal);
  if (!parsed.success) {
    return {
      result: {
        id: input.call.id,
        name: input.call.name,
        status: 'error',
        content: { error: `Invalid tool input: ${parsed.error.message}` }
      },
      pluginActions: []
    };
  }

  const permission = await permissionForTool(input.toolContext, tool);
  throwIfAborted(input.signal);
  if (!permission.allowed) {
    return {
      result: {
        id: input.call.id,
        name: input.call.name,
        status: 'denied',
        content: {
          error: 'Tool permission denied.',
          reasons: permission.reasons
        }
      },
      pluginActions: [{
        type: 'audit.record',
        action: 'assistant.tool.denied',
        targetJson: {
          tool: input.call.name,
          scopeId: input.scopeId,
          actorWid: input.actor.wid
        },
        metadataJson: {
          reasons: permission.reasons
        }
      }]
    };
  }

  if (await requiresApproval(input, tool, parsed.data)) {
    const pending = pendingToolExecution(input);
    await input.runtime.ephemeralStore.set(pendingKey(pending.id), pending, PENDING_TOOL_TTL_SECONDS);
    await indexPendingToolExecution(input.runtime.ephemeralStore, pending);
    if (!input.runtime.flowEngine || typeof input.runtime.flowEngine.promptChoice !== 'function') {
      return {
        result: {
          id: input.call.id,
          name: input.call.name,
          status: 'error',
          content: { error: 'Tool approval is required, but confirmation prompts are unavailable in this runtime.' }
        },
        pluginActions: []
      };
    }
    try {
      throwIfAborted(input.signal);
      await input.runtime.flowEngine.promptChoice({
        purpose: ASSISTANT_TOOL_APPROVAL_PURPOSE,
        subjectType: 'AssistantToolExecution',
        subjectId: pending.id,
        question: confirmationQuestion(input.toolContext, [input.call]),
        options: [
          { id: 'confirm', label: translate(input.toolContext, 'official.nl-assistant.approval.confirm', {}, 'Confirm') },
          { id: 'cancel', label: translate(input.toolContext, 'official.nl-assistant.approval.cancel', {}, 'Cancel') }
        ],
        recipientWids: [input.message.chatId],
        eligibleVoterIdentityIds: [pending.actorIdentityId],
        selectionRule: PollSelectionRule.SINGLE,
        minSelections: 1,
        maxSelections: 1,
        expiresAt: new Date(Date.now() + PENDING_TOOL_TTL_SECONDS * 1000),
        ...(input.toolContext.translate ? { t: input.toolContext.translate } : {})
      });
    } catch (error) {
      if (isAssistantCancellation(error)) {
        await input.runtime.ephemeralStore.delete(pendingKey(pending.id));
        await clearPendingToolExecutionIndexes(input.runtime.ephemeralStore, pending);
      }
      throw error;
    }
    return {
      result: {
        id: input.call.id,
        name: input.call.name,
        status: 'needs_approval',
        content: {
          pendingId: pending.id,
          summary: translate(input.toolContext, 'official.nl-assistant.approval.needsConfirmation', {
            tool: input.call.name
          }, `${input.call.name} requires confirmation.`)
        }
      },
      pluginActions: [{
        type: 'audit.record',
        action: 'assistant.tool.approval_requested',
        targetJson: {
          pendingId: pending.id,
          tool: input.call.name,
          scopeId: input.scopeId,
          actorWid: input.actor.wid
        }
      }]
    };
  }

  return executeApprovedTool(tool, input.toolContext, input.call, parsed.data, input.signal);
}

export function registerAssistantToolApprovalPromptHandler(runtime: AssistantToolApprovalRuntime): void {
  if (typeof runtime.flowEngine?.registerPromptHandler !== 'function') {
    return;
  }
  runtime.flowEngine.registerPromptHandler(ASSISTANT_TOOL_APPROVAL_PURPOSE, async (lock, activeTransport) => {
    const pending = lock.subjectId
      ? await readPendingToolExecution(runtime.ephemeralStore, lock.subjectId)
      : undefined;
    if (!pending) {
      return false;
    }
    await runtime.ephemeralStore.delete(pendingKey(pending.id));
    await clearPendingToolExecutionIndexes(runtime.ephemeralStore, pending);
    const toolContext = await runtime.createToolContext(pending);
    if (lock.selectedOptions.some((option) => option.id === 'cancel')) {
      await activeTransport.sendText(
        pending.chatId,
        translate(toolContext, 'official.nl-assistant.approval.cancelled', {}, 'Assistant tool execution cancelled.'),
        assistantToolPendingQuoteOptions(pending)
      );
      return true;
    }
    if (pending.actorIdentityId !== lock.voterIdentityId) {
      await activeTransport.sendText(
        pending.chatId,
        translate(
          toolContext,
          'official.nl-assistant.approval.wrongRequester',
          {},
          'Assistant tool execution was not confirmed by the original requester.'
        ),
        assistantToolPendingQuoteOptions(pending)
      );
      return true;
    }

    const registry = runtime.toolRegistry();
    const results: AssistantToolResult[] = [];
    const pluginActions: PluginAction[] = [];
    for (const call of pending.calls) {
      const tool = registry.get(call.name);
      if (!tool) {
        results.push({
          id: call.id,
          name: call.name,
          status: 'error',
          content: { error: `Unknown assistant tool: ${call.name}` }
        });
        continue;
      }
      const parsed = tool.inputSchema.safeParse(call.input);
      if (!parsed.success) {
        results.push({
          id: call.id,
          name: call.name,
          status: 'error',
          content: { error: `Invalid tool input: ${parsed.error.message}` }
        });
        continue;
      }
      const currentPermission = await permissionForTool(toolContext, tool);
      if (!currentPermission.allowed || !toolContext.context.caller.permission.allowed) {
        results.push({ id: call.id, name: call.name, status: 'denied', content: { error: 'Permission changed before confirmation.' } });
        continue;
      }
      const executed = await executeApprovedTool(tool, toolContext, call, parsed.data, toolContext.signal);
      results.push(executed.result);
      if (executed.pluginActions.length > 0) {
        if (runtime.executePluginActions) {
          await runtime.executePluginActions({
            tool,
            pending,
            toolContext,
            actions: executed.pluginActions,
            ...(toolContext.signal ? { signal: toolContext.signal } : {})
          });
        } else {
          results.push({
            id: `${call.id}:plugin-actions`,
            name: call.name,
            status: 'error',
            content: { error: 'Approved tool returned plugin actions, but no plugin action executor is available.' }
          });
        }
      }
      pluginActions.push(...executed.pluginActions);
    }

    await activeTransport.sendText(pending.chatId, approvalExecutionSummary(toolContext, results), assistantToolPendingQuoteOptions(pending));
    for (const action of pluginActions) {
      if (action.type === 'audit.record') {
        await toolContext.ephemeralStore.set(
          `assistant-tool-audit:${pending.id}:${randomUUID()}`,
          action,
          60
        ).catch(() => undefined);
      }
    }
    return true;
  });
}

async function executeApprovedTool(
  tool: AssistantTool,
  context: AssistantToolContext,
  call: AssistantToolCall,
  parsedInput: unknown,
  signal?: AbortSignal | undefined
): Promise<{ result: AssistantToolResult; pluginActions: PluginAction[] }> {
  try {
    throwIfAborted(signal);
    const output = await tool.run(context, parsedInput);
    throwIfAborted(signal);
    const parsedOutput = tool.outputSchema.safeParse(output.content);
    const commandOutcome = parsedOutput.success && call.name === 'command.execute'
      ? (parsedOutput.data as { outcome?: unknown }).outcome : undefined;
    const status = !parsedOutput.success || commandOutcome === 'failed' || commandOutcome === 'unhandled'
      ? 'error' as const : commandOutcome === 'denied' ? 'denied' as const : 'ok' as const;
    return {
      result: {
        id: call.id,
        name: call.name,
        status,
        content: parsedOutput.success
          ? parsedOutput.data
          : { error: `Tool returned invalid output: ${parsedOutput.error.message}` }
      },
      pluginActions: [
        ...(output.pluginActions ?? []),
        {
          type: 'audit.record',
          action: 'assistant.tool.executed',
          targetJson: {
            tool: call.name
          },
          metadataJson: {
            status: parsedOutput.success ? status : 'invalid-output'
          }
        }
      ]
    };
  } catch (error) {
    if (isAssistantCancellation(error)) {
      throw error;
    }
    return {
      result: {
        id: call.id,
        name: call.name,
        status: 'error',
        content: { error: error instanceof Error ? error.message : String(error) }
      },
      pluginActions: [{
        type: 'audit.record',
        action: 'assistant.tool.failed',
        targetJson: {
          tool: call.name
        },
        metadataJson: {
          error: error instanceof Error ? error.message : String(error)
        }
      }]
    };
  }
}

export async function cancelPendingAssistantToolApprovals(input: {
  ephemeralStore: PluginEphemeralStore;
  flowEngine?: FlowEngine | undefined;
  chatId: string;
  actorIdentityId: string;
}): Promise<number> {
  const indexKey = pendingIndexKey(input.chatId, input.actorIdentityId);
  const pendingIds = new Set(await input.ephemeralStore.get<string[]>(indexKey) ?? []);
  await input.ephemeralStore.delete(indexKey);

  let cancelled = 0;
  const taskRuns = await input.flowEngine?.workflowRuns?.list({ actorIdentityId: input.actorIdentityId, chatId: input.chatId }) ?? [];
  for (const run of taskRuns) {
    if (run.state.kind === 'assistant' && await input.flowEngine!.workflowRuns.cancel(run.id, input.actorIdentityId)) {
      cancelled += 1;
      await input.flowEngine!.cancelAssistantWorkflow(run.id, input.actorIdentityId);
    }
  }
  for (const pendingId of pendingIds) {
    const pending = await readPendingToolExecution(input.ephemeralStore, pendingId);
    if (pending) {
      await input.ephemeralStore.delete(pendingKey(pendingId));
      await clearPendingToolExecutionIndexes(input.ephemeralStore, pending);
      cancelled += 1;
    }
    if (input.flowEngine && typeof input.flowEngine.cancelPromptBySubject === 'function') {
      cancelled += await input.flowEngine.cancelPromptBySubject({
        purpose: ASSISTANT_TOOL_APPROVAL_PURPOSE,
        subjectId: pendingId
      });
    }
  }
  return cancelled;
}

async function permissionForTool(
  context: AssistantToolContext,
  tool: AssistantTool
): Promise<{ allowed: boolean; reasons: string[] }> {
  if (tool.descriptor.pluginId && context.catalog) {
    try {
      const enabled = await context.catalog.enabledFor(tool.descriptor.pluginId, context.scopeId);
      if (!enabled) {
        return {
          allowed: false,
          reasons: [`Plugin ${tool.descriptor.pluginId} is not enabled for this scope.`]
        };
      }
    } catch {
      return {
        allowed: false,
        reasons: [`Plugin ${tool.descriptor.pluginId} enablement could not be verified.`]
      };
    }
  }
  if (!tool.descriptor.permission) {
    return { allowed: true, reasons: ['Tool declares no standalone permission.'] };
  }
  return context.explainPermission?.({
    actorIdentityId: requireStableIdentityAddress(context.actor).identityId,
    action: tool.descriptor.permission,
    scopeId: context.scopeId,
    ...(tool.descriptor.pluginId ? { pluginId: tool.descriptor.pluginId } : {}),
    ...(context.groupId ? { groupId: context.groupId } : {})
  }) ?? {
    allowed: false,
    reasons: ['Permission explanation is unavailable.']
  };
}

async function requiresApproval(
  input: AssistantToolExecutionInput,
  tool: AssistantTool,
  parsedInput: unknown
): Promise<boolean> {
  if (input.approvedWorkflow) return false;
  if (tool.requiresApproval) {
    return tool.requiresApproval(input.toolContext, parsedInput);
  }
  if (tool.descriptor.approval === 'always') {
    return true;
  }
  if (tool.descriptor.approval === 'never') {
    return false;
  }
  return input.invocation === 'mention' ||
    input.config.requireConfirmation ||
    tool.descriptor.dangerous ||
    tool.descriptor.mutation === 'durable';
}

function pendingToolExecution(input: AssistantToolExecutionInput): PendingAssistantToolExecution {
  const actorAddress = requireStableIdentityAddress(input.actor);
  return {
    id: randomUUID(),
    plane: input.plane,
    invocation: input.invocation,
    chatSurface: input.chatSurface,
    threadRole: input.threadRole,
    calls: [input.call],
    chatId: input.message.chatId,
    message: input.message,
    actorIdentityId: actorAddress.identityId,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.groupWid ? { groupWid: input.groupWid } : {}),
    ...(input.managementMode ? { managementMode: input.managementMode } : {}),
    createdAt: new Date().toISOString()
  };
}

function confirmationQuestion(context: AssistantToolContext, calls: AssistantToolCall[]): string {
  const callLines = calls.map((call, index) => `${index + 1}. ${call.name} ${JSON.stringify(call.input)}`).join('\n');
  return translate(context, 'official.nl-assistant.approval.question', {
    calls: callLines
  }, [
    'Confirm assistant tool execution?',
    callLines
  ].join('\n'));
}

function approvalExecutionSummary(context: AssistantToolContext, results: AssistantToolResult[]): string {
  const header = translate(context, 'official.nl-assistant.approval.executed', {
    count: String(results.length)
  }, `Assistant executed ${results.length} approved tool${results.length === 1 ? '' : 's'}.`);
  const resultLines = results.map((result) => {
    const content = toolResultText(result).trim();
    return translate(context, 'official.nl-assistant.approval.resultLine', {
      tool: result.name,
      status: result.status,
      content
    }, `- ${result.name}: ${result.status}${toolResultText(result)}`);
  }).join('\n');
  return translate(context, 'official.nl-assistant.approval.summary', {
    header,
    results: resultLines
  }, [
    header,
    resultLines
  ].join('\n'));
}

function toolResultText(result: AssistantToolResult): string {
  if (!result.content || typeof result.content !== 'object' || Array.isArray(result.content)) {
    return '';
  }
  const record = result.content as Record<string, unknown>;
  if (typeof record.responseText === 'string') {
    return ` - ${record.responseText}`;
  }
  if (typeof record.text === 'string') {
    return ` - ${record.text}`;
  }
  return '';
}

function translate(
  context: AssistantToolContext,
  key: string,
  params: Record<string, string | number | boolean | Date | null | undefined>,
  fallback: string
): string {
  return context.translate?.(key, params) ?? fallback;
}

function assistantToolPendingQuoteOptions(pending: PendingAssistantToolExecution): SendTextOptions | undefined {
  if (!pending.message.id) {
    return undefined;
  }
  if (pending.message.context === 'group' && pending.chatId === pending.message.chatId) {
    return {
      quotePolicy: requiredQuotePolicy(pending.message.id, pending.message.chatId, 'assistant-tool-status'),
      quotedMessageId: pending.message.id
    };
  }
  return { quotedMessageId: pending.message.id };
}

function pendingKey(id: string): string {
  return `assistant-tool-execution:${id}`;
}

async function readPendingToolExecution(
  store: PluginEphemeralStore,
  id: string
): Promise<PendingAssistantToolExecution | undefined> {
  const value = await store.get<unknown>(pendingKey(id));
  if (isPendingToolExecution(value)) {
    return value;
  }
  if (value !== undefined) {
    await store.delete(pendingKey(id));
  }
  return undefined;
}

function isPendingToolExecution(value: unknown): value is PendingAssistantToolExecution {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && Boolean(record.id.trim())
    && typeof record.actorIdentityId === 'string' && Boolean(record.actorIdentityId.trim())
    && typeof record.chatId === 'string' && Boolean(record.chatId.trim())
    && typeof record.scopeId === 'string' && Boolean(record.scopeId.trim())
    && Array.isArray(record.calls)
    && !('actorWid' in record)
    && !('actorAliases' in record)
    && !('actorIdentityAddress' in record);
}

async function indexPendingToolExecution(
  store: PluginEphemeralStore,
  pending: PendingAssistantToolExecution
): Promise<void> {
  const key = pendingIndexKey(pending.chatId, pending.actorIdentityId);
  const existing = await store.get<string[]>(key) ?? [];
  await store.set(key, [...new Set([...existing, pending.id])], PENDING_TOOL_TTL_SECONDS);
}

async function clearPendingToolExecutionIndexes(
  store: PluginEphemeralStore,
  pending: PendingAssistantToolExecution
): Promise<void> {
  const key = pendingIndexKey(pending.chatId, pending.actorIdentityId);
  const existing = await store.get<string[]>(key) ?? [];
  const next = existing.filter((id) => id !== pending.id);
  if (next.length > 0) {
    await store.set(key, next, PENDING_TOOL_TTL_SECONDS);
  } else {
    await store.delete(key);
  }
}

function pendingIndexKey(chatId: string, actorIdentityId: string): string {
  return `assistant-tool-execution-index:${chatId}:${actorIdentityId}`;
}
