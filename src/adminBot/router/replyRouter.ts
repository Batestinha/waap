import { liveInput } from '../../platform/whatsapp/editedInput';
import { OutboxDeliveryClass } from '@prisma/client';
import { parseIncomingMessage } from './commandParser';
import type { CommandRouter, DelegatedCommand } from './commandRouter';
import type { ParsedCommand } from './commandParser';
import { dispatchCommandResponse } from './responseDispatcher';
import { commandConversationExecution } from './commandConversation';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
import type { FlowPromptLock } from '../flows/flowEngine';
import type { OutboxService } from '../../platform/outbox/outboxService';
import type { BotJobQueue } from '../../platform/jobs/queue';
import {
  messageWithActor,
  requireStableIdentityAddress,
  type MessageActor
} from '../../platform/identity/messageActor';
import type { PluginManifest } from '../../platform/pluginRuntime/manifest';
import type { PluginActionExecutor } from '../../platform/pluginRuntime/runtime/pluginActionExecutor';
import type { TranslateFn } from '../../platform/i18n';
import type { PrivateManagedTargetFlow } from './privateManagedTargetFlow';
import { isStructuredFlowReply } from '../flows/nativeFlowPrompt';
import { isAttachmentMessage } from './incomingInteractionRouter';

export interface ActiveFlowLookup {
  hasActiveFlow(message: NormalizedMessage, context?: FlowLookupContext | undefined): Promise<boolean>;
  handleFlowInput(
    message: NormalizedMessage,
    input: string,
    context?: FlowLookupContext | undefined
  ): Promise<void>;
  observeNativeReply?(message: NormalizedMessage, transport: TransportAdapter): ReturnType<ActiveFlowLookup['observeQuotedReply']>;
  observeQuotedReply(input: {
    quotedMessageId: string;
    voterWid: string;
    body: string;
    incoming?: NormalizedMessage | undefined;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
  }): Promise<{ handled: false } | { handled: true; locked: false } | { handled: true; locked: true; lock: FlowPromptLock }>;
  observePlainReply(input: {
    chatId: string;
    voterWid: string;
    body: string;
    incoming?: NormalizedMessage | undefined;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
    promptsCreatedBefore?: Date | undefined;
  }): Promise<{ handled: false } | { handled: true; locked: false } | { handled: true; locked: true; lock: FlowPromptLock }>;
  dispatchPromptLock(lock: FlowPromptLock, transport: TransportAdapter): Promise<boolean>;
}

export interface FlowLookupContext {
  actor?: MessageActor | undefined;
  t?: TranslateFn | undefined;
}

export async function routeReplyOrCommand(input: {
  message: NormalizedMessage;
  actor?: MessageActor | undefined;
  commandRouter: CommandRouter;
  flowLookup?: ActiveFlowLookup;
  transport: TransportAdapter;
  outbox?: OutboxService | undefined;
  queue?: BotJobQueue | undefined;
  unitId?: string | undefined;
  signal?: AbortSignal | undefined;
  pluginActionExecutor?: PluginActionExecutor | undefined;
  pluginManifests?: PluginManifest[] | undefined;
  flowTranslator?: ((input: {
    message: NormalizedMessage;
    actor: MessageActor;
  }) => Promise<TranslateFn>) | undefined;
  textFallback?: ((input: {
    message: NormalizedMessage;
    actor: MessageActor;
    text: string;
  }) => Promise<boolean>) | undefined;
  privateManagedTargetFlow?: Pick<PrivateManagedTargetFlow, 'start'> | undefined;
  answerContinuation?: ((text: string, identity: string, privateChat: string, receivedAt: Date, messageAt: Date) => Promise<boolean>) | undefined;
  /** Whether another of the operator's bots manages this group and answers its commands. */
  routeGroupCommand?: ((message: NormalizedMessage, command: ParsedCommand, run: (unitId: string) => Promise<void>) => Promise<boolean>) | undefined;
  leaveCommandToAnotherBot?: ((message: NormalizedMessage, command: ParsedCommand) => Promise<boolean>) | undefined;
  /** When the platform received the message, before plugins handled it. */
  receivedAt?: Date | undefined;
}): Promise<void> {
  const tracked = liveInput.getStore();
  const correction = Boolean(tracked?.previous);
  const actor = input.actor ?? await input.commandRouter.resolveActor(input.message, input.transport);
  const message = messageWithActor(input.message, actor);
  // The plugin event dispatcher has already offered attachments to media consumers.
  // Captions and quoted documents must not become menu answers or commands here.
  if (isAttachmentMessage(message)) return;
  let flowReplyTranslator: Promise<TranslateFn | undefined> | undefined;
  const resolveFlowReplyTranslator = () => {
    flowReplyTranslator ??= input.flowTranslator?.({ message, actor }) ?? Promise.resolve(undefined);
    return flowReplyTranslator;
  };

  if (isStructuredFlowReply(message)) {
    const prompt = await input.flowLookup?.observeNativeReply?.(message, input.transport);
    if (prompt?.handled && prompt.locked) await input.flowLookup?.dispatchPromptLock(prompt.lock, input.transport);
    return;
  }
  if (!correction && !message.fromMe && message.context === 'private' && !message.replyTo && !message.isHistoryMessage
    && !message.isEditedAfterReceivedAsHistory && !message.isForwarded && (message.type === 'chat' || message.type === 'text')
    && await input.answerContinuation?.(message.body, actor.identityAddress.identityId, message.chatId, input.receivedAt ?? new Date(), message.timestamp)) return;
  if (!correction && message.replyTo) {
    const t = await resolveFlowReplyTranslator();
    const prompt = await input.flowLookup?.observeQuotedReply({
      quotedMessageId: message.replyTo.messageId,
      voterWid: message.senderWid,
      body: message.body,
      incoming: message,
      fromMe: message.fromMe,
      transport: input.transport,
      ...(t ? { t } : {})
    });
    if (prompt?.handled) {
      if (prompt.locked) {
        await input.flowLookup?.dispatchPromptLock(prompt.lock, input.transport);
      }
      return;
    }
  }

  const hasActiveFlow = (await input.flowLookup?.hasActiveFlow(message, { actor })) ?? false;
  if (correction && hasActiveFlow) return;
  const parsed = parseIncomingMessage(message, { hasActiveFlow });

  if (parsed.type === 'flow_input') {
    const t = await resolveFlowReplyTranslator();
    await input.flowLookup?.handleFlowInput(message, parsed.input, { actor, ...(t ? { t } : {}) });
    return;
  }

  if (parsed.type === 'text') {
    if (message.context === 'private') {
      const t = await resolveFlowReplyTranslator();
      const prompt = await input.flowLookup?.observePlainReply({
        chatId: message.chatId,
        voterWid: message.senderWid,
        body: parsed.text,
        incoming: message,
        fromMe: message.fromMe,
        transport: input.transport,
        // Interaction routing already matched this text against the prompts open when it arrived. A prompt created
        // since (by an assistant run asking a question, say) is not one this text answers.
        ...(input.receivedAt ? { promptsCreatedBefore: input.receivedAt } : {}),
        ...(t ? { t } : {})
      });
      if (prompt?.handled) {
        if (prompt.locked) {
          await input.flowLookup?.dispatchPromptLock(prompt.lock, input.transport);
        }
        return;
      }
    }
    if (tracked) tracked.route = 'unused';
    if (parsed.text.startsWith('/')) {
      return;
    }
    if (await input.textFallback?.({ message, actor, text: parsed.text })) {
      if (tracked) tracked.route = 'assistant';
      return;
    }
    return;
  }

  if (parsed.type !== 'command') {
    return;
  }

  const command = parsed.command;
  if (tracked) {
    tracked.route = 'command';
    tracked.namespace = command.namespace;
  }
  const run = async (unitId?: string) => {
    const result = await executeParsedCommand({
      message,
      command: command,
      actor,
      commandRouter: input.commandRouter,
      transport: input.transport,
      outbox: input.outbox,
      queue: input.queue,
      ...(unitId ? { unitId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.pluginActionExecutor ? { pluginActionExecutor: input.pluginActionExecutor } : {}),
      ...(input.pluginManifests ? { pluginManifests: input.pluginManifests } : {})
    });
    if (tracked && result.outcome === 'unhandled') tracked.route = 'unused';
    if (result.privateManagedTargetSelection) {
      if (!input.privateManagedTargetFlow) {
        throw new Error('Private managed target selection flow is not configured.');
      }
      const t = await resolveFlowReplyTranslator();
      if (!t) {
        throw new Error('Private managed target selection translator is not configured.');
      }
      await input.privateManagedTargetFlow.start({
        message,
        actor,
        command: command,
        selection: result.privateManagedTargetSelection,
        t
      });
    }
  };
  if (message.context === 'group') {
    if (await input.routeGroupCommand?.(message, command, run)) return;
    if (await input.leaveCommandToAnotherBot?.(message, command)) return;
  }
  await run(input.unitId);
}

export async function executeParsedCommand(input: {
  message: NormalizedMessage;
  command: ParsedCommand;
  commandRouter: CommandRouter;
  transport: TransportAdapter;
  actor?: MessageActor | undefined;
  outbox?: OutboxService | undefined;
  queue?: BotJobQueue | undefined;
  unitId?: string | undefined;
  privateManagedTargetId?: string | undefined;
  signal?: AbortSignal | undefined;
  pluginActionExecutor?: PluginActionExecutor | undefined;
  pluginManifests?: PluginManifest[] | undefined;
  dispatchResponse?: boolean | undefined;
  /** Replayed group requests can produce a response in that group only. */
  recoveredGroupDuty?: true | undefined;
  delegated?: DelegatedCommand | undefined;
}) {
  const result = await input.commandRouter.route({
    message: input.message,
    command: input.command,
    transport: input.transport,
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.unitId ? { unitId: input.unitId } : {}),
    ...(input.privateManagedTargetId ? { privateManagedTargetId: input.privateManagedTargetId } : {}),
    ...(input.signal ? { signal: input.signal } : {})
  }, input.delegated);

  if (input.recoveredGroupDuty && (result.outcome === 'failed' || result.pluginActions?.length
    || result.privateManagedTargetSelection || !groupOnlyResponse(result.response, input.message.chatId))) {
    throw new Error('The recovered group command did not produce a confirmed group response.');
  }

  if (result.pluginActions?.length) {
    const pluginId = result.metadata.pluginId;
    const manifest = input.pluginManifests?.find((candidate) => candidate.pluginId === pluginId);
    if (pluginId && manifest && result.unitId && input.pluginActionExecutor) {
      const executeActions = () => input.pluginActionExecutor!.executeMany({
        pluginId,
        manifest,
        unitId: result.unitId!,
        ...(input.actor
          ? { actorIdentityId: requireStableIdentityAddress(input.actor).identityId }
          : {}),
        ...(result.groupId ? { groupId: result.groupId } : {}),
        ...(result.groupWid ? { groupWid: result.groupWid } : {}),
        ...(result.managementMode ? { managementMode: result.managementMode } : {}),
        deliveryClass: OutboxDeliveryClass.INTERACTIVE,
        sourceMessage: input.message,
        ...(input.delegated ? { sourceMessageId: input.delegated.sourceMessageId } : {}),
        actions: result.pluginActions!,
        ...(input.signal ? { signal: input.signal } : {})
      });
      await (result.commandConversation ? commandConversationExecution.run(result.commandConversation, executeActions) : executeActions());
    }
  }

  if (input.dispatchResponse !== false) {
    await dispatchCommandResponse({
      message: input.message,
      actor: input.actor,
      metadata: result.metadata,
      ...(result.commandConversation ? { commandConversation: result.commandConversation } : {}),
      response: result.response,
      ...(input.message.archive?.mutation?.kind === 'edit' && input.message.archive.sourceEventId
        ? { dedupeKeyPrefix: 'command-edit:' + input.message.archive.sourceEventId } : {}),
      transport: input.transport,
      outbox: input.outbox,
      queue: input.queue,
      ...(result.groupWid ? { privateDeliveryFallbackChatId: result.groupWid } : {}),
      ...(input.delegated ? { sourceMessageId: input.delegated.sourceMessageId } : {})
    });
  }

  return result;
}

function groupOnlyResponse(response: Awaited<ReturnType<typeof executeParsedCommand>>['response'], chatId: string): boolean {
  if (!response || response.kind === 'none') return true;
  if (response.kind === 'multi') return response.responses.every(reply => groupOnlyResponse(reply, chatId));
  return (!response.chatId || response.chatId === chatId) && (!response.audience || response.audience === 'invoking_chat');
}

export function commandResponseText(response: Awaited<ReturnType<typeof executeParsedCommand>>['response']): string | undefined {
  if (!response || response.kind === 'none') {
    return undefined;
  }
  if (response.kind === 'text') {
    return typeof response.text === 'string' ? response.text : undefined;
  }
  return response.responses
    .map(commandResponseText)
    .filter((line): line is string => Boolean(line))
    .join('\n');
}
