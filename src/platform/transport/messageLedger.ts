import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { NormalizedMessage } from './transportTypes';
import { ensureBotBinding, resolveBotBindingId, resolveBotProfileId } from '../tenancy/botProfileTenant';

export class MessageLedger {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botProfileId: string = resolveBotProfileId(),
    private readonly botBindingId: string = resolveBotBindingId(undefined, botProfileId)
  ) {}

  async remember(message: NormalizedMessage): Promise<void> {
    await ensureBotBinding(this.db, this.botBindingId, undefined, this.botProfileId);
    await this.db.waMessage.upsert({
      where: {
        botBindingId_waMsgId: {
          botBindingId: this.botBindingId,
          waMsgId: message.id
        }
      },
      create: {
        botBindingId: this.botBindingId,
        waMsgId: message.id,
        chatId: message.chatId,
        authorWid: message.authorWid,
        fromMe: message.fromMe,
        timestamp: message.timestamp,
        messageType: message.type,
        bodyHash: message.body ? hashBody(message.body) : null,
        hasMedia: message.hasMedia,
        quotedMsgId: message.quotedMsgId ?? null,
        processedAt: new Date()
      },
      update: {
        chatId: message.chatId,
        authorWid: message.authorWid,
        fromMe: message.fromMe,
        timestamp: message.timestamp,
        messageType: message.type,
        bodyHash: message.body ? hashBody(message.body) : null,
        hasMedia: message.hasMedia,
        quotedMsgId: message.quotedMsgId ?? null,
        processedAt: new Date()
      }
    });
  }

  async isKnownBotMessage(input: { waMsgId: string; chatId: string }): Promise<boolean> {
    const row = await this.db.waMessage.findFirst({
      where: {
        botBindingId: this.botBindingId,
        waMsgId: input.waMsgId,
        chatId: input.chatId,
        fromMe: true
      },
      select: { id: true }
    });
    return Boolean(row);
  }
}

function hashBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}
