import type { PrismaClient } from '@prisma/client';
import { attachmentFilter, readHistories, RECENT_LIMIT, RETENTION_MS } from './composerStickerRetention';

type StickerAccount = { runtimeBindingId: string; whatsAppAccountId: string };

export async function recentComposerStickers(db: PrismaClient, account: StickerAccount, operatorPrincipalId: string, now = new Date()) {
  const { runtimeBindingId, whatsAppAccountId } = account;
  const saved = (await readHistories(db, whatsAppAccountId)).get(operatorPrincipalId);
  let ids = saved?.filter(sticker => sticker.expiresAt > now.getTime()).map(sticker => sticker.id);
  if (!ids) {
    // Older sends have no saved history. Read a bounded tail using OutboxMessage_runtimeBindingId_status_createdAt_idx.
    const deliveries = await db.outboxMessage.findMany({
      where: { runtimeBindingId, status: 'SENT' },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: { deliveryClass: true, operatorPrincipalId: true, sentAt: true, payloadJson: true },
    });
    ids = [...new Set(deliveries.sort((a, b) => (b.sentAt?.getTime() ?? 0) - (a.sentAt?.getTime() ?? 0)).flatMap(row => {
      if (row.operatorPrincipalId !== operatorPrincipalId || row.deliveryClass !== 'INTERACTIVE' ||
          !row.sentAt || row.sentAt.getTime() <= now.getTime() - RETENTION_MS) return [];
      const payload = row.payloadJson as { kind?: string; content?: { kind?: string; attachmentId?: unknown } } | null;
      const id = payload?.content?.attachmentId;
      return payload?.kind === 'operator-message' && payload.content?.kind === 'sticker' && typeof id === 'string' ? [id] : [];
    }))];
  }
  if (!ids.length) return [];

  // The attachment primary key fetches just the listed IDs.
  const attachments = await db.operatorConsoleAttachment.findMany({
    where: { ...attachmentFilter(runtimeBindingId), id: { in: ids }, expiresAt: { gt: now } },
    select: { id: true, filename: true, sizeBytes: true, mimeType: true, sha256: true },
  });
  const byId = new Map(attachments.map(attachment => [attachment.id, attachment]));
  const seen = new Set<string>();
  return ids.flatMap(id => {
    const attachment = byId.get(id);
    if (!attachment || seen.has(attachment.sha256)) return [];
    const { sha256, ...file } = attachment;
    seen.add(sha256);
    return [file];
  }).slice(0, RECENT_LIMIT);
}
