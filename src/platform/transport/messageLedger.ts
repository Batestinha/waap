import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { NormalizedMessage } from './transportTypes';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../tenancy/accountTenant';
import { whatsAppMessageIdLookup, type WhatsAppMessageIdLookup } from './messageIds';
import {
  classifyChatArchiveRow,
  type ChatArchiveDisposition
} from '../chatArchive/chatArchiveVisibility';

export class MessageLedger {
  constructor(
    private readonly db: PrismaClient = prisma,
    whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {}

  async remember(message: NormalizedMessage): Promise<void> {
    const existing = await this.db.waMessage.findUnique({
      where: {
        runtimeBindingId_waMsgId: {
          runtimeBindingId: this.runtimeBindingId,
          waMsgId: message.id
        }
      },
      select: {
        messageType: true,
        archiveDisposition: true,
        archiveDiagnosticType: true,
        transportProviderId: true,
        archiveObservationKind: true,
        archiveSourceEventId: true,
        archiveDetectedObjectTypes: true,
        bodyHash: true,
        hasMedia: true,
        searchDocument: { select: { id: true } }
      }
    });
    const classification = message.reaction
      ? { disposition: 'semantic_system' as const }
      : classifyChatArchiveRow({
          messageType: message.type,
          bodyText: message.body,
          hasMedia: message.hasMedia,
          ...(message.media ? { media: message.media } : {}),
          ...(message.payload ? { payload: message.payload } : {}),
          ...(message.archive
            ? {
                archiveDisposition: message.archive.disposition,
                archiveDiagnosticType: message.archive.reason
              }
            : {})
        });
    const existingDisposition = archiveDisposition(existing?.archiveDisposition);
    const preserveVisible = Boolean(
      existing?.searchDocument
      && visibleArchiveDisposition(existingDisposition)
      && !visibleArchiveDisposition(classification.disposition)
    );
    const disposition = preserveVisible ? existingDisposition : classification.disposition;
    const diagnosticType = (preserveVisible
      ? existing?.archiveDiagnosticType
      : message.archive?.reason ?? classification.reason) ?? null;
    const providerId = (preserveVisible ? existing?.transportProviderId : message.archive?.providerId) ?? null;
    const observationKind = (preserveVisible ? existing?.archiveObservationKind : message.archive?.observationKind) ?? null;
    const sourceEventId = (preserveVisible ? existing?.archiveSourceEventId : message.archive?.sourceEventId) ?? null;
    const detectedObjectTypes = preserveVisible
      ? existing?.archiveDetectedObjectTypes ?? Prisma.DbNull
      : message.archive?.detectedObjectTypes?.length
        ? [...new Set(message.archive.detectedObjectTypes)].slice(0, 32)
        : Prisma.DbNull;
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
        ...(message.fromPrimaryPhone === true && message.fromMe && { fromPrimaryPhone: true }),
        fromMe: message.fromMe,
        timestamp: message.timestamp,
        messageType: message.type,
        archiveDisposition: disposition,
        archiveDiagnosticType: diagnosticType,
        transportProviderId: providerId,
        archiveObservationKind: observationKind,
        archiveSourceEventId: sourceEventId,
        archiveDetectedObjectTypes: detectedObjectTypes,
        payloadJson: message.payload ?? Prisma.DbNull,
        bodyHash: message.body ? hashBody(message.body) : null,
        hasMedia: message.hasMedia,
        processedAt: new Date()
      },
      update: {
        chatId: message.chatId,
        authorWid: message.authorWid,
        ...(message.fromPrimaryPhone === true && message.fromMe && { fromPrimaryPhone: true }),
        fromMe: message.fromMe,
        timestamp: message.timestamp,
        messageType: message.body || message.hasMedia || !existing ? message.type : existing.messageType,
        archiveDisposition: disposition,
        archiveDiagnosticType: diagnosticType,
        transportProviderId: providerId,
        archiveObservationKind: observationKind,
        archiveSourceEventId: sourceEventId,
        archiveDetectedObjectTypes: detectedObjectTypes,
        ...(message.payload ? { payloadJson: message.payload } : {}),
        bodyHash: message.body ? hashBody(message.body) : existing?.bodyHash ?? null,
        hasMedia: Boolean(existing?.hasMedia || message.hasMedia),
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

  /**
   * Which of `bindingIds` sent this message itself (crew assistant routing: a quoted conversation stays with its bot).
   * Each bot records its own sends with fromMe, so the sender's row answers; this runtime's own row wins a tie.
   */
  async knownBotMessageSender(input: { waMsgId: string; chatId: string; bindingIds: readonly string[] }): Promise<string | undefined> {
    const lookup = whatsAppMessageIdLookup(input.waMsgId);
    if (lookup.ids.length === 0 || input.bindingIds.length === 0) {
      return undefined;
    }
    const rows = await this.db.waMessage.findMany({
      where: {
        runtimeBindingId: { in: [...input.bindingIds] },
        chatId: input.chatId,
        fromMe: true,
        OR: messageIdLookupWhere('waMsgId', lookup)
      },
      select: { runtimeBindingId: true },
      take: 4
    });
    const senders = rows.map((row) => row.runtimeBindingId);
    return senders.includes(this.runtimeBindingId) ? this.runtimeBindingId : senders.sort()[0];
  }
}

function archiveDisposition(value: string | undefined): ChatArchiveDisposition {
  switch (value) {
    case 'semantic_system':
    case 'technical_hidden':
    case 'unsupported_diagnostic':
      return value;
    default:
      return 'user_content';
  }
}

function visibleArchiveDisposition(value: ChatArchiveDisposition): boolean {
  return value === 'user_content' || value === 'semantic_system';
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
