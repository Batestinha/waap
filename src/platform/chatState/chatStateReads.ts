import { Prisma, type PrismaClient } from '@prisma/client';
import type { InboxAccountFacts, InboxAccountRead } from '../governance/units/crewInbox';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';
import { chatAddresses } from './chatAddresses';
import { deliveryTick, type DeliveryTick } from './chatStateStore';

export const UNREAD_COUNT_LIMIT = 100;

function receiptStanzaId(messageId: string): string {
  return parseSerializedWhatsAppMessageId(messageId)?.stanzaId ?? messageId;
}

export async function transcriptDelivery(
  db: PrismaClient, bindingId: string, messages: Array<{ searchDocumentId: string; waMsgId: string }>,
): Promise<Map<string, DeliveryTick>> {
  if (!messages.length) return new Map();
  const ids = [...new Set(messages.map(message => receiptStanzaId(message.waMsgId)))];
  const deliveries = new Map((await db.waMessageDelivery.findMany({
    where: { runtimeBindingId: bindingId, waMsgId: { in: ids } },
    select: { waMsgId: true, deliveredAt: true, readAt: true }
  })).map(row => [row.waMsgId, row]));
  return new Map(messages.flatMap(message => {
    const delivery = deliveries.get(receiptStanzaId(message.waMsgId));
    return delivery ? [[message.searchDocumentId, deliveryTick(delivery)] as const] : [];
  }));
}

interface InboxFactRow {
  id: string;
  unreadCount: number | null;
  markedUnread: boolean | null;
  mentioned: boolean | null;
  pinned: boolean | null;
  muted: boolean | null;
  mutedUntil: Date | null;
  archived: boolean | null;
  own: boolean | null;
  hasDelivery: boolean;
  deliveredAt: Date | null;
  readAt: Date | null;
}

const requested = (input: string) => Prisma.sql`
    WITH requested AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${input}::jsonb)
        AS r(id text, binding text, addresses text[], preview text)
    )`;
const chatState = Prisma.sql`
    , facts AS MATERIALIZED (
      SELECT r.id, max(cs."readThroughAt") AS marker,
        (array_agg(cs."markedUnread" ORDER BY cs."markedUnreadAt" DESC, cs."chatId")
          FILTER (WHERE cs."markedUnreadAt" IS NOT NULL))[1] AS "markedUnread",
        (array_agg(cs."pinnedAt" IS NOT NULL ORDER BY cs."pinObservedAt" DESC, cs."chatId")
          FILTER (WHERE cs."pinObservedAt" IS NOT NULL))[1] AS pinned,
        count(cs."muteObservedAt") > 0 AS muted,
        (array_agg(cs."mutedUntil" ORDER BY cs."muteObservedAt" DESC, cs."chatId")
          FILTER (WHERE cs."muteObservedAt" IS NOT NULL))[1] AS "mutedUntil",
        (array_agg(cs.archived ORDER BY cs."archiveObservedAt" DESC, cs."chatId")
          FILTER (WHERE cs."archiveObservedAt" IS NOT NULL))[1] AS archived
      FROM requested r
      CROSS JOIN LATERAL unnest(r.addresses) AS address(id)
      JOIN "WaChatState" cs ON cs."runtimeBindingId" = r.binding AND cs."chatId" = address.id
      GROUP BY r.id
    )`;
const unreadCount = Prisma.sql`CASE WHEN facts.marker IS NOT NULL THEN LEAST(${UNREAD_COUNT_LIMIT}::int, unread.count) END`;
const unreadJoin = Prisma.sql`
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS count FROM (
        SELECT 1 FROM unnest(r.addresses) AS address(id)
        CROSS JOIN LATERAL (
          SELECT 1 FROM "WaMessage" m
          WHERE facts.marker IS NOT NULL AND m."runtimeBindingId" = r.binding AND m."chatId" = address.id
            AND m.timestamp > facts.marker AND NOT m."fromMe" AND m."archiveDisposition" = 'user_content'
          ORDER BY m.timestamp DESC
          LIMIT ${UNREAD_COUNT_LIMIT}
        ) AS address_messages
        LIMIT ${UNREAD_COUNT_LIMIT}
      ) AS bounded
    ) unread ON true`;

// One shared badge, including messages observed by just one participating account.
export async function sharedUnread(db:PrismaClient, chats:InboxAccountRead[]) {
  const targets=chats.flatMap(c=>c.readers?.flatMap(binding=>({chat:c.chatId,binding}))??[]);
  const result=new Map<string,{count:number;marker:string;first:string|null}>();
  if(!targets.length) return result;
  const rows=await db.$queryRaw<Array<{chat:string;marker:Date;count:number;first:string|null}>>`
    WITH members AS (
      SELECT t.chat,t.binding,s."readThroughAt" marker FROM jsonb_to_recordset(${JSON.stringify(targets)}::jsonb) AS t(chat text,binding text)
      JOIN "WaChatState" s ON s."chatId"=t.chat AND s."runtimeBindingId"=t.binding
      WHERE s."readThroughAt" IS NOT NULL
    )
    SELECT chat,min(marker) marker,least(100,count(DISTINCT stanza))::int count,
      (array_agg(msg ORDER BY sent,msg))[1] AS first
    FROM members LEFT JOIN LATERAL (
      SELECT m."waMsgId" msg,m.timestamp sent,
        CASE WHEN m."waMsgId" ~ '^(true|false)_[^_]+_[^_]+' THEN split_part(m."waMsgId",'_',3) ELSE m."waMsgId" END stanza
      FROM "WaMessage" m JOIN "WaMessageSearchDocument" d ON d."waMessageId"=m.id
      WHERE m."runtimeBindingId"=binding AND m."chatId"=chat AND m.timestamp>marker
        AND NOT m."fromMe" AND m."archiveDisposition"='user_content' AND d."redactedAt" IS NULL
        AND (d."expiresAt" IS NULL OR d."expiresAt">now())
      ORDER BY m.timestamp,m.id LIMIT 100
    ) unread ON true GROUP BY chat`;
  for(const row of rows) result.set(row.chat,{count:row.count,marker:row.marker.toISOString(),first:row.first});
  return result;
}

/** Capture the account marker and its count in the same read-only statement. */
export async function readOpeningUnread(db: PrismaClient, chat: InboxAccountRead) {
  const input = JSON.stringify([{ id: chat.chatId, binding: chat.bindingId, addresses: chatAddresses(chat) }]);
  const [row] = await db.$queryRaw<{ marker: Date | null; count: number | null }[]>`
    ${requested(input)}${chatState}
    SELECT facts.marker, ${unreadCount} AS count
    FROM requested r
    LEFT JOIN facts ON facts.id = r.id
    ${unreadJoin}`;
  if (row?.marker && row.count && row.count > 0) return { marker: row.marker.toISOString(), count: row.count };
  return undefined;
}

type InboxListRow = Pick<InboxFactRow, 'id' | 'markedUnread' | 'pinned' | 'muted' | 'mutedUntil' | 'archived' | 'unreadCount'>;

function listFacts(row: InboxListRow, now: number) {
  return {
    ...(row.markedUnread !== null ? { markedUnread: row.markedUnread } : {}),
    ...(row.pinned !== null ? { pinned: row.pinned } : {}),
    ...(row.muted ? { mutedUntil: row.mutedUntil && row.mutedUntil.getTime() > now ? row.mutedUntil.toISOString() : null } : {}),
    ...(row.archived !== null ? { archived: row.archived } : {})
  };
}

/** One SQL statement for the crew's chosen account/chat keys. Message ranges are scanned only for Unread. */
export async function readInboxListState(db: PrismaClient, chats: InboxAccountRead[], includeUnread: boolean): Promise<Map<string, InboxAccountFacts>> {
  if (!chats.length) return new Map();
  const input = JSON.stringify(chats.map(chat => ({ id: chat.chatId, binding: chat.bindingId, addresses: chatAddresses(chat) })));
  const rows = await db.$queryRaw<InboxListRow[]>`
    ${requested(input)}${chatState}
    SELECT r.id, facts."markedUnread", facts.pinned, facts.muted, facts."mutedUntil", facts.archived
      ${includeUnread ? Prisma.sql`, ${unreadCount} AS "unreadCount"` : Prisma.empty}
    FROM requested r
    LEFT JOIN facts ON facts.id = r.id
    ${includeUnread ? unreadJoin : Prisma.empty}`;
  const now = Date.now();
  const merged=includeUnread ? await sharedUnread(db,chats) : undefined;
  return new Map(rows.map(row => [row.id, {
    ...listFacts(row, now), ...(includeUnread ? { unreadCount: merged?.get(row.id)?.count ?? row.unreadCount } : {})
  }]));
}

/** Shared by the inbox and the PostgreSQL plan check, with the original bound parameters. */
export function inboxAccountFactsQuery(chats: InboxAccountRead[], includeUnread = true): Prisma.Sql {
  const input = JSON.stringify(chats.map(chat => ({
    id: chat.chatId, binding: chat.bindingId, addresses: chatAddresses(chat), preview: chat.searchDocumentId
  })));
  return Prisma.sql`
    ${requested(input)}${chatState}, account_addresses AS MATERIALIZED (
      SELECT rb.id, ARRAY(
        SELECT DISTINCT regexp_replace(wid, ':[0-9]+@', '@')
        FROM (
          SELECT a.wid UNION ALL SELECT s.wid UNION ALL SELECT i.wid
          UNION ALL SELECT ia.wid FROM "WaIdentityAlias" ia WHERE ia."identityId" = a."identityId"
        ) AS names(wid) WHERE wid IS NOT NULL
      ) AS wids
      FROM "RuntimeBinding" rb
      JOIN "WhatsAppAccount" a ON a.id = rb."whatsAppAccountId"
      JOIN "WhatsAppSession" s ON s.id = rb."whatsAppSessionId"
      LEFT JOIN "WaIdentity" i ON i.id = a."identityId"
      WHERE rb.id IN (SELECT binding FROM requested)
    )
    SELECT r.id,
      ${includeUnread ? unreadCount : Prisma.sql`NULL::int`} AS "unreadCount",
      facts."markedUnread", facts.pinned, facts.muted, facts."mutedUntil", facts.archived,
      CASE WHEN facts.marker IS NOT NULL THEN EXISTS (
        SELECT 1
        FROM "WaMessageSearchDocument" d
        JOIN "WaMessage" m ON m.id = d."waMessageId"
        JOIN "WaMessageMention" mention ON mention."searchDocumentId" = d.id
        WHERE d."runtimeBindingId" = r.binding AND d."chatId" = ANY(r.addresses)
          AND d.timestamp > facts.marker AND NOT d."fromMe" AND d."redactedAt" IS NULL
          AND (d."expiresAt" IS NULL OR d."expiresAt" > CURRENT_TIMESTAMP)
          AND m."archiveDisposition" = 'user_content'
          AND mention."mentionedWid" = ANY(account.wids || ARRAY(
            SELECT replace(wid, '@c.us', '@s.whatsapp.net') FROM unnest(account.wids) AS wid
            UNION SELECT replace(wid, '@s.whatsapp.net', '@c.us') FROM unnest(account.wids) AS wid
          ))
      ) END AS mentioned,
      (preview."runtimeBindingId" = r.binding AND preview."fromMe")
        OR regexp_replace(regexp_replace(preview."authorWid", ':[0-9]+@', '@'), '@s[.]whatsapp[.]net$', '@c.us')
          = ANY(ARRAY(SELECT replace(wid, '@s.whatsapp.net', '@c.us') FROM unnest(account.wids) AS wid)) AS own,
      delivery."waMsgId" IS NOT NULL AS "hasDelivery", delivery."deliveredAt", delivery."readAt"
    FROM requested r
    JOIN account_addresses account ON account.id = r.binding
    LEFT JOIN facts ON facts.id = r.id
    ${includeUnread ? unreadJoin : Prisma.empty}
    LEFT JOIN "WaMessageSearchDocument" d ON d.id = r.preview AND d."chatId" = ANY(r.addresses)
    LEFT JOIN "WaMessage" preview ON preview.id = d."waMessageId"
    LEFT JOIN "WaMessageDelivery" delivery ON delivery."runtimeBindingId" = r.binding
      AND delivery."waMsgId" = CASE WHEN preview."waMsgId" ~ '^(true|false)_[^_]+_[^_]+'
        THEN split_part(preview."waMsgId", '_', 3) ELSE preview."waMsgId" END
      AND delivery."chatId" = ANY(r.addresses)`;
}

/** One bounded set of account/chat ranges, selected by the inbox after paging. */
export async function readInboxAccountFacts(db: PrismaClient, chats: InboxAccountRead[], includeUnread = true): Promise<Map<string, InboxAccountFacts>> {
  if (!chats.length) return new Map();
  const rows = await db.$queryRaw<InboxFactRow[]>(inboxAccountFactsQuery(chats, includeUnread));
  const now = Date.now();
  const merged=includeUnread ? await sharedUnread(db,chats) : undefined;
  return new Map(rows.map(row => [row.id, {
    ...(includeUnread ? { unreadCount: merged?.get(row.id)?.count ?? row.unreadCount } : {}),
    ...listFacts(row, now),
    ...(row.mentioned !== null ? { mentioned: row.mentioned } : {}),
    ...(row.own && row.hasDelivery ? { delivery: deliveryTick(row) } : {})
  }]));
}
