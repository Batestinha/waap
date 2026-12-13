import { CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS } from './chatArchiveGroupAccess';
import type { PrismaClient } from '@prisma/client';
import { HOST_CONTRACTS, hostContractProvider, type HostContractManifest } from '../pluginRuntime/hostContracts';

export type MemberReader = (identityIds: string[], unitId?: string) => Promise<Set<string>>;
type Evidence = { chatId: string; member: boolean; hidden: boolean | null };

/** A provider may only select chats in its enabled unit. No provider, no member reads. */
export function archiveMemberReader(db: PrismaClient, runtimeBindingId: string, manifests: readonly HostContractManifest[],
  enabled: (pluginId: string, scopeId: string) => Promise<boolean>,
  query: (pluginId: string, serviceId: string, scopeId: string, groups: Evidence[]) => Promise<{chatIds: string[]}>
): MemberReader {
  const provider = hostContractProvider(manifests, HOST_CONTRACTS.chatArchiveAccess);
  return async (identityIds, unitId) => {
    const readable = new Set<string>();
    if (!provider?.serviceId || !identityIds.length) return readable;
    const membership = { runtimeBindingId, identityId: { in: identityIds }, active: true,
      sourceKind: { in: ['MANAGED_GROUP_ADMIN', 'MANAGED_GROUP_MEMBER'] as ('MANAGED_GROUP_ADMIN' | 'MANAGED_GROUP_MEMBER')[] } };
    const exact = await db.groupRegistry.findMany({ where: { runtimeBindingId, accessRecords: { some: membership } }, select: { chatId: true } });
    if (!exact.length) return readable;
    const units = await db.unit.findMany({ where: { ...(unitId ? { id: unitId } : {}),
      chats: { some: { chatId: { in: exact.map(row => row.chatId) } } } },
      select: { id: true, chats: { select: { chatId: true } } } });
    for (const unit of units) {
      try {
        if (!await enabled(provider.pluginId, unit.id)) continue;
        const groups = await db.groupRegistry.findMany({
          where: { runtimeBindingId, chatId: { in: unit.chats.map(link => link.chatId) }, standsAside: false, enrollmentStatus: 'ENROLLED' },
          select: { chatId: true, participantSyncStatus: true, participantsSyncedAt: true,
            communityMetadata: { select: { isHidden: true } },
            accessRecords: { where: membership, select: { id: true }, take: 1 },
            chatProfiles: { select: { botProfileId: true, directlyAttached: true } } }
        });
        const instances = await db.pluginInstance.findMany({ where: { pluginId: provider.pluginId, enabled: true,
          botProfileId: { in: groups.flatMap(group => group.chatProfiles.map(link => link.botProfileId)) } }, select: { botProfileId: true } });
        const profiles = new Set(instances.map(instance => instance.botProfileId));
        const evidence = groups.flatMap(group => {
          const direct = group.chatProfiles.filter(link => link.directlyAttached);
          const links = direct.length ? direct : group.chatProfiles;
          if (links.length !== 1 || !profiles.has(links[0]!.botProfileId)) return [];
          const hidden = group.communityMetadata?.isHidden ?? null;
          const member = group.accessRecords.length > 0 && group.participantSyncStatus === 'success' && Boolean(group.participantsSyncedAt)
            && Date.now() - group.participantsSyncedAt!.getTime() <= CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS;
          return [{ chatId: group.chatId, member, hidden }];
        });
        if (!evidence.some(group => group.member)) continue;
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
