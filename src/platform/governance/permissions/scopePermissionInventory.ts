import { EnrollmentStatus, KnownAccessSourceKind, type PrismaClient } from '@prisma/client';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';

/** The permission editor must enumerate membership independently of existing grants or contacts. */
export async function scopePermissionInventory(db: PrismaClient, input: {
  scopeId: string;
  peopleOnly?: boolean;
  whatsAppAccountId: string;
  runtimeBindingId: string;
}) {
  const { scopeId, whatsAppAccountId, runtimeBindingId } = input;
  const resolver = new PluginScopeResolver(db, whatsAppAccountId, runtimeBindingId);
  const [scopeIds, effectiveGroups] = await Promise.all([
    resolver.resolveEffectiveScopeIds(scopeId),
    resolver.resolveGroupsForEffectiveScope(scopeId)
  ]);
  const now = new Date();
  const [overrides, assignments, roster, session, plugins, groups] = await Promise.all([
    db.permissionOverride.findMany({ where: { scopeId }, select: { identityId: true } }),
    db.roleAssignment.findMany({
      where: { scopeId, revokedAt: null, AND: [{ OR: [{ role: { humanOnly: false } }, { identity: { whatsAppAccount: null } }] }], OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      include: { role: { include: { permissions: { include: { permission: true } } } } }
    }),
    db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId, active: true,
        sourceKind: { in: [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER] },
        groupId: { in: effectiveGroups.map(group => group.groupId) },
        group: { is: { runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED } }
      },
      select: { identityId: true, sourceKind: true, group: { select: { id: true, displayName: true, chatId: true } } }
    }),
    db.whatsAppSession.findFirst({
      where: { runtimeBindings: { some: { id: runtimeBindingId } } }, select: { wid: true }
    }),
    db.pluginInstance.findMany({
      where: { botProfileId: { in: scopeIds }, botProfile: { whatsAppAccountId } },
      select: { pluginId: true, enabled: true }
    }),
    db.groupRegistry.findMany({
      where: {
        runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED,
        id: { in: [...new Set(effectiveGroups.map(group => group.groupId))] }
      },
      select: { displayName: true, participantSyncStatus: true, participantsSyncedAt: true }
    })
  ]);
  const addresses = new IdentityAddressService(db);
  const owner = session?.wid ? await addresses.findByWid(session.wid) : null;
  const memberships = new Map<string, Map<string, { groupId: string; name: string; admin: boolean }>>();
  for (const { identityId, group, sourceKind } of roster) {
    if (!group) continue;
    const byGroup = memberships.get(identityId) ?? new Map();
    const admin = sourceKind === KnownAccessSourceKind.MANAGED_GROUP_ADMIN || byGroup.get(group.id)?.admin === true;
    byGroup.set(group.id, { groupId: group.id, name: group.displayName || group.chatId, admin });
    memberships.set(identityId, byGroup);
  }
  const identities = await db.waIdentity.findMany({
    where: { ...(input.peopleOnly && { whatsAppAccount: null }), id: { in: [...new Set([...memberships.keys(), ...overrides.map(x => x.identityId), ...assignments.map(x => x.identityId)])] } },
    include: {
      subowners: { where: { whatsAppAccountId }, select: { status: true }, take: 1 }
    }
  });
  const resolvedAddresses = await addresses.resolvePersistedStableIdentities(identities.map(identity => identity.wid));
  const lidByIdentityId = new Map(resolvedAddresses.map(({ resolution }) => [resolution.identityId, resolution.lidWid ?? '']));
  return {
    scopeId,
    observedAt: now,
    groups,
    enabledPluginIds: [...new Set(plugins.filter(row => row.enabled).map(row => row.pluginId))],
    rows: identities.map(identity => {
      const roles = assignments.filter(row => row.identityId === identity.id);
      return {
        identityId: identity.id,
        displayName: identity.displayName,
        wid: identity.wid,
        lid: lidByIdentityId.get(identity.id) ?? '',
        currentManagedGroupMember: memberships.has(identity.id),
        memberships: [...(memberships.get(identity.id)?.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
        actorIsOwner: owner?.id === identity.id,
        actorIsSubowner: identity.subowners.some(row => row.status === 'ACTIVE'),
        actorRoles: roles.map(row => row.role.name),
        rolePermissions: roles.flatMap(row => row.role.permissions.map(grant => ({ action: grant.permission.action, effect: grant.effect }))),
        scopesAndRoles: [{ scopeId }]
      };
    })
  };
}
