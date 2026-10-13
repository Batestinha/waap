import type { GroupParticipantSnapshot } from '../../../../packages/plugin-sdk/src/transport';
import { isTransportGroupNotFoundError } from '../../../../packages/plugin-sdk/src/transport-errors';

/** Membership evidence must originate at WhatsApp, not a newly dated database cache. */
export function createFreshScopeMembershipReader(deps: {
  groups(scopeId: string): Promise<Array<{ groupWid: string }>>;
  snapshot(groupWid: string): Promise<GroupParticipantSnapshot>;
  identity(wid: string): Promise<{ identityId: string }>;
  onGroupAbsent?(groupWid: string): Promise<void>;
}): (scopeId: string) => Promise<string[]> {
  const pending = new Map<string, Promise<string[]>>();
  return scopeId => {
    const existing = pending.get(scopeId);
    if (existing) return existing;
    const run = (async () => {
      const groups = await deps.groups(scopeId);
      const snapshots = await Promise.all([...new Set(groups.map(group => group.groupWid))].map(async groupWid => {
        try {
          return await deps.snapshot(groupWid);
        } catch (error) {
          if (!isTransportGroupNotFoundError(error) || !deps.onGroupAbsent) throw error;
          await deps.onGroupAbsent(groupWid);
          return null;
        }
      }));
      const wids = new Set<string>();
      for (const snapshot of snapshots) {
        if (!snapshot) continue;
        const age = Date.now() - snapshot.observedAt.getTime();
        if (snapshot.providerId !== 'whatsmeow' || !snapshot.botWid || !Number.isFinite(age) || age < -60_000 || age > 60_000) {
          throw new Error('Authoritative group membership is unavailable');
        }
        for (const participant of snapshot.participants) wids.add(participant.wid);
      }
      const identities = await Promise.all([...wids].map(deps.identity));
      return [...new Set(identities.map(identity => identity.identityId))].sort();
    })().finally(() => { pending.delete(scopeId); });
    pending.set(scopeId, run);
    return run;
  };
}
