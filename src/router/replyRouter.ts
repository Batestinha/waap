import { parseIncomingMessage } from './commandParser';
import type { CommandRouter } from './commandRouter';
import { dispatchCommandResponse } from './responseDispatcher';
import type { NormalizedMessage, TransportAdapter } from '../wa/transportTypes';
import type { DecisionPollLock, DecisionPollManager } from '../features/decisionPolls/decisionPollManager';
import type { OutboxService } from '../outbox/outboxService';
import type { BotJobQueue } from '../jobs/queue';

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
}): Promise<void> {
  if (input.message.quotedMsgId) {
    const decision = await input.decisionPolls?.observeQuotedReply({
      quotedMessageId: input.message.quotedMsgId,
      voterWid: input.message.senderWid,
      body: input.message.body,
      fromMe: input.message.fromMe,
      transport: input.transport
    });
    if (decision?.handled) {
      if (decision.locked) {
        await input.onDecisionPollLock?.(decision.lock);
      }
      return;
    }
  }

  const hasActiveFlow = (await input.flowLookup?.hasActiveFlow(input.message)) ?? false;
  const parsed = parseIncomingMessage(input.message, { hasActiveFlow });

  if (parsed.type === 'flow_input') {
    await input.flowLookup?.handleFlowInput(input.message, parsed.input);
    return;
  }

  if (parsed.type === 'text') {
    if (input.message.context === 'private') {
      const decision = await input.decisionPolls?.observePlainReply({
        chatId: input.message.chatId,
        voterWid: input.message.senderWid,
        body: parsed.text,
        fromMe: input.message.fromMe,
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
    message: input.message,
    command: parsed.command,
    transport: input.transport,
    scopeId: input.scopeId
  });

  await dispatchCommandResponse({
    message: input.message,
    metadata: result.metadata,
    response: result.response,
    transport: input.transport,
    outbox: input.outbox,
    queue: input.queue
  });
}
