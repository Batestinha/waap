import { Prisma, type PrismaClient } from '@prisma/client';
import { archiveLiveOverlap } from './chatArchiveLiveWindow';

export interface ArchiveBindingWindow {
  chatId: string;
  /** A scope keeps its old binding windows when a community moves to another bot. */
  runtimeBindingId: string;
  validFrom: Date | null;
  validUntil: Date | null;
}

type ArchiveOrder = 'asc' | 'desc';
export interface CanonicalArchiveFilters {
  snapshot?: Date | undefined;
  since?: string | undefined;
  until?: string | undefined;
  query?: string | undefined;
  titleMatches?: readonly string[] | undefined;
  timelineTargetKeys?: readonly string[] | undefined;
  includeLiveArrivals?: boolean | undefined;
  targetKeys?: readonly string[] | undefined;
  mediaOnly?: boolean | undefined;
  seek?: { at: Date; id: string; direction: 'lt' | 'gt' } | undefined;
}

export interface ArchiveDocumentRow {
  id: string;
  chatId: string;
  runtimeBindingId: string;
  messageKey: string;
  timestamp: Date;
  paginationTimestamp: Date;
}

/** Single-binding conversations keep the ordinary indexed Prisma queries. */
export function canonicalArchiveQuery(db: PrismaClient, windows: readonly ArchiveBindingWindow[], serving: string, now: Date) {
  const bindingsByChat = new Map<string, string>();
  for (const window of windows) {
    const binding = bindingsByChat.get(window.chatId);
    if (binding && binding !== window.runtimeBindingId) return new CanonicalArchiveQuery(db, windows, serving, now);
    bindingsByChat.set(window.chatId, window.runtimeBindingId);
  }
  return undefined;
}

const columns = Prisma.sql`id, "chatId", "runtimeBindingId", "messageKey", timestamp, "paginationTimestamp"`;

// Prisma binds JS dates as timestamptz. Archive columns store UTC without a timezone.
const utcTimestamp = (date: Date) => Prisma.sql`(${date}::timestamptz AT TIME ZONE 'UTC')`;

export class CanonicalArchiveQuery {
  constructor(
    private readonly db: PrismaClient,
    private readonly windows: readonly ArchiveBindingWindow[],
    private readonly serving: string,
    private readonly now: Date
  ) {}

  async count(filters: CanonicalArchiveFilters): Promise<number> {
    const [row] = await this.db.$queryRaw<Array<{ count: number }>>`
      ${this.canonical(filters.snapshot)}
      SELECT count(*)::int AS count FROM canonical WHERE ${this.filter(filters)}
    `;
    return row!.count;
  }

  page(filters: CanonicalArchiveFilters, order: ArchiveOrder, take: number, options?: { offset?: number; timestamp?: boolean }) {
    const column = options?.timestamp ? Prisma.sql`timestamp` : Prisma.sql`"paginationTimestamp"`;
    const direction = order === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    return this.db.$queryRaw<ArchiveDocumentRow[]>`
      ${this.canonical(filters.snapshot)}
      SELECT ${columns} FROM canonical WHERE ${this.filter(filters)}
      ORDER BY ${column} ${direction}, id ${direction}
      LIMIT ${take} OFFSET ${options?.offset ?? 0}
    `;
  }

  async document(id: string, filters: CanonicalArchiveFilters): Promise<ArchiveDocumentRow | undefined> {
    // IDs from previously rendered copies can still locate their canonical row.
    const [row] = await this.db.$queryRaw<ArchiveDocumentRow[]>`
      ${this.canonical(filters.snapshot)}
      SELECT ${columns} FROM canonical WHERE ${this.filter(filters)}
        AND ("chatId", "messageKey") IN (SELECT "chatId", "messageKey" FROM eligible WHERE id = ${id})
    `;
    return row;
  }

  async groups(filters: CanonicalArchiveFilters) {
    const rows = await this.db.$queryRaw<Array<{ chatId: string; count: number; first: Date; last: Date }>>`
      ${this.canonical(filters.snapshot)}
      SELECT "chatId", count(*)::int AS count, min(timestamp) AS first, max(timestamp) AS last
      FROM canonical WHERE ${this.filter(filters)} GROUP BY "chatId"
    `;
    return rows.map(({ chatId, count, first, last }) =>
      ({ chatId, _count: { _all: count }, _min: { timestamp: first }, _max: { timestamp: last } }));
  }

  /** Select the authorized copy first. Filters and cursor cuts belong outside the ranking.
   * The SQL key mirrors archiveMessageKey and runs only on rows in the selected binding windows. */
  private canonical(snapshot?: Date) {
    return Prisma.sql`
      WITH windows AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(this.windows.map(window => ({
          chat: window.chatId, binding: window.runtimeBindingId, starts: window.validFrom, ends: window.validUntil
        })))}::jsonb) AS w(chat text, binding text, starts timestamp, ends timestamp)
      ), eligible AS (
        SELECT d.id, d."chatId", d."runtimeBindingId", d.timestamp, d."paginationTimestamp",
               d."firstArchivedAt", d."searchText", m."hasMedia", m."fromMe", m."messageType", m."archiveViewOnce",
               CASE WHEN split_part(btrim(m."waMsgId"), '_', 2) = d."chatId"
                      AND btrim(m."waMsgId") ~ '^(true|false)_[^_]+_[^_]+(_.+)?$'
                    THEN split_part(btrim(m."waMsgId"), '_', 3)
                    ELSE btrim(m."waMsgId") END AS "messageKey"
        FROM "WaMessageSearchDocument" d
        JOIN windows w ON w.chat = d."chatId" AND w.binding = d."runtimeBindingId"
          AND (w.starts IS NULL OR d.timestamp >= w.starts) AND (w.ends IS NULL OR d.timestamp < w.ends)
        JOIN "WaMessage" m ON m.id = d."waMessageId"
        LEFT JOIN "WaMessageReply" r ON r."waMessageId" = m.id
        WHERE d."redactedAt" IS NULL AND (d."expiresAt" IS NULL OR d."expiresAt" > ${utcTimestamp(this.now)})
          ${snapshot ? Prisma.sql`AND d."firstArchivedAt" <= ${utcTimestamp(snapshot)}` : Prisma.empty}
          AND m."archiveDisposition" NOT IN ('technical_hidden', 'unsupported_diagnostic')
          AND NOT EXISTS (
            SELECT 1 FROM "SensitiveMessageSuppression" s
            WHERE s."runtimeBindingId" IN (SELECT binding FROM windows WHERE chat = d."chatId")
              AND s."providerMessageId" IN (m."waMsgId", split_part(m."waMsgId", '_', 3),
                r."targetWaMsgId", split_part(r."targetWaMsgId", '_', 3))
          )
      ), canonical AS (
        SELECT DISTINCT ON ("chatId", "messageKey") * FROM eligible
        ORDER BY "chatId", "messageKey", "fromMe" DESC, ("runtimeBindingId" = ${this.serving}) DESC, "firstArchivedAt", id
      )
    `;
  }

  private filter(filters: CanonicalArchiveFilters) {
    const conditions = [Prisma.sql`TRUE`];
    const dates = [];
    if (filters.since) dates.push(Prisma.sql`timestamp >= ${utcTimestamp(new Date(filters.since))}`);
    if (filters.until) dates.push(Prisma.sql`timestamp < ${utcTimestamp(new Date(filters.until))}`);
    if (dates.length) {
      const windows = [Prisma.join(dates, ' AND ')];
      if (filters.timelineTargetKeys?.length) {
        windows.push(Prisma.sql`"messageKey" = ANY(${filters.timelineTargetKeys}::text[])`);
      }
      if (filters.includeLiveArrivals && filters.since) {
        const { timestamp, firstArchivedAt } = archiveLiveOverlap(new Date(filters.since));
        windows.push(Prisma.sql`timestamp BETWEEN ${utcTimestamp(timestamp.gte)} AND ${utcTimestamp(timestamp.lte)}
          AND "firstArchivedAt" BETWEEN ${utcTimestamp(firstArchivedAt.gte)} AND ${utcTimestamp(firstArchivedAt.lte)}`);
      }
      conditions.push(Prisma.sql`(${Prisma.join(windows, ' OR ')})`);
    }
    if (filters.query) {
      const matches = Prisma.sql`"searchText" ILIKE ${'%' + filters.query + '%'}`;
      conditions.push(filters.titleMatches?.length
        ? Prisma.sql`(${matches} OR "chatId" = ANY(${filters.titleMatches}::text[]))` : matches);
    }
    if (filters.mediaOnly) conditions.push(Prisma.sql`"hasMedia"`);
    if (filters.targetKeys) conditions.push(Prisma.sql`
      "messageKey" = ANY(${filters.targetKeys}::text[])
      AND "archiveViewOnce" IS NOT TRUE AND "messageType" NOT IN ('message_deleted', 'revoked')
      AND NOT EXISTS (
        SELECT 1 FROM "WaMessage" notice
        JOIN "WaMessageReply" reply ON reply."waMessageId" = notice.id
        WHERE notice."chatId" = canonical."chatId"
          AND notice."runtimeBindingId" IN (SELECT binding FROM windows WHERE chat = canonical."chatId")
          AND notice."messageType" IN ('message_deleted', 'revoked')
          AND (CASE WHEN split_part(reply."targetWaMsgId", '_', 2) = canonical."chatId"
                     AND reply."targetWaMsgId" ~ '^(true|false)_[^_]+_[^_]+(_.+)?$'
                    THEN split_part(reply."targetWaMsgId", '_', 3)
                    ELSE reply."targetWaMsgId" END) = canonical."messageKey"
      )`);
    if (filters.seek) {
      const { at, id, direction } = filters.seek;
      const comparison = direction === 'lt' ? Prisma.sql`<` : Prisma.sql`>`;
      conditions.push(Prisma.sql`("paginationTimestamp", id) ${comparison} (${utcTimestamp(at)}, ${id})`);
    }
    return Prisma.join(conditions, ' AND ');
  }
}
