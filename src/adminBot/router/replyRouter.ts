import { parseIncomingMessage } from './commandParser';
import type { CommandRouter } from './commandRouter';
import { dispatchCommandResponse } from './responseDispatcher';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
import type { DecisionPollLock, DecisionPollManager } from '../../platform/decisionPolls/decisionPollManager';
import type { OutboxService } from '../../platform/outbox/outboxService';
import type { BotJobQueue } from '../../platform/jobs/queue';
import { messageWithActor, resolveMessageActor } from '../../platform/identity/messageActor';
import type { PluginManifest } from '../../platform/pluginRuntime/manifest';
import type { PluginActionExecutor } from '../../platform/pluginRuntime/runtime/pluginActionExecutor';

export interface ActiveFlowLookup {
  hasActiveFlow(message: NormalizedMessage): Promise<boolean>;
  handleFlowInput(message: NormalizedMessage, input: string): Promise<void>;
}

export async function routeReplyOrCommand(input: {
  message: NormalizedMessage;
  commandRouter: CommandRouter;
  flowLookup?: ActiveFlowLookup;
  decisionPolls?: DecisionPollManager | undefined;
  onDecisionPollLock?: ((lock: DecisionPollLock) => Promise<unknown> | unknown) | undefined;
  transport: TransportAdapter;
  outbox?: OutboxService | undefined;
  queue?: BotJobQueue | undefined;
  scopeId?: string | undefined;
  pluginActionExecutor?: PluginActionExecutor | undefined;
  pluginManifests?: PluginManifest[] | undefined;
}): Promise<void> {
  const actor = await resolveMessageActor(input.message, input.transport);
  const message = messageWithActor(input.message, actor);

  if (message.quotedMsgId) {
    const decision = await input.decisionPolls?.observeQuotedReply({
      quotedMessageId: message.quotedMsgId,
      voterWid: message.senderWid,
      body: message.body,
      fromMe: message.fromMe,
      transport: input.transport
    });
    if (decision?.handled) {
      if (decision.locked) {
        await input.onDecisionPollLock?.(decision.lock);
      }
      return;
    }
  }

  const hasActiveFlow = (await input.flowLookup?.hasActiveFlow(message)) ?? false;
  const parsed = parseIncomingMessage(message, { hasActiveFlow });

  if (parsed.type === 'flow_input') {
    await input.flowLookup?.handleFlowInput(message, parsed.input);
    return;
  }

  if (parsed.type === 'text') {
    if (message.context === 'private') {
      const decision = await input.decisionPolls?.observePlainReply({
        chatId: message.chatId,
        voterWid: message.senderWid,
        body: parsed.text,
        fromMe: message.fromMe,
        transport: input.transport
      });
      if (decision?.handled) {
        if (decision.locked) {
          await input.onDecisionPollLock?.(decision.lock);
        }
        return;
      }
    }
    return;
  }

  if (parsed.type !== 'command') {
    return;
  }

  const result = await input.commandRouter.route({
    message,
    command: parsed.command,
    transport: input.transport,
    actor,
    scopeId: input.scopeId
  });

  if (result.pluginActions?.length) {
    const pluginId = result.metadata.pluginId;
    const manifest = input.pluginManifests?.find((candidate) => candidate.pluginId === pluginId);
    if (pluginId && manifest && result.scopeId && input.pluginActionExecutor) {
      await input.pluginActionExecutor.executeMany({
        pluginId,
        manifest,
        scopeId: result.scopeId,
        ...(result.groupId ? { groupId: result.groupId } : {}),
        ...(result.groupWid ? { groupWid: result.groupWid } : {}),
        ...(result.managementMode ? { managementMode: result.managementMode } : {}),
        actions: result.pluginActions
      });
    }
  }

  await dispatchCommandResponse({
    message,
    actor,
    metadata: result.metadata,
    response: result.response,
    transport: input.transport,
    outbox: input.outbox,
    queue: input.queue
  });
}
