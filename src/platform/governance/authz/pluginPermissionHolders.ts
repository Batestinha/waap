import { PermissionEffect, SubownerStatus, type PrismaClient } from '@prisma/client';
import type {
  PluginPermissionHolder,
  PluginPermissionHolderSource,
  PluginPermissionHoldersForScope
} from '../../../../packages/plugin-sdk/src/permission-holders';

type HolderDb = Pick<PrismaClient, 'permission' | 'permissionOverride' | 'roleAssignment' | 'subowner'>;

const SOURCE_ORDER: PluginPermissionHolderSource[] = ['owner', 'subowner', 'exception', 'role'];

export interface PluginPermissionHoldersDeps {
  db: HolderDb;
  whatsAppAccountId: string;
  runtimeBindingId: string;
  ownerIdentityId: () => Promise<string | null | undefined>;
  listEnabledScopes: (pluginId: string) => Promise<Array<{ scopeId: string }>>;
  /** Core API 0.3.77: people a plugin suspended from this permission in the scope's lineage; they hold nothing. */
  suspendedIdentityIds?: ((input: { scopeId: string; permission: string }) => Promise<ReadonlySet<string>>) | undefined;
  /** Bot Profiles v2: a unit belongs to no bot, so its grants are read without the account filter. */
  profilesV2?: (() => Promise<boolean>) | undefined;
  now?: (() => Date) | undefined;
}

/**
 * Plugin-facing reader for `context.permissionHoldersForScope`. It lists who passes the host's command
 * check for one of the plugin's own permissions in one scope, by the same rules as evaluatePolicySnapshot
 * and IdentityAccessService.getAccessPlanesForIdentity: the bound owner, active subowners, ALLOW exceptions and roles in exactly that
 * scope. A DENY exception in the scope denies even the owner there, so it removes the identity, and so does a
 * plugin-recorded suspension of anyone but the owner and subowners (Core API 0.3.77). Only for the plugin's declared
 * permissions and scopes where it is enabled.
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
      const inScope = await deps.profilesV2?.() ? { scopeId } : { scopeId, unit: { whatsAppAccountId: deps.whatsAppAccountId } };
      const [ownerIdentityId, subowners, exceptions, roles] = await Promise.all([
        deps.ownerIdentityId(),
        deps.db.subowner.findMany({
          where: { whatsAppAccountId: deps.whatsAppAccountId, status: SubownerStatus.ACTIVE },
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
            AND: [{ OR: [{ role: { humanOnly: false } }, { identity: { whatsAppAccount: null } }] }],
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
      for (const exception of exceptions) {
        if (exception.effect === PermissionEffect.ALLOW) add(exception.identityId, 'exception');
      }
      for (const role of roles) add(role.identityId, 'role');
      for (const exception of exceptions) {
        if (exception.effect === PermissionEffect.DENY) holders.delete(exception.identityId);
      }
      if (deps.suspendedIdentityIds && holders.size > 0) {
        // Suspensions never bind the owner or a subowner (the host refuses to record them, and one made earlier
        // stops counting once its person is appointed).
        const exempt = new Set([ownerIdentityId, ...subowners.map((subowner) => subowner.identityId)]);
        for (const identityId of await deps.suspendedIdentityIds({ scopeId, permission })) {
          if (!exempt.has(identityId)) holders.delete(identityId);
        }
      }

      return [...holders.entries()]
        .map(([identityId, sources]): PluginPermissionHolder => ({
          identityId,
          via: SOURCE_ORDER.filter((source) => sources.has(source))
        }))
        .sort((left, right) => left.identityId.localeCompare(right.identityId));
    };
}
