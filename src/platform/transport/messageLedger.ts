import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { NormalizedMessage } from './transportTypes';
import { ensureBotProfile, resolveBotProfileId } from '../tenancy/botProfileTenant';

export class MessageLedger {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botProfileId: string = resolveBotProfileId()
  ) {}

  async remember(message: NormalizedMessage): Promise<void> {
    await ensureBotProfile(this.db, this.botProfileId);
    await this.db.waMessage.upsert({
      where: {
        botProfileId_waMsgId: {
          botProfileId: this.botProfileId,
          waMsgId: message.id
        }
      },
      create: {
        botProfileId: this.botProfileId,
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
        botProfileId: this.botProfileId,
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
