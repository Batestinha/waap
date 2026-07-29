import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { NormalizedMessage } from './transportTypes';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../tenancy/accountTenant';
import { isTransportEmptyProtocolMessage } from './messageSemantics';
import { whatsAppMessageIdLookup, type WhatsAppMessageIdLookup } from './messageIds';

export class MessageLedger {
  constructor(
    private readonly db: PrismaClient = prisma,
    whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {}

  async remember(message: NormalizedMessage): Promise<void> {
    if (isTransportEmptyProtocolMessage(message)) {
      return;
    }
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
        processedAt: new Date()
      }
    });
  }

  async isKnownBotMessage(input: { waMsgId: string; chatId: string }): Promise<boolean> {
    const lookup = whatsAppMessageIdLookup(input.waMsgId);
    if (lookup.ids.length === 0) {
      return false;
    }
    const row = await this.db.waMessage.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId: input.chatId,
        fromMe: true,
        OR: messageIdLookupWhere('waMsgId', lookup)
      },
      select: { id: true }
    });
    return Boolean(row);
  }
}

function messageIdLookupWhere(field: string, lookup: WhatsAppMessageIdLookup): Array<Record<string, unknown>> {
  return [
    { [field]: { in: lookup.ids } },
    ...(lookup.groupStanzaPrefix ? [{ [field]: { startsWith: lookup.groupStanzaPrefix } }] : [])
  ];
}

function hashBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}
