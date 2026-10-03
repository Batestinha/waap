import { EnrollmentStatus, KnownAccessPlane, type PrismaClient } from '@prisma/client';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';
import { IdentityAccessService } from '../authz/accessPlanes';

/** The permission editor must enumerate membership independently of existing grants or contacts. */
export async function scopePermissionInventory(db: PrismaClient, input: {
  scopeId: string;
  whatsAppAccountId: string;
  runtimeBindingId: string;
}) {
  const { scopeId, whatsAppAccountId, runtimeBindingId } = input;
  const resolver = new PluginScopeResolver(db, whatsAppAccountId, runtimeBindingId);
  const access = new IdentityAccessService(db, whatsAppAccountId, runtimeBindingId);
  const [scopeIds, memberIds, effectiveGroups] = await Promise.all([
    resolver.resolveEffectiveScopeIds(scopeId),
    access.currentManagedGroupMemberIdentityIdsForScope(scopeId),
    resolver.resolveGroupsForEffectiveScope(scopeId)
  ]);
  const now = new Date();
  const [overrides, assignments, administrators, session, plugins, groups] = await Promise.all([
    db.permissionOverride.findMany({ where: { scopeId }, select: { identityId: true } }),
    db.roleAssignment.findMany({
      where: { scopeId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      include: { role: { include: { permissions: { include: { permission: true } } } } }
    }),
    db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId, active: true, plane: KnownAccessPlane.BOT_ADMIN,
        OR: [{ scopeId }, { scopeId: null }]
      }, select: { identityId: true }
    }),
    db.whatsAppSession.findFirst({
      where: { runtimeBindings: { some: { id: runtimeBindingId } } }, select: { wid: true }
    }),
    db.pluginInstance.findMany({
      where: { scopeId: { in: scopeIds }, scope: { whatsAppAccountId } },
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
  const identities = await db.waIdentity.findMany({
    where: { id: { in: [...new Set([...memberIds, ...overrides.map(x => x.identityId), ...assignments.map(x => x.identityId)])] } },
    include: {
      subowners: { where: { whatsAppAccountId }, select: { status: true }, take: 1 }
    }
  });
  const resolvedAddresses = await addresses.resolvePersistedStableIdentities(identities.map(identity => identity.wid));
  const lidByIdentityId = new Map(resolvedAddresses.map(({ resolution }) => [resolution.identityId, resolution.lidWid ?? '']));
  const memberSet = new Set(memberIds);
  const administratorSet = new Set(administrators.map(row => row.identityId));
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
        currentManagedGroupMember: memberSet.has(identity.id),
        actorIsOwner: owner?.id === identity.id,
        actorIsSubowner: identity.subowners.some(row => row.status === 'ACTIVE'),
        actorHasBotAdminAccessPlane: administratorSet.has(identity.id),
        actorRoles: roles.map(row => row.role.name),
        rolePermissions: roles.flatMap(row => row.role.permissions.map(grant => ({ action: grant.permission.action, effect: grant.effect }))),
        scopesAndRoles: [{ scopeId }]
      };
    })
  };
}
