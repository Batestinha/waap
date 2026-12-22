import { CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS } from './chatArchiveGroupAccess';
import { KnownAccessSourceKind, type PrismaClient } from '@prisma/client';
import { HOST_CONTRACTS, hostContractProvider, type HostContractManifest } from '../pluginRuntime/hostContracts';

export type MemberReader = (identityIds: string[], unitId?: string) => Promise<Set<string>>;
type Evidence = { chatId: string; member: boolean; hidden: boolean | null;
  former?: boolean; dismantledAt?: number | null;
  intervals?: Array<{ subject: number; start: number; end: number | null }> };

function isRecent(timestamp: Date | null | undefined, now: number): boolean {
  if (!timestamp) return false;
  const age = now - timestamp.getTime();
  return age >= 0 && age <= CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS;
}

/** A provider may only select chats in its enabled unit. No provider, no member reads. */
export function archiveMemberReader(db: PrismaClient, runtimeBindingId: string, manifests: readonly HostContractManifest[],
  enabled: (pluginId: string, unitId: string) => Promise<boolean>,
  query: (pluginId: string, serviceId: string, unitId: string, groups: Evidence[]) => Promise<{chatIds: string[]}>
): MemberReader {
  const provider = hostContractProvider(manifests, HOST_CONTRACTS.chatArchiveAccess);
  const dated = hostContractProvider(manifests, HOST_CONTRACTS.archiveMembership);
  return async (identityIds, unitId) => {
    const readable = new Set<string>();
    if (!provider?.serviceId || !identityIds.length) return readable;
    const membership = { runtimeBindingId, identityId: { in: identityIds }, active: true,
      sourceKind: { in: [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER] } };
    const exact = await db.groupRegistry.findMany({ where: { runtimeBindingId, accessRecords: { some: membership } }, select: { chatId: true } });
    if (!exact.length) return readable;
    const units = await db.unit.findMany({ where: { ...(unitId ? { id: unitId } : {}),
      chats: { some: { chatId: { in: exact.map(row => row.chatId) } } } },
      select: { id: true, chats: { select: { chatId: true } } } });
    for (const unit of units) {
      try {
        if (!await enabled(provider.pluginId, unit.id)) continue;
        const groups = await db.groupRegistry.findMany({
          // Retired subgroups (the bot left) stay in the unit's archive; their sharing is the provider's to decide (12-14).
          where: { runtimeBindingId, chatId: { in: unit.chats.map(link => link.chatId) }, standsAside: false, enrollmentStatus: { in: ['ENROLLED', 'LEFT'] } },
          select: { chatId: true, enrollmentStatus: true, participantSyncStatus: true, participantsSyncedAt: true,
            communityMetadata: { select: { isHidden: true, visibilityObservedAt: true } },
            accessRecords: { where: membership, select: { id: true, identityId: true } },
            chatProfiles: { select: { botProfileId: true, directlyAttached: true } } }
        });
        const instances = await db.pluginInstance.findMany({ where: { pluginId: provider.pluginId, enabled: true,
          botProfileId: { in: groups.flatMap(group => group.chatProfiles.map(link => link.botProfileId)) } }, select: { botProfileId: true } });
        const profiles = new Set(instances.map(instance => instance.botProfileId));
        const now = Date.now();
        const evidence: Evidence[] = groups.flatMap(group => {
          const direct = group.chatProfiles.filter(link => link.directlyAttached);
          const links = direct.length ? direct : group.chatProfiles;
          if (links.length !== 1 || !profiles.has(links[0]!.botProfileId)) return [];
          const visibility = group.communityMetadata;
          // A retired subgroup can't be observed any more: unless it was last seen hidden, it counts as visible (USER 12-14,
          // as before 12-13), and nobody is a verified member of it.
          if (group.enrollmentStatus === 'LEFT') return [{ chatId: group.chatId, member: false, hidden: visibility?.isHidden === true }];
          const hidden = visibility?.isHidden === true
            ? true
            : visibility?.isHidden === false && visibility.visibilityObservedAt ? false : null;
          const member = group.accessRecords.length > 0
            && group.participantSyncStatus === 'success'
            && isRecent(group.participantsSyncedAt, now);
          return [{ chatId: group.chatId, member, hidden }];
        });
        // Former chats (USER 12-14, "community members"): chats that left the unit (e.g. an event group that became its own
        // unit when the bot left) keep their history in the unit's archive, up to the day they left. Nobody is a verified
        // member of them; they count as visible unless last seen hidden, and the provider decides whether they are shared.
        const current = new Set([...unit.chats.map(link => link.chatId), ...evidence.map(group => group.chatId)]);
        const history = await db.waChatArchiveUnitLink.findMany({ where: { unitId: unit.id, chatId: { notIn: [...current] } },
          select: { chatId: true, isHidden: true, validUntil: true }, orderBy: [{ validUntil: 'desc' }, { id: 'desc' }] });
        const former = new Map<string, boolean>();
        for (const link of history) if (!former.has(link.chatId)) former.set(link.chatId, link.isHidden === true);
        for (const [chatId, hidden] of former) evidence.push({ chatId, member: false, hidden });
        if (!evidence.some(group => group.member)) continue;
        if (dated && dated.pluginId === provider.pluginId && dated.serviceId === provider.serviceId) {
          const [removed, periods] = await Promise.all([
            db.dismantledChat.findMany({ where: { chatId: { in: evidence.map(g => g.chatId) } },
              select: { chatId: true, dismantledAt: true } }),
            db.communityMembershipInterval.findMany({
              where: { runtimeBindingId, unitId: unit.id, identityId: { in: identityIds } },
              select: { chatId: true, identityId: true, startedAt: true, endedAt: true }
            })
          ]);
          const dates = new Map(removed.map(row => [row.chatId, row.dismantledAt.getTime()]));
          const byId = new Map(evidence.map(row => [row.chatId, row]));
          const roster = new Map(groups.map(g => [g.chatId, new Set(g.accessRecords.map(a => a.identityId))]));
          const left = new Set(groups.filter(g => g.enrollmentStatus === 'LEFT').map(g => g.chatId));
          for (const group of evidence) {
            group.dismantledAt = dates.get(group.chatId) ?? null;
            group.former = dates.has(group.chatId) || left.has(group.chatId) || former.has(group.chatId);
            if (group.former) group.member = false;
          }
          if (!evidence.some(group => group.member)) continue;
          for (const period of periods) {
            const group = byId.get(period.chatId);
            if (!group || (!period.endedAt && (!group.member || !roster.get(period.chatId)?.has(period.identityId)))) continue;
            const subject = identityIds.indexOf(period.identityId);
            if (subject >= 0) (group.intervals ??= []).push({ subject, start: period.startedAt.getTime(), end: period.endedAt?.getTime() ?? null });
          }
        }
        const answer = await query(provider.pluginId, provider.serviceId, unit.id, evidence);
        if (!Array.isArray(answer?.chatIds)) continue;
        const approved = new Set(answer.chatIds);
        for (const group of evidence) if (approved.has(group.chatId) && (group.member || group.hidden === false)) readable.add(group.chatId);
      } catch {
        // A failed provider cannot grant access, including during plugin upgrades.
      }
    }
    return readable;
  };
}
