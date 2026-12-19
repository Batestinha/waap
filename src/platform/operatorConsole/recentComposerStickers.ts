import type { PrismaClient } from '@prisma/client';

export async function recentComposerStickers(db: PrismaClient, runtimeBindingId: string, operatorPrincipalId: string, now = new Date()) {
  // Composer uploads are reusable only while their original attachment is available.
  const deliveries = await db.outboxMessage.findMany({
    where: {
      runtimeBindingId, operatorPrincipalId, status: 'SENT', deliveryClass: 'INTERACTIVE',
      createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
      AND: [
        { payloadJson: { path: ['kind'], equals: 'operator-message' } },
        { payloadJson: { path: ['content', 'kind'], equals: 'sticker' } },
      ],
    },
    orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
    take: 100,
    select: { payloadJson: true },
  });
  const ids = [...new Set(deliveries.flatMap(({ payloadJson }) => {
    const id = (payloadJson as { content?: { attachmentId?: unknown } })?.content?.attachmentId;
    return typeof id === 'string' ? [id] : [];
  }))];
  if (!ids.length) return [];
  const attachments = await db.operatorConsoleAttachment.findMany({
    where: { runtimeBindingId, id: { in: ids }, sizeBytes: { gt: 0 }, expiresAt: { gt: now }, mimeType: 'image/webp' },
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
  }).slice(0, 20);
}
