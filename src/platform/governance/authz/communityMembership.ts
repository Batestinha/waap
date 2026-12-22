import type { Prisma } from '@prisma/client';
import { CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS } from '../../chatArchive/chatArchiveGroupAccess';

/** Reconcile only the differences from the previous complete roster. An admin change is not a departure. */
export async function reconcileCommunityRoster(db: Prisma.TransactionClient, input: {
  runtimeBindingId: string; chatId: string; unitId?: string | undefined; identityIds: string[];
  previous: Date | null; now: Date;
}) {
  const { runtimeBindingId, chatId, unitId, previous, now } = input;
  const open = await db.communityMembershipInterval.findMany({
    where: { runtimeBindingId, chatId, endedAt: null },
    select: { id: true, unitId: true, identityId: true, startedAt: true }
  });
  const continuity = previous && previous <= now && now.getTime() - previous.getTime() <= CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS;
  const pending = new Set(input.identityIds);
  const closing = new Map<number, string[]>();
  for (const interval of open) {
    if (interval.startedAt > now) continue;
    if (continuity && interval.unitId === unitId && pending.delete(interval.identityId)) continue;
    // A missing or stale observation cannot prove a bridge to the next roster.
    const cutoff = continuity ? now : previous && previous >= interval.startedAt ? previous : interval.startedAt;
    const ids = closing.get(cutoff.getTime()) ?? [];
    ids.push(interval.id);
    closing.set(cutoff.getTime(), ids);
  }
  for (const [timestamp, ids] of closing) {
    await db.communityMembershipInterval.updateMany({
      where: { id: { in: ids }, endedAt: null }, data: { endedAt: new Date(timestamp) }
    });
  }
  if (unitId && pending.size) await db.communityMembershipInterval.createMany({
    data: [...pending].map(identityId => ({ runtimeBindingId, unitId, chatId, identityId, startedAt: now })),
    skipDuplicates: true
  });
}
