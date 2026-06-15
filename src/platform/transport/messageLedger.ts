import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { NormalizedMessage } from './transportTypes';

export class MessageLedger {
  constructor(private readonly db: PrismaClient = prisma) {}

  async remember(message: NormalizedMessage): Promise<void> {
    await this.db.waMessage.upsert({
      where: { waMsgId: message.id },
      create: {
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
}

function hashBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}
