import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { NormalizedMessage } from './transportTypes';
import { ensureRuntimeBinding, resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../tenancy/accountTenant';

export class MessageLedger {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {}

  async remember(message: NormalizedMessage): Promise<void> {
    await ensureRuntimeBinding(this.db, this.runtimeBindingId, undefined, this.whatsAppAccountId);
    await this.db.waMessage.upsert({
      where: {
        runtimeBindingId_waMsgId: {
          runtimeBindingId: this.runtimeBindingId,
          waMsgId: message.id
        }
      },
      create: {
        runtimeBindingId: this.runtimeBindingId,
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
        runtimeBindingId: this.runtimeBindingId,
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
