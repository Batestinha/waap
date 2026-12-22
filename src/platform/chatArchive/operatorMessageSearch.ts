import { Prisma } from '@prisma/client';
import { messageStanzaSql } from '../chatState/messageMarkerReads';

export const MESSAGE_SEARCH_PAGE = 20;
export const RECENT_MESSAGES_PER_BINDING = 1000;

export interface MessageSearchCursor {
  at: Date;
  id: string;
  snapshot: Date;
}

export function messageSearchPattern(query: string) {
  return '%' + query.replace(/[\\%_]/gu, '\\$&') + '%';
}

export function usesRecentMessageWindow(query: string) {
  return !/[\p{L}\p{N}]{3}/u.test(query);
}

export function messageSearchSnippet(text: string, query: string) {
  const match = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'iu').exec(text);
  if (!match) return { before: Array.from(text).slice(0, 160).join(''), match: '', after: '' };
  const head = Array.from(text.slice(0, match.index));
  const tail = Array.from(text.slice(match.index + match[0].length));
  return {
    before: (head.length > 56 ? '…' : '') + head.slice(-56).join(''),
    match: match[0],
    after: tail.slice(0, 90).join('') + (tail.length > 90 ? '…' : '')
  };
}

export interface MessageSearchRow {
  id: string;
  runtimeBindingId: string;
  chatId: string;
  title: string | null;
  timestamp: Date;
  authorWid: string | null;
  fromMe: boolean;
  searchText: string;
  total: number | null;
}

export type UnitSearchFilter = { threads: string[]; groups: string[]; unassigned: boolean };

export function operatorMessageSearchQuery(input: {
  unitFilter?: UnitSearchFilter | undefined;
  query: string;
  bindings: string[];
  addresses?: string[] | undefined;
  viewer?: string | undefined;
  snapshot: Date;
  cursor?: MessageSearchCursor | undefined;
  owner: Prisma.Sql;
  visible: Prisma.Sql;
  excludedChats: string[];
}) {
  const { query, bindings, addresses, viewer, snapshot, cursor, owner, visible, excludedChats } = input;
  const recent = usesRecentMessageWindow(query);
  const scope = addresses ? Prisma.sql`AND d."chatId" = ANY(${addresses}::text[])` : Prisma.empty;
  const chat = Prisma.sql`regexp_replace(d."chatId", '@c[.]us$', '@s.whatsapp.net')`;
  const unit = input.unitFilter;
  const membership = unit ? Prisma.sql`CASE WHEN d."chatId" LIKE '%@g.us'
    THEN d."chatId" = ANY(${unit.groups}::text[])
    ELSE (d."runtimeBindingId" || '|' || regexp_replace(regexp_replace(d."chatId", ':[0-9]+@', '@'), '@s[.]whatsapp[.]net$', '@c.us')) = ANY(${unit.threads}::text[]) END` : Prisma.empty;
  const unitClause = unit ? Prisma.sql`AND (${membership}) <> ${unit.unassigned}` : Prisma.empty;
  const sameChat = Prisma.sql`COALESCE(alias."identityId", legacy."identityId", person.id, hit."chatKey")`;
  const stanza = messageStanzaSql(Prisma.sql`m."waMsgId"`);
  // The short-term window uses a backward index scan per binding (or per alias in a single chat).
  const recentSource = addresses ? Prisma.sql`
      SELECT d.id FROM unnest(${bindings}::text[]) b(id) CROSS JOIN unnest(${addresses}::text[]) a(id)
      CROSS JOIN LATERAL (
        SELECT id FROM "WaMessageSearchDocument"
        WHERE "runtimeBindingId" = b.id AND "chatId" = a.id AND "firstArchivedAt" <= ${snapshot}
        ORDER BY timestamp DESC LIMIT ${RECENT_MESSAGES_PER_BINDING}
      ) d` : Prisma.sql`
      SELECT d.id FROM unnest(${bindings}::text[]) b(id)
      CROSS JOIN LATERAL (
        SELECT id FROM "WaMessageSearchDocument" WHERE "runtimeBindingId" = b.id AND "firstArchivedAt" <= ${snapshot}
        ORDER BY "firstArchivedAt" DESC LIMIT ${RECENT_MESSAGES_PER_BINDING}
      ) d`;
  return Prisma.sql`
    WITH ${recent ? Prisma.sql`recent AS MATERIALIZED (${recentSource}),` : Prisma.empty}
    candidates AS MATERIALIZED (
      SELECT d.id, d."runtimeBindingId", d."chatId", d.timestamp, d."authorWid", d."fromMe",
        ${chat} AS "chatKey", ${stanza} AS stanza
      FROM "WaMessageSearchDocument" d
      ${recent ? Prisma.sql`JOIN recent ON recent.id = d.id` : Prisma.empty}
      JOIN "WaMessage" m ON m.id = d."waMessageId"
      LEFT JOIN "WaMessageReply" reply ON reply."waMessageId" = m.id
      WHERE d."searchText" ILIKE ${messageSearchPattern(query)}
        AND d."firstArchivedAt" <= ${snapshot}
        AND d."runtimeBindingId" = ANY(${bindings}::text[]) ${scope} ${unitClause}
        AND d."chatId" <> ALL(${excludedChats}::text[])
        AND ${owner} AND ${visible}
        AND m."archiveDisposition" = 'user_content'
        AND m."messageType" NOT IN ('message_deleted', 'revoked')
    ), unique_hits AS (
      SELECT DISTINCT ON (${sameChat}, hit.stanza) hit.*
      FROM candidates hit
      LEFT JOIN "WaIdentityAlias" alias ON alias.wid = hit."chatKey"
      LEFT JOIN "WaIdentityAlias" legacy ON legacy.wid = regexp_replace(hit."chatKey", '@s[.]whatsapp[.]net$', '@c.us')
      LEFT JOIN "WaIdentity" person ON person.wid = hit."chatKey"
      WHERE NOT EXISTS (
        SELECT 1 FROM "WaMessageReply" r JOIN "WaMessage" notice ON notice.id = r."waMessageId"
        WHERE (${messageStanzaSql(Prisma.sql`r."targetWaMsgId"`)}) = hit.stanza
          AND notice."runtimeBindingId" = ANY(${bindings}::text[])
          AND (notice."runtimeBindingId" = hit."runtimeBindingId" OR right(hit."chatKey", 5) = '@g.us')
          AND (regexp_replace(notice."chatId", '@c[.]us$', '@s.whatsapp.net') = hit."chatKey"
            OR EXISTS (SELECT 1 FROM "WaIdentityAlias" a WHERE a.wid = notice."chatId" AND a."identityId" = ${sameChat}))
          AND notice."messageType" IN ('message_deleted', 'revoked')
      )
      AND NOT EXISTS (
        SELECT 1 FROM "JobRecord" j
        WHERE j.id = 'operator-archive-delete-' || encode(sha256(convert_to(array_to_json(
          ARRAY[COALESCE(${viewer ?? null}::text, hit."runtimeBindingId"), hit."chatKey", hit.stanza]
        )::text, 'UTF8')), 'hex') AND j.status = 'COMPLETED'
      )
      ORDER BY ${sameChat}, hit.stanza, hit.timestamp DESC, hit.id DESC
    ), counted AS (
      SELECT *, ${addresses ? Prisma.sql`count(*) OVER ()::int` : Prisma.sql`NULL::int`} AS total FROM unique_hits
    ), page AS (
      SELECT * FROM counted
      ${cursor ? Prisma.sql`WHERE (timestamp, id) < (${cursor.at}, ${cursor.id})` : Prisma.empty}
      ORDER BY timestamp DESC, id DESC LIMIT ${MESSAGE_SEARCH_PAGE + 1}
    )
    SELECT page.id, page."runtimeBindingId", page."chatId", page.timestamp, page."authorWid", page."fromMe",
      page.total, d."searchText", COALESCE(NULLIF(c."displayName", c."chatId"), g."displayName") AS title
    FROM page
    JOIN "WaMessageSearchDocument" d ON d.id = page.id
    JOIN "WaChat" c ON c."runtimeBindingId" = page."runtimeBindingId" AND c."chatId" = page."chatId"
    LEFT JOIN "GroupRegistry" g ON g.id = c."groupId"
    ORDER BY page.timestamp DESC, page.id DESC`;
}
