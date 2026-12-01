import type { PrismaClient } from '@prisma/client';
import type { GroupParticipant } from '../../../../packages/plugin-sdk/src/transport';

/**
 * Plugins' and the console's member reads (Core API 0.3.46). A live read that fails or takes too long (for example
 * while WhatsApp's group-control cooldown is open, 12-01 01:43Z) answers from the last synced roster instead, each
 * participant marked with `snapshotAt`, so a card shows the members it last saw rather than "can't read them".
 * Actions that change a group still read live: they don't use this.
 */
export const LIVE_ROSTER_TIMEOUT_MS = 8_000;

type Db = Pick<PrismaClient, 'groupRegistry' | 'identityAccessRecord'>;

export function participantsWithSyncedFallback(input: {
  db: Db;
  runtimeBindingId: string;
  live: (groupWid: string) => Promise<GroupParticipant[]>;
  timeoutMs?: number | undefined;
  logger?: { warn(object: unknown, message: string): void } | undefined;
}): (groupWid: string) => Promise<GroupParticipant[]> {
  return async (groupWid) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        input.live(groupWid),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('live roster read timed out')), input.timeoutMs ?? LIVE_ROSTER_TIMEOUT_MS); })
      ]);
    } catch (error) {
      const synced = await syncedRoster(input.db, input.runtimeBindingId, groupWid).catch(() => undefined);
      if (!synced) throw error;
      input.logger?.warn({ groupWid, members: synced.length, snapshotAt: synced[0]?.snapshotAt, error: error instanceof Error ? error.message : String(error) },
        'Live member read failed; answered from the synced roster');
      return synced;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

/** The roster the runtime last synced for a group (its managed-group access records), or undefined if never synced. */
export async function syncedRoster(db: Db, runtimeBindingId: string, groupWid: string): Promise<GroupParticipant[] | undefined> {
  const group = await db.groupRegistry.findUnique({
    where: { runtimeBindingId_chatId: { runtimeBindingId, chatId: groupWid } },
    select: { id: true, participantsSyncedAt: true }
  });
  if (!group?.participantsSyncedAt) return undefined;
  const records = await db.identityAccessRecord.findMany({
    where: { runtimeBindingId, groupId: group.id, active: true, sourceKind: { in: ['MANAGED_GROUP_MEMBER', 'MANAGED_GROUP_ADMIN'] } },
    select: { sourceKind: true, identity: { select: { wid: true } } }
  });
  const snapshotAt = group.participantsSyncedAt.toISOString();
  const byWid = new Map<string, GroupParticipant>();
  for (const record of records) {
    const wid = record.identity.wid;
    const admin = record.sourceKind === 'MANAGED_GROUP_ADMIN';
    const current = byWid.get(wid);
    byWid.set(wid, { wid, isAdmin: admin || Boolean(current?.isAdmin), isSuperAdmin: false, snapshotAt });
  }
  return [...byWid.values()];
}
