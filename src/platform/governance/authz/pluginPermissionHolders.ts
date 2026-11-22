import { KnownAccessPlane, PermissionEffect, SubownerStatus, type PrismaClient } from '@prisma/client';
import type {
  PluginPermissionHolder,
  PluginPermissionHolderSource,
  PluginPermissionHoldersForScope
} from '../../../../packages/plugin-sdk/src/permission-holders';

type HolderDb = Pick<PrismaClient, 'permission' | 'permissionOverride' | 'roleAssignment' | 'subowner' | 'identityAccessRecord'>;

const SOURCE_ORDER: PluginPermissionHolderSource[] = ['owner', 'subowner', 'bot-admin', 'exception', 'role'];

export interface PluginPermissionHoldersDeps {
  db: HolderDb;
  whatsAppAccountId: string;
  runtimeBindingId: string;
  ownerIdentityId: () => Promise<string | null | undefined>;
  listEnabledScopes: (pluginId: string) => Promise<Array<{ scopeId: string }>>;
  now?: (() => Date) | undefined;
}

/**
 * Plugin-facing reader for `context.permissionHoldersForScope`. It lists who passes the host's command
 * check for one of the plugin's own permissions in one scope, by the same rules as evaluatePolicySnapshot
 * and IdentityAccessService.getAccessPlanesForIdentity: the bound owner, active subowners, active bot-admin
 * access records of this binding (in the scope or unscoped), ALLOW exceptions and roles in exactly that
 * scope. A DENY exception in the scope denies even the owner there, so it removes the identity. Only for
 * the plugin's declared permissions and scopes where it is enabled.
 */
export function createPluginPermissionHolders(deps: PluginPermissionHoldersDeps) {
  return (pluginId: string, declaredPermissions: readonly string[]): PluginPermissionHoldersForScope =>
    async ({ scopeId, permission }) => {
      if (!declaredPermissions.includes(permission)) {
        throw new Error(`Permission holders are only readable for the plugin's own declared permissions; ${permission} is not declared by ${pluginId}.`);
      }
      const enabled = await deps.listEnabledScopes(pluginId);
      if (!enabled.some((scope) => scope.scopeId === scopeId)) {
        throw new Error('Permission holders are only readable in scopes where the plugin is enabled.');
      }
      const row = await deps.db.permission.findUnique({ where: { action: permission }, select: { id: true } });
      // The host denies an unknown permission to everyone, the owner included.
      if (!row) return [];
      const now = deps.now?.() ?? new Date();
      const inScope = { scopeId, scope: { whatsAppAccountId: deps.whatsAppAccountId } };
      const [ownerIdentityId, subowners, botAdmins, exceptions, roles] = await Promise.all([
        deps.ownerIdentityId(),
        deps.db.subowner.findMany({
          where: { whatsAppAccountId: deps.whatsAppAccountId, status: SubownerStatus.ACTIVE },
          select: { identityId: true }
        }),
        deps.db.identityAccessRecord.findMany({
          where: {
            runtimeBindingId: deps.runtimeBindingId,
            plane: KnownAccessPlane.BOT_ADMIN,
            active: true,
            OR: [{ scopeId }, { scopeId: null }]
          },
          select: { identityId: true }
        }),
        deps.db.permissionOverride.findMany({
          where: { ...inScope, permissionId: row.id, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          select: { identityId: true, effect: true }
        }),
        deps.db.roleAssignment.findMany({
          where: {
            ...inScope,
            revokedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            role: { permissions: { some: { permissionId: row.id, effect: PermissionEffect.ALLOW } } }
          },
          select: { identityId: true }
        })
      ]);

      const holders = new Map<string, Set<PluginPermissionHolderSource>>();
      const add = (identityId: string | null | undefined, source: PluginPermissionHolderSource) => {
        if (!identityId) return;
        const sources = holders.get(identityId) ?? new Set<PluginPermissionHolderSource>();
        sources.add(source);
        holders.set(identityId, sources);
      };
      add(ownerIdentityId, 'owner');
      for (const subowner of subowners) add(subowner.identityId, 'subowner');
      for (const record of botAdmins) add(record.identityId, 'bot-admin');
      for (const exception of exceptions) {
        if (exception.effect === PermissionEffect.ALLOW) add(exception.identityId, 'exception');
      }
      for (const role of roles) add(role.identityId, 'role');
      for (const exception of exceptions) {
        if (exception.effect === PermissionEffect.DENY) holders.delete(exception.identityId);
      }

      return [...holders.entries()]
        .map(([identityId, sources]): PluginPermissionHolder => ({
          identityId,
          via: SOURCE_ORDER.filter((source) => sources.has(source))
        }))
        .sort((left, right) => left.identityId.localeCompare(right.identityId));
    };
}
