import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Prisma, type CommandConversation, type PrismaClient } from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import { requiredQuotePolicy, type TransportAdapter } from '../../platform/transport/transportTypes';
import type { TranslateFn } from '../../platform/i18n';
import {
  commandInteractionPolicySchema, interactionNeedsPrivateChat,
  type CommandAudience, type CommandConversationContext
} from '../../../packages/plugin-sdk/src/command-interaction';

export const commandConversationExecution = new AsyncLocalStorage<CommandConversationContext>();

export function commandConversationId(runtimeBindingId: string, sourceKey: string): string {
  return createHash('sha256').update(JSON.stringify([runtimeBindingId, sourceKey])).digest('hex');
}

export function conversationAudienceChat(context: CommandConversationContext, audience: CommandAudience): string {
  if (audience === 'requester') return context.requesterChatId;
  if (audience === 'invoking_chat') return context.originChatId;
  if (!context.targetGroupWid?.endsWith('@g.us')) throw new Error('This interaction requires an authorized target group.');
  return context.targetGroupWid;
}

/** Owns the budget across child flows, standalone prompts, retries and recovery. */
export class CommandConversationService {
  constructor(private readonly db: PrismaClient = prisma) {}

  async classify(context: CommandConversationContext): Promise<void> {
    await this.ensure(context);
    const row = await this.db.commandConversation.findUniqueOrThrow({ where: { id: context.id } });
    const stored = commandInteractionPolicySchema.parse(row.policyJson);
    // PostgreSQL JSONB can reorder keys; compare values to avoid no-op writes.
    if (stored.kind !== context.policy.kind || stored.conversationAudience !== context.policy.conversationAudience
      || stored.resultAudience !== context.policy.resultAudience) {
      await this.db.commandConversation.update({ where: { id: context.id }, data: { policyJson: context.policy } });
    }
  }

  async ensure(context: CommandConversationContext): Promise<void> {
    commandInteractionPolicySchema.parse(context.policy);
    // Empty update deliberately avoids revision/timestamp churn on retries.
    const row = await this.db.commandConversation.upsert({ where: { id: context.id }, update: {}, create: {
      id: context.id, runtimeBindingId: context.runtimeBindingId, actorIdentityId: context.actorIdentityId,
      originChatId: context.originChatId, originContext: context.originContext === 'group' ? 'GROUP' : 'PRIVATE',
      originMessageId: context.originMessageId ?? null, targetGroupWid: context.targetGroupWid ?? null,
      requesterChatId: context.requesterChatId, requesterMentionWid: context.requesterMentionWid ?? null,
      policyJson: context.policy
    } }).catch(async error => {
      // An empty-update Prisma upsert may use read/create; concurrent first prompts can race.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      return this.db.commandConversation.findUniqueOrThrow({ where: { id: context.id } });
    });
    if (row.runtimeBindingId !== context.runtimeBindingId || row.actorIdentityId !== context.actorIdentityId
      || row.originChatId !== context.originChatId) throw new Error('Command conversation ownership conflict.');
  }

  async load(id: string, runtimeBindingId?: string): Promise<CommandConversationContext | undefined> {
    const row = await this.db.commandConversation.findUnique({ where: { id } });
    if (!row || (runtimeBindingId && row.runtimeBindingId !== runtimeBindingId)) return undefined;
    return contextFromRow(row);
  }

  async currentChat(context: CommandConversationContext): Promise<string> {
    await this.ensure(context);
    const row = await this.db.commandConversation.findUniqueOrThrow({ where: { id: context.id } });
    const active = contextFromRow(row);
    return row.privateStarted || (active.policy.kind === 'guided' && active.policy.conversationAudience === 'requester')
      ? active.requesterChatId : conversationAudienceChat(active,
        active.policy.conversationAudience === 'requester' ? 'invoking_chat' : active.policy.conversationAudience);
  }

  /** Whether a group conversation has already announced its move to the requester's private chat. */
  async movedToPrivate(context: CommandConversationContext): Promise<boolean> {
    const row = await this.db.commandConversation.findUnique({ where: { id: context.id }, select: { noticeDeliveredAt: true } });
    return Boolean(row?.noticeDeliveredAt);
  }

  async question(context: CommandConversationContext, deliveryKey: string): Promise<string> {
    if (context.policy.kind === 'immediate') throw new Error('Immediate commands cannot request clarification; declare brief or guided interaction.');
    await this.ensure(context);
    return this.db.$transaction(async tx => {
      const rows = await tx.$queryRaw<CommandConversation[]>(Prisma.sql`
        SELECT * FROM "CommandConversation" WHERE "id" = ${context.id} FOR UPDATE
      `);
      const row = rows[0];
      if (!row) throw new Error('Command conversation is unavailable.');
      const authoritative = contextFromRow(row);
      const keys = Array.isArray(row.groupPromptKeysJson) ? row.groupPromptKeysJson.filter((key): key is string => typeof key === 'string') : [];
      // Delivery retries reuse their reservation and cannot spend another round.
      if (keys.includes(deliveryKey)) return conversationAudienceChat(authoritative,
        authoritative.policy.conversationAudience === 'requester' ? 'invoking_chat' : authoritative.policy.conversationAudience);
      if (row.privateStarted) return authoritative.requesterChatId;
      const groupChat = conversationAudienceChat(authoritative,
        authoritative.policy.conversationAudience === 'requester' ? 'invoking_chat' : authoritative.policy.conversationAudience);
      if (groupChat.endsWith('@g.us') && interactionNeedsPrivateChat(authoritative.policy, keys.length)) {
        await tx.commandConversation.update({ where: { id: context.id }, data: { privateStarted: true } });
        return authoritative.requesterChatId;
      }
      if (groupChat.endsWith('@g.us') && authoritative.policy.kind === 'brief') {
        await tx.commandConversation.update({ where: { id: context.id }, data: { groupPromptKeysJson: [...keys, deliveryKey] } });
      }
      return groupChat;
    });
  }

  /**
   * Announces in the group that a conversation invoked there continues in private, before its first private message.
   * A conversation without an invoking message (a plugin's automatic start, e.g. a converted community group
   * suggestion) was never asked for in that group, so nothing is announced there.
   */
  async beforePrivateDelivery(context: CommandConversationContext, chatId: string, transport: TransportAdapter, t: TranslateFn): Promise<void> {
    if (context.originContext !== 'group' || !context.originMessageId || chatId.endsWith('@g.us')) return;
    await this.ensure(context);
    const row = await this.db.commandConversation.findUniqueOrThrow({ where: { id: context.id } });
    if (row.noticeDeliveredAt) return;
    // The send is awaited, not merely enqueued, before any PM delivery is allowed.
    // A crash between acceptance and the DB write repeats the same transport receipt key.
    await transport.sendText(context.originChatId, t('core.conversation.continuePrivate'), {
      idempotencyKey: `command-conversation:${context.id}:private-notice`,
      waitForServerAck: true, requiredRemoteChatId: context.originChatId,
      quotedMessageId: context.originMessageId,
      quotePolicy: requiredQuotePolicy(context.originMessageId, context.originChatId, 'command-private-handoff'),
      ...(context.requesterMentionWid ? { mentionedWids: [context.requesterMentionWid] } : {})
    });
    await this.db.commandConversation.updateMany({ where: { id: context.id, noticeDeliveredAt: null }, data: { noticeDeliveredAt: new Date() } });
  }
}

function contextFromRow(row: CommandConversation): CommandConversationContext {
  return {
    id: row.id, runtimeBindingId: row.runtimeBindingId, actorIdentityId: row.actorIdentityId,
    originChatId: row.originChatId, originContext: row.originContext === 'GROUP' ? 'group' : 'private',
    originMessageId: row.originMessageId ?? undefined, targetGroupWid: row.targetGroupWid ?? undefined,
    requesterChatId: row.requesterChatId, requesterMentionWid: row.requesterMentionWid ?? undefined,
    policy: commandInteractionPolicySchema.parse(row.policyJson)
  };
}
