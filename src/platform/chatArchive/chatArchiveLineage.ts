import type { PrismaClient } from '@prisma/client';
import { crewRoleOf, readCrews } from '../governance/crews/crewRegistry';

/**
 * Archive succession (user 12-01: "a takeover should imply also taking over the prior employer's recorded chat
 * archive"). Messages stay filed under the bot that observed them; a bot that took over reads its predecessors'
 * archive as its own.
 *
 * Bot B succeeds bot A when a "Move a community" from A to B left A with no community (non-global scope): every
 * takeover moves all of the employer's communities first (a crew employer swap requires it). The chain is read
 * back from the current bot through the applied transfers, so A → B → A (a bot coming back) works too.
 *
 * A segment says whose copy of GROUP history to read for a period: the bot that was the employer then, so a group
 * both bots were in is never shown twice. Private chats are separate conversations per bot number, so every bot
 * in the chain contributes its private chats in full.
 */
export interface ArchiveLineageSegment {
  runtimeBindingId: string;
  /** Inclusive start; unset = from the beginning. */
  from?: Date | undefined;
  /** Exclusive end; unset = until now. */
  until?: Date | undefined;
}

type Db = Pick<PrismaClient, 'scopeAccountTransfer' | 'runtimeBinding' | 'botProfile'>;

/**
 * One community's group history while another bot owned it (12-01: T&M went MAG → GIZ → MAG; GIZ kept other
 * communities, so it never "succeeded" as a whole bot, and MAG's view lost GIZ's T&M messages). Read from that
 * bot's copy, for that community's group chats, in that window only.
 */
export interface ArchiveScopeSegment {
  runtimeBindingId: string;
  chatIds: string[];
  from?: Date | undefined;
  until?: Date | undefined;
}

const MAX_CHAIN = 10;

export async function archiveLineage(db: Db, runtimeBindingId: string): Promise<ArchiveLineageSegment[]> {
  const transfers = await db.scopeAccountTransfer.findMany({
    where: { status: 'applied', appliedAt: { not: null } },
    select: { fromBindingId: true, toBindingId: true, fromAccountId: true, appliedAt: true },
    orderBy: { appliedAt: 'asc' }
  });
  if (!transfers.length) return [{ runtimeBindingId }];
  const sources = [...new Set(transfers.map((transfer) => transfer.fromAccountId))];
  const owned = await db.botProfile.groupBy({
    by: ['whatsAppAccountId'],
    where: { whatsAppAccountId: { in: sources }, kind: { not: 'GLOBAL' } },
    _count: { _all: true }
  });
  const ownedNow = new Map(owned.map((row) => [row.whatsAppAccountId, row._count._all]));
  // Communities a binding owned right after each transfer = now, plus what left it later, minus what came later.
  const ownedAfter = (bindingId: string, accountId: string, index: number): number => {
    let count = ownedNow.get(accountId) ?? 0;
    for (const later of transfers.slice(index + 1)) {
      if (later.fromBindingId === bindingId) count += 1;
      if (later.toBindingId === bindingId) count -= 1;
    }
    return count;
  };
  const successions = transfers.flatMap((transfer, index) =>
    ownedAfter(transfer.fromBindingId, transfer.fromAccountId, index) <= 0
      ? [{ predecessor: transfer.fromBindingId, successor: transfer.toBindingId, at: transfer.appliedAt as Date }]
      : []);
  const segments: ArchiveLineageSegment[] = [];
  let current = runtimeBindingId;
  let until: Date | undefined;
  for (let step = 0; step < MAX_CHAIN; step += 1) {
    const previous = successions
      .filter((succession) => succession.successor === current && (!until || succession.at < until))
      .at(-1);
    if (!previous) break;
    segments.push({ runtimeBindingId: current, from: previous.at, ...(until ? { until } : {}) });
    current = previous.predecessor;
    until = previous.at;
  }
  segments.push({ runtimeBindingId: current, ...(until ? { until } : {}) });
  return segments;
}

/** Every bot in a lineage (for reads keyed by message, media or person rather than by time). */
export function lineageBindings(segments: readonly ArchiveLineageSegment[]): string[] {
  return [...new Set(segments.map((segment) => segment.runtimeBindingId))];
}

/**
 * The archive a bot reads (user 12-01: "make the crew all have access to each others archive's as a part of being
 * a crew"). In a crew every member reads the same crew archive: group history from the employer's chain (whoever
 * was the employer in each period), a worker's group copies only for groups that chain never saw, and every
 * member's private chats. Outside a crew it is the bot's own chain.
 */
export interface ArchiveView {
  segments: ArchiveLineageSegment[];
  /** Crew members outside `segments`: their private chats, and groups the segments' bots never saw. */
  extraBindings: string[];
  /** Group chats the segments' bots have; extra bindings' copies of these are left out. */
  primaryGroupChatIds: string[];
  /** Periods when another bot owned one of the anchor's communities (absent before 12-01 data). */
  scopeSegments?: ArchiveScopeSegment[] | undefined;
  /**
   * Group messages only another bot of the view observed (12-01: during MAG's WhatsApp restriction GIZ alone saw T&M's
   * groups, but MAG owned T&M on paper, so neither archive showed them). WaMessage ids; a group message has the same
   * WhatsApp id for every bot in the group, so a copy fills a gap only when no preferred copy of it exists.
   */
  gapFillMessageIds?: string[] | undefined;
  /**
   * Private chats a bot of the view had with another bot of the view that ranks before it (user 12-01: "no duplication
   * is justified; perhaps the employer's"): the conversation is kept once, from the higher-ranked bot's side.
   */
  hiddenPrivateChats?: Array<{ runtimeBindingId: string; chatIds: string[] }> | undefined;
}

/** At most this many gap-filling copies per view (a bounded `IN`); a view needing more keeps its period rule. */
export const ARCHIVE_GAP_FILL_LIMIT = 20_000;

const covers = (segments: readonly ArchiveLineageSegment[], bindingId: string, from: Date | undefined, until: Date | undefined) =>
  segments.some((segment) => segment.runtimeBindingId === bindingId &&
    (!segment.from || (from && from >= segment.from)) && (!segment.until || (until && until <= segment.until)));

/** Who owned each of the anchor's communities when, from the applied transfers; periods the lineage misses. */
async function scopeSegments(db: Db & Pick<PrismaClient, 'chatProfile'>, anchor: string, segments: readonly ArchiveLineageSegment[]): Promise<ArchiveScopeSegment[]> {
  const binding = await db.runtimeBinding.findUnique({ where: { id: anchor }, select: { whatsAppAccountId: true } });
  if (!binding) return [];
  const scopes = await db.botProfile.findMany({ where: { whatsAppAccountId: binding.whatsAppAccountId, kind: { not: 'GLOBAL' } }, select: { id: true } });
  if (!scopes.length) return [];
  const transfers = await db.scopeAccountTransfer.findMany({
    where: { status: 'applied', appliedAt: { not: null }, scopeId: { in: scopes.map((scope) => scope.id) } },
    select: { scopeId: true, fromBindingId: true, toBindingId: true, appliedAt: true }, orderBy: { appliedAt: 'asc' }
  });
  const result: ArchiveScopeSegment[] = [];
  for (const scope of scopes) {
    const moves = transfers.filter((transfer) => transfer.scopeId === scope.id);
    if (!moves.length) continue;
    const owners: Array<{ bindingId: string; from?: Date | undefined; until?: Date | undefined }> = [
      { bindingId: moves[0]!.fromBindingId, until: moves[0]!.appliedAt as Date },
      ...moves.map((move, index) => ({ bindingId: move.toBindingId, from: move.appliedAt as Date,
        ...(moves[index + 1] ? { until: moves[index + 1]!.appliedAt as Date } : {}) }))
    ];
    const others = owners.filter((owner) => owner.bindingId !== anchor && !covers(segments, owner.bindingId, owner.from, owner.until));
    if (!others.length) continue;
    const links = await db.chatProfile.findMany({ where: { botProfileId: scope.id }, select: { group: { select: { chatId: true } } } });
    const chatIds = [...new Set(links.map((link) => link.group.chatId).filter((chatId) => chatId.endsWith('@g.us')))];
    if (!chatIds.length) continue;
    for (const owner of others) result.push({ runtimeBindingId: owner.bindingId, chatIds, from: owner.from, until: owner.until });
  }
  return result;
}

/**
 * Copies held by the view's other bots (crew workers, community owners of other periods) of group chats the chain
 * also has, whose WhatsApp message the chain never stored. Among the other bots, a community's owner of another
 * period is preferred, then binding id order, so each message appears once.
 */
async function gapFillMessageIds(db: Pick<PrismaClient, '$queryRaw'>, chain: string[], others: string[], chatIds: string[]): Promise<string[]> {
  if (!others.length || !chatIds.length || typeof db.$queryRaw !== 'function') return [];
  // The stored id is <fromMe>_<chat>_<message id>_<participant>: the fromMe prefix is each bot's own point of view (a
  // message GIZ sent is true_… for GIZ and false_… for MAG), so the same message is the same chat and message id.
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    WITH keyed AS (
      SELECT m."id", m."runtimeBindingId", m."chatId",
        CASE WHEN m."waMsgId" ~ '^(true|false)_[^_]+_[^_]+' THEN split_part(m."waMsgId", '_', 3) ELSE m."waMsgId" END AS "messageKey"
      FROM "WaMessage" m
      WHERE m."chatId" = ANY(${chatIds}) AND m."runtimeBindingId" = ANY(${[...chain, ...others]})
    )
    SELECT e."id" FROM keyed e
    WHERE e."runtimeBindingId" = ANY(${others})
      AND NOT EXISTS (SELECT 1 FROM keyed p WHERE p."runtimeBindingId" = ANY(${chain}) AND p."chatId" = e."chatId" AND p."messageKey" = e."messageKey")
      AND NOT EXISTS (SELECT 1 FROM keyed q WHERE q."runtimeBindingId" = ANY(${others}) AND q."chatId" = e."chatId" AND q."messageKey" = e."messageKey"
        AND array_position(${others}::text[], q."runtimeBindingId") < array_position(${others}::text[], e."runtimeBindingId"))
    LIMIT ${ARCHIVE_GAP_FILL_LIMIT}`;
  return rows.map((row) => row.id);
}

/**
 * Each bot's own WhatsApp ids, as private chats store them: the authors of its own messages, without a device suffix
 * (219…:44@lid → 219…@lid) and with s.whatsapp.net written as c.us.
 */
async function botIdentities(db: Pick<PrismaClient, '$queryRaw'>, bindings: string[]): Promise<Map<string, Set<string>>> {
  const rows = await db.$queryRaw<Array<{ runtimeBindingId: string; wid: string }>>`
    SELECT "runtimeBindingId", regexp_replace(regexp_replace("authorWid", ':[0-9]+@', '@'), '@s[.]whatsapp[.]net$', '@c.us') AS wid
    FROM "WaMessage" WHERE "fromMe" AND "authorWid" IS NOT NULL AND "runtimeBindingId" = ANY(${bindings})
    GROUP BY 1, 2`;
  const identities = new Map<string, Set<string>>();
  for (const row of rows) identities.set(row.runtimeBindingId, (identities.get(row.runtimeBindingId) ?? new Set()).add(row.wid));
  return identities;
}

/** For each bot after the first, its private chats with a bot ranked before it (`ranked`: preferred first). */
export function hiddenPrivateChats(ranked: readonly string[], identities: ReadonlyMap<string, ReadonlySet<string>>): Array<{ runtimeBindingId: string; chatIds: string[] }> {
  return ranked.flatMap((bindingId, index) => {
    const own = identities.get(bindingId) ?? new Set<string>();
    const chatIds = [...new Set(ranked.slice(0, index).flatMap((earlier) => [...(identities.get(earlier) ?? [])]))].filter((wid) => !own.has(wid));
    return chatIds.length ? [{ runtimeBindingId: bindingId, chatIds }] : [];
  });
}

export async function archiveView(db: Db & Pick<PrismaClient, 'botSetting' | 'waChat' | 'chatProfile'> & Partial<Pick<PrismaClient, '$queryRaw'>>, runtimeBindingId: string, perspective: 'crew' | 'account' = 'crew'): Promise<ArchiveView> {
  const membership = crewRoleOf(await readCrews(db), runtimeBindingId);
  const anchor = membership ? membership.crew.employerBindingId : runtimeBindingId;
  const segments = await archiveLineage(db, anchor);
  const chain = new Set(lineageBindings(segments));
  const crewBindings = membership ? [membership.crew.employerBindingId, ...membership.crew.workers.map((worker) => worker.bindingId)] : [runtimeBindingId];
  const extraBindings = [...new Set([...crewBindings, runtimeBindingId])].filter((bindingId) => !chain.has(bindingId));
  const primaryGroupChatIds = extraBindings.length
    ? [...new Set((await db.waChat.findMany({ where: { runtimeBindingId: { in: [...chain] }, chatId: { endsWith: '@g.us' } }, select: { chatId: true } }))
      .map((chat) => chat.chatId))]
    : [];
  // Extra periods only add history; a failure here must not take the whole archive view down.
  const bySegment = await scopeSegments(db, anchor, segments).catch(() => [] as ArchiveScopeSegment[]);
  const segmentBindings = [...new Set(bySegment.map((segment) => segment.runtimeBindingId))].filter((bindingId) => !chain.has(bindingId));
  const others = [...segmentBindings, ...[...extraBindings].sort().filter((bindingId) => !segmentBindings.includes(bindingId))];
  const gapChats = [...new Set([...primaryGroupChatIds, ...bySegment.flatMap((segment) => segment.chatIds)])];
  // Like the scope segments, gap filling only adds history; it never takes the view down.
  const gapFill = db.$queryRaw ? await gapFillMessageIds(db as Pick<PrismaClient, '$queryRaw'>, [...chain], others, gapChats).catch(() => [] as string[]) : [];
  // An operator composing in a crew member's chat must see the copy that member can answer.
  const ranked = [...new Set([...(perspective === 'account' ? [runtimeBindingId] : []), ...chain, ...others])];
  const hidden = db.$queryRaw && ranked.length > 1
    ? hiddenPrivateChats(ranked, await botIdentities(db as Pick<PrismaClient, '$queryRaw'>, ranked).catch(() => new Map<string, Set<string>>()))
    : [];
  return { segments, extraBindings, primaryGroupChatIds, ...(bySegment.length ? { scopeSegments: bySegment } : {}),
    ...(gapFill.length ? { gapFillMessageIds: gapFill } : {}), ...(hidden.length ? { hiddenPrivateChats: hidden } : {}) };
}
