import { Prisma, type PrismaClient } from '@prisma/client';
import type { ArchiveBindingWindow } from './chatArchiveWebMessageQuery';

// Keep the parent expression in step with WaMessage_album_parent_stanza_idx.
const stanza = (id: Prisma.Sql, chat: Prisma.Sql) => Prisma.sql`
  CASE WHEN split_part(${id}, '_', 2) = ${chat} AND ${id} ~ '^(true|false)_[^_]+_[^_]+(_.+)?$'
    THEN split_part(${id}, '_', 3) ELSE ${id} END`;

export type AlbumQuoteSource = {
  runtimeBindingId: string;
  chatId: string;
  parentStanzaId: string;
};

export function archiveAlbumKey(source: AlbumQuoteSource): string {
  return JSON.stringify([source.runtimeBindingId, source.chatId, source.parentStanzaId]);
}

type AlbumQuote = AlbumQuoteSource & {
  firstItemId: string;
  firstItemStanzaId: string;
  messageId: string;
  authorWid: string | null;
  messageType: string | null;
  bodyText: string | null;
  hasMedia: boolean | null;
};

export async function archiveAlbumQuotes(
  db: PrismaClient,
  sources: AlbumQuoteSource[],
  input: { owner: Prisma.Sql; windows?: readonly ArchiveBindingWindow[] | undefined;
    now: Date; includeExpired?: boolean | undefined; snapshotAt?: Date | undefined }
): Promise<Map<string, AlbumQuote>> {
  const keys = [...new Map(sources.map(source => [archiveAlbumKey(source), {
    runtimeBindingId: source.runtimeBindingId, chatId: source.chatId, parentStanzaId: source.parentStanzaId
  }])).values()];
  if (!keys.length) return new Map();

  const windows = JSON.stringify(input.windows?.map(window => ({
    chat: window.chatId, binding: window.runtimeBindingId, starts: window.validFrom, ends: window.validUntil
  })) ?? []);
  const inWindow = (binding: Prisma.Sql, timestamp: Prisma.Sql) => Prisma.sql`EXISTS (
    SELECT 1 FROM windows w WHERE w.chat = album."chatId" AND w.binding = ${binding}
      AND (w.starts IS NULL OR ${timestamp} >= w.starts) AND (w.ends IS NULL OR ${timestamp} < w.ends)
  )`;
  const siblingBindings = input.windows ? Prisma.sql`IN (SELECT binding FROM windows WHERE chat = album."chatId")`
    : Prisma.sql`= album."runtimeBindingId"`;
  const itemStanza = stanza(Prisma.sql`m."waMsgId"`, Prisma.sql`m."chatId"`);
  const itemKey = Prisma.sql`m."chatId" || '_' || (${itemStanza})`;
  const utc = (date: Date) => Prisma.sql`(${date}::timestamptz AT TIME ZONE 'UTC')`;
  const rows = await db.$queryRaw<AlbumQuote[]>`
    WITH albums AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb)
        AS a("runtimeBindingId" text, "chatId" text, "parentStanzaId" text)
    ), windows AS (
      SELECT * FROM jsonb_to_recordset(${windows}::jsonb) AS w(chat text, binding text, starts timestamp, ends timestamp)
    )
    SELECT album.*, item."firstItemId", item."firstItemStanzaId",
      parent."targetWaMsgId" AS "messageId", parent."targetAuthorWid" AS "authorWid",
      parent."targetMessageType" AS "messageType", parent."targetBodyText" AS "bodyText", parent."targetHasMedia" AS "hasMedia"
    FROM albums album
    JOIN LATERAL (
      SELECT reply.*
      FROM "WaMessage" p
      JOIN "WaMessageReply" reply ON reply."waMessageId" = p.id
      WHERE p."runtimeBindingId" = album."runtimeBindingId" AND p."chatId" = album."chatId"
        AND p."messageType" = 'album' AND p."archiveDisposition" = 'technical_hidden'
        AND (${stanza(Prisma.sql`p."waMsgId"`, Prisma.sql`p."chatId"`)}) = album."parentStanzaId"
        ${input.windows ? Prisma.sql`AND ${inWindow(Prisma.sql`p."runtimeBindingId"`, Prisma.sql`p.timestamp`)}` : Prisma.empty}
        AND NOT EXISTS (
          SELECT 1 FROM "SensitiveMessageSuppression" s
          WHERE s."runtimeBindingId" ${siblingBindings} AND s."providerMessageId" IN (
            p."waMsgId", album."parentStanzaId", reply."targetWaMsgId", split_part(reply."targetWaMsgId", '_', 3))
        )
      ORDER BY p.id LIMIT 1
    ) parent ON true
    JOIN LATERAL (
      SELECT m.id AS "firstItemId", ${itemStanza} AS "firstItemStanzaId"
      FROM "WaMessage" m
      JOIN "WaMessageSearchDocument" d ON d."waMessageId" = m.id
      LEFT JOIN "WaMessageReply" reply ON reply."waMessageId" = m.id
      WHERE m."runtimeBindingId" ${siblingBindings} AND m."chatId" = album."chatId"
        AND m."albumParentStanzaId" = album."parentStanzaId" AND d."redactedAt" IS NULL
        AND m."archiveDisposition" NOT IN ('technical_hidden', 'unsupported_diagnostic')
        AND m."messageType" NOT IN ('message_deleted', 'revoked')
        ${input.windows ? Prisma.sql`AND ${inWindow(Prisma.sql`m."runtimeBindingId"`, Prisma.sql`d.timestamp`)}` : Prisma.sql`AND ${input.owner}`}
        ${input.includeExpired ? Prisma.empty : Prisma.sql`AND (d."expiresAt" IS NULL OR d."expiresAt" > ${utc(input.now)})`}
        ${input.snapshotAt ? Prisma.sql`AND d."firstArchivedAt" <= ${utc(input.snapshotAt)}` : Prisma.empty}
        AND NOT EXISTS (
          SELECT 1 FROM "SensitiveMessageSuppression" s
          WHERE s."runtimeBindingId" ${siblingBindings} AND s."providerMessageId" IN (
            m."waMsgId", (${itemStanza}), reply."targetWaMsgId", split_part(reply."targetWaMsgId", '_', 3))
        )
        AND NOT EXISTS (
          SELECT 1 FROM "WaMessageReply" deletion
          JOIN "WaMessage" notice ON notice.id = deletion."waMessageId"
          WHERE deletion."targetWaMsgId" IN (
            m."waMsgId", (${itemStanza}), 'true_' || ${itemKey}, 'false_' || ${itemKey},
            regexp_replace(m."waMsgId", '^true_', 'false_'), regexp_replace(m."waMsgId", '^false_', 'true_'))
            AND notice."runtimeBindingId" ${siblingBindings} AND notice."chatId" = album."chatId"
            AND notice."messageType" IN ('message_deleted', 'revoked')
        )
      ORDER BY m."albumItemIndex" NULLS LAST, d.timestamp, "firstItemStanzaId", m.id
      LIMIT 1
    ) item ON true`;
  return new Map(rows.map(row => [archiveAlbumKey(row), row]));
}
