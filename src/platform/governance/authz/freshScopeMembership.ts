import type { GroupParticipantSnapshot } from '../../../../packages/plugin-sdk/src/transport';
import { isTransportGroupNotFoundError, isTransportGroupNotMemberError } from '../../../../packages/plugin-sdk/src/transport-errors';

interface ScopeParticipants {
  groups(scopeId: string): Promise<Array<{ groupWid: string }>>;
  snapshot(groupWid: string): Promise<GroupParticipantSnapshot>;
  onGroupAbsent?(groupWid: string): Promise<void>;
  /** A scope group the bot isn't a member of: its roster can't be read, so it is left out (fewer members, never more). */
  onGroupUnreadable?(groupWid: string): void;
}

export function createFreshScopeMembershipReader(deps: ScopeParticipants & {
  identity(wid: string): Promise<{ identityId: string }>;
}) {
  return createFreshScopeParticipantReader(deps, async wids => {
    const identities = await Promise.all(wids.map(deps.identity));
    return [...new Set(identities.map(identity => identity.identityId))].sort();
  });
}

/** Share only in-flight reads of authoritative WhatsApp rosters. */
export function createFreshScopeParticipantReader(
  deps: ScopeParticipants, resolve?: (wids: string[]) => Promise<string[]>
): (scopeId: string) => Promise<string[]> {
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
          if (isTransportGroupNotMemberError(error)) {
            deps.onGroupUnreadable?.(groupWid);
            return null;
          }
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
      return resolve ? resolve([...wids]) : [...wids];
    })().finally(() => { pending.delete(scopeId); });
    pending.set(scopeId, run);
    return run;
  };
}
