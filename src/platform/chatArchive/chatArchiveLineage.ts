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

type Db = Pick<PrismaClient, 'scopeAccountTransfer' | 'runtimeBinding' | 'scope'>;

const MAX_CHAIN = 10;

export async function archiveLineage(db: Db, runtimeBindingId: string): Promise<ArchiveLineageSegment[]> {
  const transfers = await db.scopeAccountTransfer.findMany({
    where: { status: 'applied', appliedAt: { not: null } },
    select: { fromBindingId: true, toBindingId: true, fromAccountId: true, appliedAt: true },
    orderBy: { appliedAt: 'asc' }
  });
  if (!transfers.length) return [{ runtimeBindingId }];
  const sources = [...new Set(transfers.map((transfer) => transfer.fromAccountId))];
  const owned = await db.scope.groupBy({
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
}

export async function archiveView(db: Db & Pick<PrismaClient, 'botSetting' | 'waChat'>, runtimeBindingId: string): Promise<ArchiveView> {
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
  return { segments, extraBindings, primaryGroupChatIds };
}
