import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { messagePreviewLimits } from '../whatsappControls/messagePreviewUrl';
import { draftUpdatedAtSchema, operatorChatIdSchema, operatorUrlPreviewSchema } from './whatsappOperations';

const retentionMs = 30 * 24 * 60 * 60_000;
const cutoff = () => new Date(Date.now() - retentionMs);
const draftContent = z.object({
  text: z.string().max(65000),
  mentions: z.array(z.string().min(1).max(200)).max(1024),
  mentionTokens: z.array(z.object({ value: z.string().min(1).max(200), label: z.string().max(512),
    offset: z.number().int().min(0).max(65000) }).strict()).max(1024).optional(),
  mentionAll: z.boolean(),
  reply: z.object({ messageId: z.string().min(1).max(250), sourceChatId: operatorChatIdSchema.max(200).optional(),
    author: z.string().max(512).optional(), text: z.string().max(4000).optional() }).strict().nullable(),
  dismissedPreviews: z.array(z.string().max(messagePreviewLimits.url)).max(32).optional(),
  sendRequest: z.object({ id: z.string().uuid(), urlPreview: operatorUrlPreviewSchema.optional() }).strict().optional()
}).strict();

export type OperatorComposerDraft = z.infer<typeof draftContent>;
export interface StoredComposerDraft { updatedAt: number; draft: OperatorComposerDraft | null }
type DraftKey = { operatorId: string; whatsAppAccountId: string; chatId: string };

export const composerDraftTargetSchema = z.object({ runtimeBindingId: z.string().min(1).max(200), chatId: operatorChatIdSchema.max(200) }).strict();
export const composerDraftWriteSchema = composerDraftTargetSchema.extend({
  updatedAt: draftUpdatedAtSchema, draft: draftContent.nullable()
});

export async function readComposerDraft(db: PrismaClient, key: DraftKey): Promise<StoredComposerDraft | null> {
  const row = await db.operatorComposerDraft.findUnique({ where: { operatorId_whatsAppAccountId_chatId: key } });
  if (!row || row.updatedAt < cutoff()) return null;
  return { updatedAt: row.updatedAt.getTime(), draft: draftContent.safeParse(row.contentJson).data ?? null };
}

export async function writeComposerDraft(db: PrismaClient, key: DraftKey, { updatedAt, draft }: StoredComposerDraft): Promise<boolean> {
  if (updatedAt < cutoff().getTime() || updatedAt > Date.now() + 60_000) return false;
  // PostgreSQL JSONB rejects NUL and lone surrogates, which can occur in pasted text.
  const content = draft && (draft.text.trim() || draft.mentionAll || draft.reply) ? JSON.stringify(draft,
    (_key, value: unknown) => typeof value === 'string' ? value.replace(/[\u0000\uD800-\uDFFF]/gu, '\ufffd') : value) : null;
  // An empty row is a deletion marker. It retains the edit time so a delayed save cannot recreate the draft.
  const changed = await db.$executeRaw`
    INSERT INTO "OperatorComposerDraft" ("operatorId", "whatsAppAccountId", "chatId", "contentJson", "updatedAt")
    VALUES (${key.operatorId}, ${key.whatsAppAccountId}, ${key.chatId}, ${content}::jsonb, ${new Date(updatedAt)})
    ON CONFLICT ("operatorId", "whatsAppAccountId", "chatId") DO UPDATE
    SET "contentJson" = EXCLUDED."contentJson", "updatedAt" = EXCLUDED."updatedAt"
    WHERE "OperatorComposerDraft"."updatedAt" < EXCLUDED."updatedAt"
      OR ("OperatorComposerDraft"."updatedAt" = EXCLUDED."updatedAt"
          AND "OperatorComposerDraft"."contentJson" IS NOT NULL AND EXCLUDED."contentJson" IS NULL)
  `;
  return changed === 1;
}

export async function readComposerDraftMarks(db: PrismaClient, operatorId: string, bindingIds: string[], chatIds: string[]) {
  if (!bindingIds.length || !chatIds.length) return [];
  return db.$queryRaw<Array<{ runtimeBindingId: string; chatId: string; text: string; updatedAt: Date }>>`
    SELECT b.id AS "runtimeBindingId", d."chatId", left(d."contentJson"->>'text', 160) AS "text", d."updatedAt"
    FROM "OperatorComposerDraft" d
    JOIN "RuntimeBinding" b ON b."whatsAppAccountId" = d."whatsAppAccountId"
    WHERE d."operatorId" = ${operatorId} AND d."contentJson" IS NOT NULL AND d."updatedAt" >= ${cutoff()}
      AND b.id = ANY(${bindingIds}::text[]) AND d."chatId" = ANY(${chatIds}::text[])
  `;
}

export async function expireComposerDrafts(db: PrismaClient) {
  return db.operatorComposerDraft.deleteMany({ where: { updatedAt: { lt: cutoff() } } });
}
