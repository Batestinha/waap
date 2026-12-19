import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { OPERATOR_ATTACHMENT_TTL_MS } from './operatorAttachmentStore';

const RECENT_LIMIT = 20;
const RETENTION_MS = 90 * OPERATOR_ATTACHMENT_TTL_MS;
const SETTING_KEY = 'operatorConsole.recentComposerStickers';
const histories = z.record(z.array(z.object({
  id: z.string(),
  sha256: z.string(),
  expiresAt: z.number().int().positive(),
})).max(RECENT_LIMIT));
type Sticker = z.infer<typeof histories>[string][number];
type StickerAccount = { runtimeBindingId: string; whatsAppAccountId: string };

function settingKey(whatsAppAccountId: string) {
  return { whatsAppAccountId, key: SETTING_KEY };
}

async function readHistories(db: Prisma.TransactionClient, whatsAppAccountId: string) {
  // RuntimeSetting_whatsAppAccountId_key_key is the account's single indexed lookup.
  const row = await db.runtimeSetting.findUnique({
    where: { whatsAppAccountId_key: settingKey(whatsAppAccountId) },
    select: { valueJson: true },
  });
  return new Map(Object.entries(histories.parse(row?.valueJson ?? {})));
}

function attachmentFilter(runtimeBindingId: string) {
  return { runtimeBindingId, sizeBytes: { gt: 0 }, mimeType: 'image/webp' };
}

function latestExpiries(byOperator: Map<string, Sticker[]>) {
  const result = new Map<string, number>();
  for (const stickers of byOperator.values()) {
    for (const { id, expiresAt } of stickers) {
      result.set(id, Math.max(result.get(id) ?? 0, expiresAt));
    }
  }
  return result;
}

/** Call within the transaction recording an accepted outbox delivery. */
export async function retainRecentComposerSticker(
  tx: Prisma.TransactionClient, runtimeBindingId: string, operatorPrincipalId: string, attachmentId: string, sentAt: Date
) {
  const binding = await tx.runtimeBinding.findUnique({
    where: { id: runtimeBindingId }, select: { whatsAppAccountId: true },
  });
  if (!binding) return;
  const key = settingKey(binding.whatsAppAccountId);
  // Serialize an account's writes because several operators can reuse one attachment.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${JSON.stringify(key)}, 0))`;
  const attachment = await tx.operatorConsoleAttachment.findFirst({
    where: { ...attachmentFilter(runtimeBindingId), id: attachmentId },
    select: { id: true, sha256: true },
  });
  if (!attachment) return;

  const now = sentAt.getTime();
  const byOperator = await readHistories(tx, key.whatsAppAccountId);
  const previous = byOperator.get(operatorPrincipalId) ?? [];
  const before = latestExpiries(byOperator);
  for (const [operator, stickers] of byOperator) {
    const active = stickers.filter(sticker => sticker.expiresAt > now);
    if (active.length) byOperator.set(operator, active);
    else byOperator.delete(operator);
  }
  byOperator.set(operatorPrincipalId, [
    { ...attachment, expiresAt: now + RETENTION_MS },
    ...(byOperator.get(operatorPrincipalId) ?? []),
  ].sort((a, b) => b.expiresAt - a.expiresAt).filter((sticker, index, list) =>
    list.findIndex(other => other.sha256 === sticker.sha256) === index
  ).slice(0, RECENT_LIMIT));

  const after = latestExpiries(byOperator);
  const expiresAt = after.get(attachmentId);
  if (expiresAt !== undefined) {
    await tx.operatorConsoleAttachment.updateMany({
      where: { id: attachmentId, runtimeBindingId, expiresAt: { lt: new Date(expiresAt) } },
      data: { expiresAt: new Date(expiresAt) },
    });
  }
  const dropped = previous.filter(({ id }) => (before.get(id) ?? 0) > Math.max(now, after.get(id) ?? 0));
  if (dropped.length) {
    const rows = await tx.operatorConsoleAttachment.findMany({
      where: { runtimeBindingId, id: { in: dropped.map(({ id }) => id) } },
      select: { id: true, createdAt: true },
    });
    for (const { id, createdAt } of rows) {
      // Only shorten an expiry set by this history. A separately managed attachment may live longer.
      await tx.operatorConsoleAttachment.updateMany({
        where: { id, runtimeBindingId, expiresAt: new Date(before.get(id)!) },
        data: { expiresAt: new Date(Math.max(createdAt.getTime() + OPERATOR_ATTACHMENT_TTL_MS, after.get(id) ?? 0)) },
      });
    }
  }
  const valueJson = Object.fromEntries(byOperator);
  await tx.runtimeSetting.upsert({
    where: { whatsAppAccountId_key: key },
    create: { ...key, valueJson },
    update: { valueJson },
  });
}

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
