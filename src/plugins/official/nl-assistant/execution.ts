import { randomUUID } from 'node:crypto';
import { PollSelectionRule } from '@prisma/client';
import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import { parseCommand } from '../../../adminBot/router/commandParser';
import type { MessageActor } from '../../../platform/identity/messageActor';
import type { AssistantConfig, AssistantDecision, AssistantInteractionSource, AssistantPlane } from '../../../platform/nlAssistant';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult } from '../../../platform/pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { NormalizedMessage } from '../../../platform/transport/transportTypes';

export const ASSISTANT_EXECUTION_CONFIRM_PURPOSE = 'official.nl-assistant.execution.confirm';

const PENDING_EXECUTION_TTL_SECONDS = 10 * 60;
const EXECUTABLE_PLUGIN_SUBCOMMANDS = new Set(['list', 'registry', 'status', 'verify', 'test']);

export interface AssistantExecutionRuntime {
  flowEngine?: FlowEngine | undefined;
  ephemeralStore: PluginEphemeralStore;
  executeCommand?: ((input: PluginCommandExecutionInput) => Promise<PluginCommandExecutionResult>) | undefined;
}

export interface AssistantExecutionInput {
  decision: AssistantDecision;
  renderedText: string;
  config: AssistantConfig;
  plane: AssistantPlane;
  source: AssistantInteractionSource;
  message: NormalizedMessage;
  actor: MessageActor;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  runtime: AssistantExecutionRuntime;
}

export interface AssistantExecutionResolution {
  text: string;
  pluginActions: PluginAction[];
}

interface PendingAssistantExecution {
  id: string;
  plane: AssistantPlane;
  source: AssistantInteractionSource;
  commands: string[];
  chatId: string;
  messageContext: 'private' | 'group';
  actorWid: string;
  actorAliases: string[];
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  createdAt: string;
}

export async function resolveAssistantExecution(input: AssistantExecutionInput): Promise<AssistantExecutionResolution> {
  const auditActions: PluginAction[] = [];
  if (input.decision.kind !== 'proposal' || input.decision.proposedCommands.length === 0) {
    return { text: input.renderedText, pluginActions: auditActions };
  }
  if (!input.config.allowCommandExecution) {
    return { text: input.renderedText, pluginActions: auditActions };
  }

  const eligible = eligibleCommands(input.decision.proposedCommands);
  const rejected = input.decision.proposedCommands
    .map((command) => ({ command, reason: commandExecutionRejection(command) }))
    .filter((row): row is { command: string; reason: string } => Boolean(row.reason));
  auditActions.push({
    type: 'audit.record',
    action: 'assistant.execution.evaluated',
    metadataJson: {
      plane: input.plane,
      source: input.source,
      eligibleCommands: eligible,
      rejectedCommands: rejected
    }
  });

  if (eligible.length === 0) {
    return {
      text: [
        input.renderedText,
        rejected.length > 0
          ? `Execution blocked:\n${rejected.map((row) => `- ${row.command}: ${row.reason}`).join('\n')}`
          : 'No proposed commands are eligible for execution.'
      ].join('\n\n'),
      pluginActions: auditActions
    };
  }
  if (!input.runtime.executeCommand) {
    return {
      text: [input.renderedText, 'Command execution is unavailable in this runtime.'].join('\n\n'),
      pluginActions: auditActions
    };
  }

  const mustConfirm = input.source === 'mention' || input.config.requireConfirmation || input.decision.requiresConfirmation;
  if (mustConfirm) {
    if (typeof input.runtime.flowEngine?.promptChoice !== 'function') {
      return {
        text: [input.renderedText, 'Command execution requires confirmation, but confirmation prompts are unavailable in this runtime.'].join('\n\n'),
        pluginActions: auditActions
      };
    }
    const pending = pendingExecution(input, eligible);
    await input.runtime.ephemeralStore.set(pendingKey(pending.id), pending, PENDING_EXECUTION_TTL_SECONDS);
    await input.runtime.flowEngine.promptChoice({
      purpose: ASSISTANT_EXECUTION_CONFIRM_PURPOSE,
      subjectType: 'AssistantExecution',
      subjectId: pending.id,
      question: confirmationQuestion(eligible),
      options: [
        { id: 'confirm', label: 'Confirm' },
        { id: 'cancel', label: 'Cancel' }
      ],
      recipientWids: [input.message.chatId],
      eligibleVoterWids: pending.actorAliases,
      selectionRule: PollSelectionRule.SINGLE,
      minSelections: 1,
      maxSelections: 1,
      expiresAt: new Date(Date.now() + PENDING_EXECUTION_TTL_SECONDS * 1000)
    });
    return {
      text: [
        input.renderedText,
        `Pending confirmation (${pending.id}). No commands have been executed yet.`
      ].join('\n\n'),
      pluginActions: auditActions
    };
  }

  const results = await executeCommands(input.runtime.executeCommand, input, eligible);
  return {
    text: [input.renderedText, executionSummary(results)].join('\n\n'),
    pluginActions: auditActions
  };
}

export function registerAssistantExecutionPromptHandler(runtime: AssistantExecutionRuntime): void {
  if (typeof runtime.flowEngine?.registerPromptHandler !== 'function') {
    return;
  }
  runtime.flowEngine.registerPromptHandler(ASSISTANT_EXECUTION_CONFIRM_PURPOSE, async (lock, activeTransport) => {
    const pending = lock.subjectId
      ? await runtime.ephemeralStore.get<PendingAssistantExecution>(pendingKey(lock.subjectId))
      : undefined;
    if (!pending) {
      return false;
    }
    await runtime.ephemeralStore.delete(pendingKey(pending.id));
    if (lock.selectedOptions.some((option) => option.id === 'cancel')) {
      await activeTransport.sendText(pending.chatId, 'Assistant command execution cancelled.');
      return true;
    }
    if (!runtime.executeCommand) {
      await activeTransport.sendText(pending.chatId, 'Command execution is unavailable in this runtime.');
      return true;
    }
    if (!pending.actorAliases.includes(lock.voterWid)) {
      await activeTransport.sendText(pending.chatId, 'Assistant command execution was not confirmed by the original requester.');
      return true;
    }
    const results = await executePendingCommands(runtime.executeCommand, pending);
    await activeTransport.sendText(pending.chatId, executionSummary(results));
    return true;
  });
}

function eligibleCommands(commands: string[]): string[] {
  return commands.filter((command) => !commandExecutionRejection(command));
}

function commandExecutionRejection(command: string): string | undefined {
  const parsed = parseCommand(command);
  if (!parsed) {
    return 'command does not parse';
  }
  if (parsed.namespace === 'assistant') {
    return parsed.subcommand === 'status' ? undefined : 'assistant self-configuration and recursive assistant commands are not executable';
  }
  if (['pm', 'om', 'so'].includes(parsed.namespace)) {
    return 'permission, owner, and subowner administration commands are not assistant-executable';
  }
  if (parsed.namespace === 'plugin' && (!parsed.subcommand || !EXECUTABLE_PLUGIN_SUBCOMMANDS.has(parsed.subcommand))) {
    return 'plugin lifecycle, trust, and configuration mutations are not assistant-executable';
  }
  return undefined;
}

function pendingExecution(input: AssistantExecutionInput, commands: string[]): PendingAssistantExecution {
  return {
    id: randomUUID(),
    plane: input.plane,
    source: input.source,
    commands,
    chatId: input.message.chatId,
    messageContext: input.message.context,
    actorWid: input.actor.wid,
    actorAliases: input.actor.aliases.length > 0 ? input.actor.aliases : [input.actor.wid],
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.groupWid ? { groupWid: input.groupWid } : {}),
    ...(input.managementMode ? { managementMode: input.managementMode } : {}),
    createdAt: new Date().toISOString()
  };
}

function confirmationQuestion(commands: string[]): string {
  return [
    'Confirm assistant command execution?',
    ...commands.map((command, index) => `${index + 1}. ${command}`)
  ].join('\n');
}

async function executeCommands(
  executeCommand: NonNullable<AssistantExecutionRuntime['executeCommand']>,
  input: AssistantExecutionInput,
  commands: string[]
): Promise<PluginCommandExecutionResult[]> {
  const results: PluginCommandExecutionResult[] = [];
  for (const [index, command] of commands.entries()) {
    results.push(await executeCommand({
      body: command,
      message: executionMessage(input.message, command, index),
      actor: input.actor,
      scopeId: input.scopeId,
      dispatchResponse: true
    }));
  }
  return results;
}

async function executePendingCommands(
  executeCommand: NonNullable<AssistantExecutionRuntime['executeCommand']>,
  pending: PendingAssistantExecution
): Promise<PluginCommandExecutionResult[]> {
  const results: PluginCommandExecutionResult[] = [];
  const actor: MessageActor = {
    wid: pending.actorWid,
    aliases: pending.actorAliases,
    fromMe: false
  };
  for (const [index, command] of pending.commands.entries()) {
    results.push(await executeCommand({
      body: command,
      message: pendingMessage(pending, command, index),
      actor,
      scopeId: pending.scopeId,
      dispatchResponse: true
    }));
  }
  return results;
}

function executionMessage(message: NormalizedMessage, command: string, index: number): NormalizedMessage {
  return {
    ...message,
    id: `${message.id}:assistant-execution:${index}`,
    body: command,
    type: 'chat',
    hasMedia: false,
    links: [],
    mentionedWids: parseCommand(command)?.mentions ?? []
  };
}

function pendingMessage(pending: PendingAssistantExecution, command: string, index: number): NormalizedMessage {
  return {
    id: `assistant-execution:${pending.id}:${index}`,
    chatId: pending.chatId,
    authorWid: pending.actorWid,
    senderWid: pending.actorWid,
    fromMe: false,
    timestamp: new Date(),
    type: 'chat',
    body: command,
    hasMedia: false,
    links: [],
    mentionedWids: parseCommand(command)?.mentions ?? [],
    context: pending.messageContext
  };
}

function executionSummary(results: PluginCommandExecutionResult[]): string {
  return [
    `Assistant executed ${results.length} command${results.length === 1 ? '' : 's'}.`,
    ...results.map((result) => `- ${result.commandBody}: ${result.handled ? 'handled' : 'not handled'}`)
  ].join('\n');
}

function pendingKey(id: string): string {
  return `assistant-execution:${id}`;
}
