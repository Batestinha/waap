import { Prisma, type PrismaClient } from '@prisma/client';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';
import { readRuntimeAccountIdentityEvidence } from '../identity/identityAddressService';
import { pollVoteStateEventPayloadSchema, type ChatArchiveObjectStateEvent } from '../chatArchive/chatArchiveObjectState';
import { legacyPinDurationMs } from '../chatArchive/pinNotice';

export function messageStanzaSql(id: Prisma.Sql) {
  return Prisma.sql`CASE WHEN ${id} ~ '^(true|false)_[^_]+_[^_]+' THEN split_part(${id}, '_', 3) ELSE ${id} END`;
}

function pinExpiry() {
  return Prisma.sql`CASE WHEN d."bodyText" = 'Unpinned a message' THEN NULL
    ELSE m."archivePinExpiresAt" END`;
}

function latestNotice(binding: string, addresses: Prisma.Sql, target: Prisma.Sql, direction: Prisma.Sql, kind: Prisma.Sql) {
  // WaMessageReply_targetStanza_idx narrows each lookup to the target stanza.
  return Prisma.sql`
    SELECT m.id, m.timestamp, ${pinExpiry()} AS expiry
    FROM "WaMessageReply" r
    JOIN "WaMessage" m ON m.id = r."waMessageId"
    LEFT JOIN "WaMessageSearchDocument" d ON d."waMessageId" = m.id
    WHERE (${messageStanzaSql(Prisma.sql`r."targetWaMsgId"`)}) = ${target}
      AND m."runtimeBindingId" = ${binding} AND m."chatId" = ANY(${addresses})
      AND m."messageType" IN (${kind})
      AND (r."targetWaMsgId" = ${target} OR (
        split_part(r."targetWaMsgId", '_', 1) = ${direction}::text
        AND split_part(r."targetWaMsgId", '_', 2) = ANY(${addresses})
      ))
    ORDER BY m.timestamp DESC, m.id DESC
    LIMIT 1`;
}

export interface MessageMarks {
  starred: boolean;
  pinExpiresAt: string | null;
}

type MarkTarget = { searchDocumentId: string; waMsgId: string; fromMe: boolean };

export async function readTranscriptMessageMarks(
  db: PrismaClient, binding: string, addresses: string[], messages: readonly MarkTarget[], now = new Date()
): Promise<Map<string, MessageMarks>> {
  if (!messages.length || !addresses.length) return new Map();
  const addressArray = Prisma.sql`ARRAY[${Prisma.join(addresses)}]::text[]`;
  const rows = await db.$queryRaw<{ id: string; starred: boolean; expiry: Date | null }[]>`
    SELECT target.id, COALESCE(s.starred, false) AS starred,
      CASE WHEN pin.expiry > ${now} THEN pin.expiry END AS expiry
    FROM (VALUES ${Prisma.join(messages.map(message => Prisma.sql`
      (${message.searchDocumentId}, ${parseSerializedWhatsAppMessageId(message.waMsgId)?.stanzaId ?? message.waMsgId}, ${message.fromMe}::boolean)`))})
      target(id, stanza, own)
    LEFT JOIN LATERAL (
      SELECT starred FROM "WaMessageStar"
      WHERE "runtimeBindingId" = ${binding} AND "chatId" = ANY(${addressArray})
        AND "stanzaId" = target.stanza AND "fromMe" = target.own
      ORDER BY "observedAt" DESC, "chatId" ASC LIMIT 1
    ) s ON true
    LEFT JOIN LATERAL (${latestNotice(binding, addressArray, Prisma.sql`target.stanza`, Prisma.sql`target.own`, Prisma.sql`'pin_in_chat'`)}) pin ON true
    LEFT JOIN LATERAL (${latestNotice(binding, addressArray, Prisma.sql`target.stanza`, Prisma.sql`target.own`, Prisma.sql`'message_deleted', 'revoked'`)}) revoked ON true
    WHERE revoked.id IS NULL`;
  return new Map(rows.map(row => [row.id, { starred: row.starred, pinExpiresAt: row.expiry?.toISOString() ?? null }]));
}

export async function readTranscriptPollVotes(db: PrismaClient, binding: string, addresses: string[],
  polls: readonly MarkTarget[], now: Date): Promise<Map<string, ChatArchiveObjectStateEvent>> {
  if (!polls.length || !addresses.length) return new Map();
  const { knownWids } = await readRuntimeAccountIdentityEvidence(db, [binding]);
  if (!knownWids.size) return new Map();
  const rows = await db.$queryRaw<Array<Omit<ChatArchiveObjectStateEvent, 'payload' | 'eventKind'> & {
    documentId: string; payloadJson: unknown;
  }>>`
    SELECT source.id AS "documentId", vote.*
    FROM (VALUES ${Prisma.join(polls.map(poll => Prisma.sql`
      (${poll.searchDocumentId}, ${parseSerializedWhatsAppMessageId(poll.waMsgId)?.stanzaId ?? poll.waMsgId}, ${poll.fromMe}::boolean)`))})
      source(id, stanza, own)
    CROSS JOIN LATERAL (
      SELECT e.id, e."sourceWaMsgId", e."targetWaMsgId", e."actorWid", e."payloadJson",
        e."occurredAt", e."receivedAt", e.removed
      FROM "WaMessage" target
      JOIN "WaObjectStateEvent" e ON e."targetWaMessageId" = target.id
      WHERE target."runtimeBindingId" = ${binding} AND target."chatId" = ANY(${addresses}::text[])
        AND (${messageStanzaSql(Prisma.sql`target."waMsgId"`)}) = source.stanza AND target."fromMe" = source.own
        AND e."runtimeBindingId" = ${binding} AND e."eventKind" = 'POLL_VOTE'
        AND e."actorWid" = ANY(${[...knownWids]}::text[])
        AND e."occurredAt" <= ${now} AND (e."receivedAt" <= ${now} OR e."receivedAt" IS NULL)
      ORDER BY e."occurredAt" DESC, e."receivedAt" DESC NULLS LAST, e."sourceWaMsgId" COLLATE "C" DESC
      LIMIT 1
    ) vote`;
  return new Map(rows.flatMap(({ documentId, payloadJson, ...event }) => {
    const payload = pollVoteStateEventPayloadSchema.safeParse(payloadJson);
    return payload.success ? [[documentId, { ...event, eventKind: 'POLL_VOTE', payload: payload.data }] as const] : [];
  }));
}

function visibleTarget(now: Date) {
  return Prisma.sql`target."archiveDisposition" = 'user_content'
    AND target."messageType" NOT IN ('message_deleted', 'revoked')
    AND d."redactedAt" IS NULL AND (d."expiresAt" IS NULL OR d."expiresAt" > ${now})
    AND NOT EXISTS (
      SELECT 1 FROM "SensitiveMessageSuppression" suppressed
      WHERE suppressed."runtimeBindingId" = target."runtimeBindingId" AND suppressed."providerMessageId" IN (
        target."waMsgId", (${messageStanzaSql(Prisma.sql`target."waMsgId"`)}), quote."targetWaMsgId",
        (${messageStanzaSql(Prisma.sql`quote."targetWaMsgId"`)})
      )
    )`;
}

const sourceDocument = Prisma.sql`SELECT d.id`;

export function pinnedMessagesQuery(binding: string, addresses: string[], now: Date,
  authorizedCopy = sourceDocument) {
  const addressArray = Prisma.sql`ARRAY[${Prisma.join(addresses)}]::text[]`;
  const targetStanza = messageStanzaSql(Prisma.sql`r."targetWaMsgId"`);
  return Prisma.sql`
    SELECT resolved.id, resolved."previewId", pins.expiry
    FROM (
      SELECT m.id, r."targetWaMsgId", ${targetStanza} AS stanza, m.timestamp, ${pinExpiry()} AS expiry
      FROM "WaMessage" m
      JOIN "WaMessageReply" r ON r."waMessageId" = m.id
      LEFT JOIN "WaMessageSearchDocument" d ON d."waMessageId" = m.id
      WHERE m."runtimeBindingId" = ${binding} AND m."chatId" = ANY(${addressArray})
        AND m."messageType" = 'pin_in_chat' AND m."archivePinExpiresAt" > ${now}
        AND m.timestamp > ${new Date(now.getTime() - legacyPinDurationMs)}
    ) pins
    CROSS JOIN LATERAL (
      SELECT authorized.id, d.id AS "previewId"
      FROM "WaMessage" target
      JOIN "WaMessageSearchDocument" d ON d."waMessageId" = target.id
      LEFT JOIN "WaMessageReply" quote ON quote."waMessageId" = target.id
      CROSS JOIN LATERAL (${authorizedCopy}) authorized
      WHERE target."runtimeBindingId" = ${binding} AND target."chatId" = ANY(${addressArray})
        AND (${messageStanzaSql(Prisma.sql`target."waMsgId"`)}) = pins.stanza
        AND (pins."targetWaMsgId" = pins.stanza OR split_part(pins."targetWaMsgId", '_', 1) = target."fromMe"::text)
        AND ${visibleTarget(now)}
        AND NOT EXISTS (${latestNotice(binding, addressArray, Prisma.sql`pins.stanza`, Prisma.sql`target."fromMe"`, Prisma.sql`'message_deleted', 'revoked'`)})
        AND pins.id = (SELECT latest.id FROM (${latestNotice(binding, addressArray, Prisma.sql`pins.stanza`, Prisma.sql`target."fromMe"`, Prisma.sql`'pin_in_chat'`)}) latest)
      ORDER BY (target."waMsgId" = pins."targetWaMsgId") DESC, target.id
      LIMIT 1
    ) resolved
    WHERE pins.expiry > ${now}
    ORDER BY pins.timestamp DESC, pins.id DESC LIMIT 3`;
}

export interface StarCursor {
  observedAt: string;
  chatId: string;
  stanzaId: string;
  fromMe: boolean;
}

export const starredPageSize = 30;

export function starredMessagesQuery(binding: string, addresses: string[] | undefined, cursor: StarCursor | undefined, now: Date,
  authorizedCopy = sourceDocument) {
  const chatAddresses = addresses?.length ? Prisma.sql`ARRAY[${Prisma.join(addresses)}]::text[]`
    : Prisma.sql`ARRAY[s."chatId", replace(s."chatId", '@c.us', '@s.whatsapp.net'),
        replace(s."chatId", '@s.whatsapp.net', '@c.us')] || COALESCE(aliases.addresses, ARRAY[]::text[])`;
  const aliases = addresses?.length ? Prisma.empty : Prisma.sql`
    LEFT JOIN LATERAL (
      SELECT array_agg(DISTINCT address.wid) AS addresses
      FROM "WaIdentity" i
      JOIN LATERAL (
        SELECT i.wid UNION ALL SELECT a.wid FROM "WaIdentityAlias" a WHERE a."identityId" = i.id
      ) candidate ON true
      CROSS JOIN LATERAL (VALUES (candidate.wid),
        (replace(candidate.wid, '@c.us', '@s.whatsapp.net')),
        (replace(candidate.wid, '@s.whatsapp.net', '@c.us'))) address(wid)
      WHERE i.id = (
        SELECT CASE WHEN count(*) = 1 THEN min(identity.id) END
        FROM (
          SELECT a."identityId" AS id FROM "WaIdentityAlias" a WHERE a.wid = s."chatId"
          UNION SELECT own.id FROM "WaIdentity" own WHERE own.wid = s."chatId"
        ) identity
      ) AND candidate.wid ~ '@(lid|c[.]us|s[.]whatsapp[.]net)$'
    ) aliases ON right(s."chatId", 5) <> '@g.us'`;
  return Prisma.sql`
    SELECT resolved.id, resolved."previewId", resolved.title, s."observedAt", s."chatId", s."stanzaId", s."fromMe"
    FROM "WaMessageStar" s
    ${aliases}
    CROSS JOIN LATERAL (
      SELECT authorized.id, d.id AS "previewId", COALESCE(c."displayName", g."displayName") AS title
      FROM "WaMessage" target
      JOIN "WaMessageSearchDocument" d ON d."waMessageId" = target.id
      LEFT JOIN "WaMessageReply" quote ON quote."waMessageId" = target.id
      JOIN "WaChat" c ON c."runtimeBindingId" = d."runtimeBindingId" AND c."chatId" = d."chatId"
      LEFT JOIN "GroupRegistry" g ON g."runtimeBindingId" = c."runtimeBindingId" AND g."chatId" = c."chatId"
      CROSS JOIN LATERAL (${authorizedCopy}) authorized
      WHERE target."runtimeBindingId" = s."runtimeBindingId" AND target."chatId" = ANY(${chatAddresses})
        AND (${messageStanzaSql(Prisma.sql`target."waMsgId"`)}) = s."stanzaId" AND target."fromMe" = s."fromMe"
        AND ${visibleTarget(now)}
        AND NOT EXISTS (${latestNotice(binding, chatAddresses, Prisma.sql`s."stanzaId"`, Prisma.sql`s."fromMe"`, Prisma.sql`'message_deleted', 'revoked'`)})
      ORDER BY (target."chatId" = s."chatId") DESC, target.id
      LIMIT 1
    ) resolved
    WHERE s."runtimeBindingId" = ${binding} AND s.starred
      ${addresses?.length ? Prisma.sql`AND s."chatId" = ANY(${chatAddresses})` : Prisma.empty}
      AND NOT EXISTS (
        SELECT 1 FROM "WaMessageStar" newer
        WHERE newer."runtimeBindingId" = s."runtimeBindingId" AND newer."chatId" = ANY(${chatAddresses})
          AND newer."stanzaId" = s."stanzaId" AND newer."fromMe" = s."fromMe"
          AND (newer."observedAt" > s."observedAt" OR (newer."observedAt" = s."observedAt" AND newer."chatId" < s."chatId"))
      )
      ${cursor ? Prisma.sql`AND (s."observedAt", s."chatId", s."stanzaId", s."fromMe") <
        (${new Date(cursor.observedAt)}, ${cursor.chatId}, ${cursor.stanzaId}, ${cursor.fromMe})` : Prisma.empty}
    ORDER BY s."observedAt" DESC, s."chatId" DESC, s."stanzaId" DESC, s."fromMe" DESC
    LIMIT ${starredPageSize + 1}`;
}
