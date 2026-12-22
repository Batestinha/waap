import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { NormalizedMessage } from '../../transport/transportTypes';

const archiveReference = {
  messageId: z.string().min(1).max(512),
  bodyHash: z.string().length(64),
  observedAt: z.string().datetime()
};
export const assistanceHints = z.object({
  transferable: z.boolean(), deadline: z.string().datetime({ offset: true }).optional(),
  calls: z.number().int().min(1).max(10000).optional()
}).strict();
const plugin = z.string().min(1).max(160);
const participantEvent = z.object({
  id: z.string().min(1).max(512),
  chatId: z.string().endsWith('@g.us').max(128),
  actorWid: z.string().max(128).optional(),
  affectedWids: z.array(z.string().max(128)).max(128),
  action: z.enum(['join', 'leave', 'add', 'remove', 'promote', 'demote', 'membership_request', 'membership_approved', 'membership_rejected', 'unknown']),
  timestamp: z.string().datetime(),
  requestMethod: z.string().max(80).optional()
});

export const operationalRecoverySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('command'), ...archiveReference, command: z.string().max(256), pluginId: plugin.optional() }),
  z.object({ kind: z.literal('message'), ...archiveReference, pluginId: plugin }),
  z.object({ kind: z.literal('participant'), event: participantEvent, observedAt: z.string().datetime(), pluginId: plugin }),
  z.object({ kind: z.literal('job'), assistance: assistanceHints.optional(), jobId: z.string().min(1).max(512), queuedAt: z.number().int().positive(), pluginId: plugin })
]);
export type OperationalRecovery = z.infer<typeof operationalRecoverySchema>;
export type OperationalArchivedWork = Extract<OperationalRecovery, { kind: 'command' | 'message' }>;

const hashBody = (text: string) => createHash('sha256').update(text).digest('hex');

/** Recover ordinary group text through the existing archive and its retention/privacy controls. */
export function operationalArchiveReference(message: NormalizedMessage, observedAt: Date) {
  if (message.context !== 'group' || !message.chatId.endsWith('@g.us') || message.fromMe || message.hasMedia || message.replyTo
    || message.mentions.length || message.nativeContent || message.isHistoryMessage || message.isForwarded
    || message.isEditedAfterReceivedAsHistory || message.privacy?.viewOnce !== false || message.privacy.disappearing !== false
    || !['chat', 'text'].includes(message.type) || !message.body.trim() || message.body.length > 4_096) return;
  return { messageId: message.id, bodyHash: hashBody(message.body), observedAt: observedAt.toISOString() };
}

export async function readOperationalArchive(
  db: Pick<PrismaClient, 'waMessage'>, binding: string, chatId: string, input: OperationalArchivedWork
): Promise<NormalizedMessage | undefined> {
  const row = await db.waMessage.findUnique({
    where: { runtimeBindingId_waMsgId: { runtimeBindingId: binding, waMsgId: input.messageId } },
    select: { chatId: true, waMsgId: true, timestamp: true, authorWid: true, archiveDisposition: true, archiveViewOnce: true,
      archiveDisappearing: true, fromMe: true, hasMedia: true, messageType: true,
      reply: { select: { id: true } }, searchDocument: { select: { bodyText: true, expiresAt: true, redactedAt: true } } }
  });
  const document = row?.searchDocument;
  if (!row || row.chatId !== chatId || !row.authorWid || row.fromMe || row.hasMedia || row.reply || row.archiveDisposition !== 'user_content'
    || row.archiveViewOnce !== false || row.archiveDisappearing !== false || !['chat', 'text'].includes(row.messageType)
    || !document || document.redactedAt || (document.expiresAt && document.expiresAt <= new Date())
    || hashBody(document.bodyText) !== input.bodyHash) return;
  return {
    id: row.waMsgId, chatId, authorWid: row.authorWid, senderWid: row.authorWid, timestamp: row.timestamp,
    body: document.bodyText, type: row.messageType, fromMe: false, context: 'group', hasMedia: false, links: [], mentions: [],
    privacy: { viewOnce: false, disappearing: false }
  };
}
