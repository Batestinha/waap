import { SubownerStatus, type PrismaClient } from '@prisma/client';
import { pluginOwnsRolePermission } from '../../../../packages/plugin-sdk/src/manifest';
import { DEFAULT_PERMISSION_ACTIONS } from '../authz/permissions';
import {
  MAX_SUSPENDED_PERMISSIONS,
  type PluginPermissionSuspension,
  type PluginPermissionSuspensionsForScope,
  type PluginSuspendablePermission,
  type PluginSuspendablePermissionsForScope
} from '../../../../packages/plugin-sdk/src/permission-suspensions';
import { prisma } from '../../db/prisma';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';
import { UnitResolver } from '../units/unitResolver';
import { usableUnitWhere } from '../units/sharedProfiles';

/**
 * Per-account switch (RuntimeSetting `{ enabled }`) an operator turns on, on the console Access page,
 * before any plugin may record a permission suspension on that bot. Off by default.
 */
export const PERMISSION_SUSPENSIONS_SETTING_KEY = 'access.permissionSuspensions';

/** A plugin's declared permissions, as the host knows them from its manifest. */
export interface PermissionOwnerManifest {
  pluginId: string;
  name?: string | undefined;
  requiredPermissions: readonly string[];
  operationPermissions?: ReadonlyArray<{ action: string; title?: string | undefined }> | undefined;
}

export interface PermissionOwner {
  pluginId: string;
  pluginName: string;
  title?: string | undefined;
}

export interface SuspendPermissionsInput {
  pluginId: string;
  scopeId: string;
  identityId: string;
  ref: string;
  permissions: readonly string[];
  endsAt?: Date | undefined;
  reason: string;
}

export interface RestorePermissionsInput {
  pluginId: string;
  scopeId: string;
  identityId: string;
  ref: string;
}

/** One suspension in force, as host checks and the console read it. */
export interface ActivePermissionSuspension {
  id: string;
  pluginId: string;
  ref: string;
  scopeId: string;
  identityId: string;
  permissions: string[];
  reason: string;
  startedAt: Date;
  endsAt?: Date | undefined;
}

type SuspensionDb = Pick<PrismaClient, 'permissionSuspension'>;

/**
 * The suspensions in force for these identities and permission, recorded in any of `scopeIds`
 * (the checked scope's lineage, so a suspension in a community scope covers its groups).
 * Returns nothing when the database predates the table (test doubles included).
 */
export async function activePermissionSuspensions(db: unknown, input: {
  runtimeBindingId: string;
  identityIds: readonly string[];
  scopeIds: readonly string[];
  permission?: string | undefined;
  now?: Date | undefined;
}): Promise<ActivePermissionSuspension[]> {
  const table = (db as Partial<SuspensionDb>).permissionSuspension;
  if (!table?.findMany || input.identityIds.length === 0 || input.scopeIds.length === 0) return [];
  const now = input.now ?? new Date();
  const rows = await table.findMany({
    where: {
      runtimeBindingId: input.runtimeBindingId,
      identityId: { in: [...new Set(input.identityIds)] },
      scopeId: { in: [...new Set(input.scopeIds)] },
      active: true,
      ...(input.permission ? { permissions: { has: input.permission } } : {}),
      OR: [{ endsAt: null }, { endsAt: { gt: now } }]
    },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }]
  });
  return rows.map(toActive);
}

/**
 * Host store of plugin-recorded permission suspensions. The plugin decides who is paused and why;
 * the host checks that the operator allows it, that the person is neither the owner nor a subowner,
 * and that each permission belongs to an installed plugin enabled in the scope's tree.
 */
export class PermissionSuspensionService {
  private readonly scopeResolver: Pick<PluginScopeResolver, 'resolveEffectiveScopeIds'>;
  private readonly units: Pick<UnitResolver, 'profilesMode' | 'profileInContext'>;

  constructor(
    private readonly deps: {
      manifests: () => readonly PermissionOwnerManifest[];
      ownerIdentityId: () => Promise<string | null | undefined>;
      scopeResolver?: Pick<PluginScopeResolver, 'resolveEffectiveScopeIds'> | undefined;
      /** Bot Profiles v2: scopes are units, and a unit's plugins are those of the profile this bot uses there. */
      units?: Pick<UnitResolver, 'profilesMode' | 'profileInContext'> | undefined;
      now?: (() => Date) | undefined;
    },
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.scopeResolver = deps.scopeResolver ?? new PluginScopeResolver(db, whatsAppAccountId, runtimeBindingId);
    this.units = deps.units ?? new UnitResolver(db, runtimeBindingId);
  }

  /** Whether an operator lets plugins suspend permissions on this bot. */
  async allowed(): Promise<boolean> {
    return permissionSuspensionsAllowed(this.db, this.whatsAppAccountId);
  }

  /** Who declares each permission a plugin may suspend: plugin permissions only, never core ones. */
  owners(): Map<string, PermissionOwner> {
    return permissionOwners(this.deps.manifests());
  }

  /** The permissions of plugins enabled in the scope's tree, which a plugin could suspend there. */
  async suspendable(scopeId: string): Promise<PluginSuspendablePermission[]> {
    // Bot Profiles v2: the plugins of the profile this bot uses in the unit (as the policy engine reads them).
    const profile = (await this.units.profilesMode()).v2 ? await this.units.profileInContext(scopeId) : undefined;
    const enabled = new Set((profile === null ? [] : await this.db.pluginInstance.findMany({
      where: profile
        ? { enabled: true, botProfileId: profile }
        : { enabled: true, botProfileId: { in: await this.scopeTree(scopeId) }, botProfile: { whatsAppAccountId: this.whatsAppAccountId } },
      select: { pluginId: true }
    })).map((row) => row.pluginId));
    return [...this.owners().entries()]
      .filter(([, owner]) => enabled.has(owner.pluginId))
      .map(([permission, owner]) => ({ permission, ...owner }))
      .sort((left, right) => left.pluginName.localeCompare(right.pluginName) || left.permission.localeCompare(right.permission));
  }

  async suspend(input: SuspendPermissionsInput): Promise<'recorded' | 'unchanged'> {
    const pluginId = requireText(input.pluginId, 'pluginId');
    const scopeId = requireText(input.scopeId, 'scopeId');
    const identityId = requireText(input.identityId, 'identityId');
    const ref = requireText(input.ref, 'ref').slice(0, 200);
    const reason = requireText(input.reason, 'reason').slice(0, 500);
    const permissions = [...new Set((Array.isArray(input.permissions) ? input.permissions : [])
      .map((permission) => typeof permission === 'string' ? permission.trim() : '').filter(Boolean))].sort();
    if (permissions.length === 0 || permissions.length > MAX_SUSPENDED_PERMISSIONS) {
      throw new Error(`A permission suspension names 1 to ${MAX_SUSPENDED_PERMISSIONS} permissions.`);
    }
    const now = this.now();
    const endsAt = input.endsAt ? new Date(input.endsAt) : undefined;
    if (endsAt && Number.isNaN(endsAt.getTime())) throw new Error('Permission suspension endsAt is not a date.');
    if (endsAt && endsAt.getTime() <= now.getTime()) throw new Error('Permission suspension endsAt is in the past.');
    if (!await this.allowed()) {
      throw new Error('Plugins may not suspend permissions on this bot. An operator can allow it in the console, under Settings → Bot access.');
    }
    await this.assertScopeAndIdentity(scopeId, identityId);
    if (await this.isOwnerOrSubowner(identityId)) {
      throw new Error("The bot's owner and subowners cannot have permissions suspended.");
    }
    const owners = this.owners();
    const unowned = permissions.filter((permission) => !owners.has(permission));
    if (unowned.length > 0) {
      throw new Error(`Only permissions that installed plugins declare can be suspended, never the host's own: ${unowned.join(', ')}.`);
    }
    const suspendable = new Set((await this.suspendable(scopeId)).map((entry) => entry.permission));
    const elsewhere = permissions.filter((permission) => !suspendable.has(permission));
    if (elsewhere.length > 0) {
      throw new Error(`These permissions belong to plugins that are not enabled here: ${elsewhere.join(', ')}.`);
    }

    const key = { runtimeBindingId_pluginId_ref: { runtimeBindingId: this.runtimeBindingId, pluginId, ref } };
    const existing = await this.db.permissionSuspension.findUnique({ where: key });
    if (existing && (existing.scopeId !== scopeId || existing.identityId !== identityId)) {
      throw new Error('Permission suspension ref already belongs to another identity or scope.');
    }
    const current = existing?.active && (!existing.endsAt || existing.endsAt.getTime() > now.getTime());
    if (current && sameIds(existing.permissions, permissions)
      && (existing.endsAt?.getTime() ?? null) === (endsAt?.getTime() ?? null)) {
      return 'unchanged';
    }
    await this.db.permissionSuspension.upsert({
      where: key,
      create: {
        runtimeBindingId: this.runtimeBindingId, pluginId, ref, scopeId, identityId, permissions, reason,
        startedAt: now, ...(endsAt ? { endsAt } : {})
      },
      update: {
        permissions, reason, endsAt: endsAt ?? null, active: true, endedAt: null, endedBy: null,
        ...(current ? {} : { startedAt: now })
      }
    });
    return 'recorded';
  }

  async restore(input: RestorePermissionsInput): Promise<'restored' | 'unchanged'> {
    const result = await this.db.permissionSuspension.updateMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        pluginId: requireText(input.pluginId, 'pluginId'),
        ref: requireText(input.ref, 'ref'),
        scopeId: requireText(input.scopeId, 'scopeId'),
        identityId: requireText(input.identityId, 'identityId'),
        active: true
      },
      data: { active: false, endedAt: this.now(), endedBy: 'plugin' }
    });
    return result.count > 0 ? 'restored' : 'unchanged';
  }

  /** The plugin's own suspensions in force in one scope, as the SDK reader returns them. */
  async ownForScope(pluginId: string, scopeId: string, filter: { identityId?: string | undefined; permission?: string | undefined } = {}): Promise<PluginPermissionSuspension[]> {
    const rows = await this.db.permissionSuspension.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId, pluginId, scopeId, active: true,
        ...(filter.identityId ? { identityId: filter.identityId } : {}),
        ...(filter.permission ? { permissions: { has: filter.permission } } : {}),
        OR: [{ endsAt: null }, { endsAt: { gt: this.now() } }]
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }]
    });
    return rows.map((row) => ({
      identityId: row.identityId,
      ref: row.ref,
      permissions: [...row.permissions],
      reason: row.reason,
      startedAt: row.startedAt,
      ...(row.endsAt ? { endsAt: row.endsAt } : {})
    }));
  }

  /** Suspensions in force for an identity in a scope's lineage, optionally for one permission. */
  async inForceFor(identityId: string, scopeId: string, permission?: string | undefined): Promise<ActivePermissionSuspension[]> {
    return activePermissionSuspensions(this.db, {
      runtimeBindingId: this.runtimeBindingId,
      identityIds: [identityId],
      scopeIds: await this.lineage(scopeId),
      ...(permission ? { permission } : {}),
      now: this.now()
    });
  }

  /** Everyone suspended from one permission in a scope's lineage. */
  async suspendedIdentityIds(scopeId: string, permission: string): Promise<Set<string>> {
    const rows = await this.db.permissionSuspension.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        scopeId: { in: await this.lineage(scopeId) },
        permissions: { has: permission },
        active: true,
        OR: [{ endsAt: null }, { endsAt: { gt: this.now() } }]
      },
      select: { identityId: true }
    });
    return new Set(rows.map((row) => row.identityId));
  }

  /** The scope's lineage: the scope, its ancestors and the community scopes it inherits from. */
  async lineage(scopeId: string): Promise<string[]> {
    try {
      return await this.scopeResolver.resolveEffectiveScopeIds(scopeId);
    } catch {
      return [scopeId];
    }
  }

  private async scopeTree(scopeId: string): Promise<string[]> {
    const ids = new Set(await this.lineage(scopeId));
    ids.add(scopeId);
    let frontier = [scopeId];
    while (frontier.length > 0) {
      const children = await this.db.botProfile.findMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, parentScopeId: { in: frontier } },
        select: { id: true }
      });
      frontier = children.map((child) => child.id).filter((id) => !ids.has(id));
      frontier.forEach((id) => ids.add(id));
    }
    return [...ids];
  }

  private async isOwnerOrSubowner(identityId: string): Promise<boolean> {
    if ((await this.deps.ownerIdentityId()) === identityId) return true;
    const subowner = await this.db.subowner.findFirst({
      where: { whatsAppAccountId: this.whatsAppAccountId, identityId, status: SubownerStatus.ACTIVE },
      select: { id: true }
    });
    return Boolean(subowner);
  }

  private async assertScopeAndIdentity(scopeId: string, identityId: string): Promise<void> {
    const [scope, identity] = await Promise.all([
      // Bot Profiles v2: the scope is a unit, whichever bot set it up.
      (await this.units.profilesMode()).v2
        ? this.db.unit.findFirst({ where: { id: scopeId, ...usableUnitWhere(this.whatsAppAccountId) }, select: { id: true } })
        : this.db.botProfile.findFirst({ where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId }, select: { id: true } }),
      this.db.waIdentity.findUnique({ where: { id: identityId }, select: { id: true } })
    ]);
    if (!scope) throw new Error('Permission suspension scope is not part of this WhatsApp account.');
    if (!identity) throw new Error('Permission suspension identity is unknown.');
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

/**
 * The host's own governance permissions (permission.*, plugin.*, audit, ops, scope management): never suspendable,
 * even when a plugin declares one. `assistant.allowed` is a core permission too, but it only lets a person use the
 * assistant, so a plugin that declares it may suspend it like any plugin permission.
 */
const HOST_GOVERNANCE_PERMISSIONS: ReadonlySet<string> = new Set(
  DEFAULT_PERMISSION_ACTIONS.filter((action) => action !== 'assistant.allowed')
);

/**
 * Which plugin each suspendable permission belongs to: every permission an installed plugin declares, except the
 * host's governance permissions. Plugins may name permissions outside their namespace (`events.manage`); when two
 * declare one, the plugin whose namespace it is wins, else the first plugin id.
 */
export function permissionOwners(manifests: readonly PermissionOwnerManifest[]): Map<string, PermissionOwner> {
  const owners = new Map<string, PermissionOwner & { namespaced: boolean }>();
  for (const manifest of [...manifests].sort((left, right) => left.pluginId.localeCompare(right.pluginId))) {
    const titles = new Map((manifest.operationPermissions ?? []).map((operation) => [operation.action, operation.title]));
    for (const permission of manifest.requiredPermissions) {
      if (HOST_GOVERNANCE_PERMISSIONS.has(permission)) continue;
      const namespaced = pluginOwnsRolePermission(manifest.pluginId, permission);
      const current = owners.get(permission);
      if (current && (current.namespaced || !namespaced)) continue;
      const title = titles.get(permission)?.trim();
      owners.set(permission, {
        pluginId: manifest.pluginId,
        pluginName: manifest.name?.trim() || manifest.pluginId,
        ...(title ? { title } : {}),
        namespaced
      });
    }
  }
  return new Map([...owners].map(([permission, { namespaced: _namespaced, ...owner }]) => [permission, owner]));
}

/** Whether an operator turned on permission suspensions for this account (the account row wins over a global one). */
export async function permissionSuspensionsAllowed(db: Pick<PrismaClient, 'runtimeSetting'>, whatsAppAccountId: string): Promise<boolean> {
  const row = await db.runtimeSetting.findUnique({
    where: { whatsAppAccountId_key: { whatsAppAccountId, key: PERMISSION_SUSPENSIONS_SETTING_KEY } }
  }) ?? await db.runtimeSetting.findFirst({
    where: { whatsAppAccountId: null, key: PERMISSION_SUSPENSIONS_SETTING_KEY },
    orderBy: { updatedAt: 'desc' }
  });
  const value = row?.valueJson;
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && (value as { enabled?: unknown }).enabled === true);
}

export async function setPermissionSuspensionsAllowed(db: Pick<PrismaClient, 'runtimeSetting'>, whatsAppAccountId: string, enabled: boolean): Promise<void> {
  await db.runtimeSetting.upsert({
    where: { whatsAppAccountId_key: { whatsAppAccountId, key: PERMISSION_SUSPENSIONS_SETTING_KEY } },
    create: {
      whatsAppAccountId, key: PERMISSION_SUSPENSIONS_SETTING_KEY, valueJson: { enabled },
      description: 'Lets plugins that declare permission.suspend revoke people\'s permissions (console Access page).'
    },
    update: { valueJson: { enabled } }
  });
}

/** Ends one suspension from the console. Returns whether it was in force. */
export async function liftPermissionSuspension(db: Pick<PrismaClient, 'permissionSuspension'>, input: {
  runtimeBindingId: string;
  id: string;
  now?: Date | undefined;
}): Promise<boolean> {
  const result = await db.permissionSuspension.updateMany({
    where: { id: requireText(input.id, 'id'), runtimeBindingId: input.runtimeBindingId, active: true },
    data: { active: false, endedAt: input.now ?? new Date(), endedBy: 'operator' }
  });
  return result.count > 0;
}

/** Plugin-facing reader: the calling plugin's own suspensions, only in scopes where it is enabled. */
export function pluginPermissionSuspensionsReader(input: {
  pluginId: string;
  suspensions: Pick<PermissionSuspensionService, 'ownForScope'>;
  enabledFor: (scopeId: string) => Promise<boolean>;
}): PluginPermissionSuspensionsForScope {
  return async (scopeId, filter = {}) => {
    if (!await input.enabledFor(scopeId)) {
      throw new Error('Permission suspensions are only readable in scopes where the plugin is enabled.');
    }
    return input.suspensions.ownForScope(input.pluginId, scopeId, filter);
  };
}

/** Plugin-facing reader: what could be suspended in a scope where the plugin is enabled. */
export function pluginSuspendablePermissionsReader(input: {
  suspensions: Pick<PermissionSuspensionService, 'allowed' | 'suspendable'>;
  enabledFor: (scopeId: string) => Promise<boolean>;
}): PluginSuspendablePermissionsForScope {
  return async (scopeId) => {
    if (!await input.enabledFor(scopeId)) {
      throw new Error('Suspendable permissions are only readable in scopes where the plugin is enabled.');
    }
    const [allowed, permissions] = await Promise.all([input.suspensions.allowed(), input.suspensions.suspendable(scopeId)]);
    return { allowed, permissions };
  };
}

/**
 * The loaded plugins' manifests, named as their packages are. A packaged plugin may declare its name only in
 * wa-plugin.json, and its people should read "Weather", not "official.weather".
 */
export function loadedPermissionOwnerManifests(
  records: ReadonlyArray<{ plugin: { manifest: PermissionOwnerManifest }; packageName?: string | undefined }>
): PermissionOwnerManifest[] {
  return records.map(({ plugin: { manifest }, packageName }) =>
    manifest.name?.trim() || !packageName?.trim() ? manifest : { ...manifest, name: packageName.trim() });
}

/** The installed packages' declared permissions, with names, for processes that load no plugins. */
export async function installedPermissionOwnerManifests(db: Pick<PrismaClient, 'pluginInstallation'>): Promise<PermissionOwnerManifest[]> {
  const installations = await db.pluginInstallation.findMany({ where: { status: 'INSTALLED' }, select: { pluginId: true, packageManifestJson: true } });
  return installations.flatMap((row) => permissionOwnerManifestFromJson(row.pluginId, row.packageManifestJson) ?? []);
}

/** A permission as people read it: its title, else its plugin's name; undefined when no installed plugin declares it. */
export async function installedPermissionTitle(db: Pick<PrismaClient, 'pluginInstallation'>, permission: string): Promise<string | undefined> {
  const owner = permissionOwners(await installedPermissionOwnerManifests(db)).get(permission);
  return owner?.title ?? owner?.pluginName;
}

/** Installed packages' declared permissions, for processes that load no plugins (the console). */
export function permissionOwnerManifestFromJson(pluginId: string, value: unknown): PermissionOwnerManifest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const manifest = value as Record<string, unknown>;
  const strings = (entry: unknown) => Array.isArray(entry) ? entry.filter((item): item is string => typeof item === 'string') : [];
  const operations = Array.isArray(manifest.operationPermissions) ? manifest.operationPermissions.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const operation = entry as Record<string, unknown>;
    return typeof operation.action === 'string'
      ? [{ action: operation.action, ...(typeof operation.title === 'string' ? { title: operation.title } : {}) }]
      : [];
  }) : [];
  return {
    pluginId,
    ...(typeof manifest.name === 'string' ? { name: manifest.name } : {}),
    requiredPermissions: strings(manifest.requiredPermissions),
    operationPermissions: operations
  };
}

function toActive(row: {
  id: string; pluginId: string; ref: string; scopeId: string; identityId: string; permissions: string[];
  reason: string; startedAt: Date; endsAt: Date | null;
}): ActivePermissionSuspension {
  return {
    id: row.id,
    pluginId: row.pluginId,
    ref: row.ref,
    scopeId: row.scopeId,
    identityId: row.identityId,
    permissions: [...row.permissions],
    reason: row.reason,
    startedAt: row.startedAt,
    ...(row.endsAt ? { endsAt: row.endsAt } : {})
  };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.length === sortedRight.length && sortedLeft.every((id, index) => id === sortedRight[index]);
}

function requireText(value: string, field: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(`Permission suspension ${field} is required.`);
  return trimmed;
}

/** One suspension as the console Access page shows it. */
export interface ConsolePermissionSuspension {
  id: string;
  pluginId: string;
  pluginName: string;
  scopeId: string;
  scopeName: string;
  identityId: string;
  wid: string;
  displayName?: string | null | undefined;
  permissions: Array<{ action: string; title?: string | undefined; pluginName?: string | undefined }>;
  reason: string;
  startedAt: Date;
  endsAt?: Date | undefined;
}

/** Every suspension in force on a bot, with readable names, for the console. */
export async function listPermissionSuspensionsForConsole(
  db: Pick<PrismaClient, 'permissionSuspension' | 'pluginInstallation'>,
  input: { runtimeBindingId: string; now?: Date | undefined }
): Promise<ConsolePermissionSuspension[]> {
  const [rows, manifests] = await Promise.all([
    db.permissionSuspension.findMany({
      where: { runtimeBindingId: input.runtimeBindingId, active: true, OR: [{ endsAt: null }, { endsAt: { gt: input.now ?? new Date() } }] },
      include: { unit: { select: { name: true } }, identity: { select: { wid: true, displayName: true } } },
      orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
      take: 500
    }),
    installedPermissionOwnerManifests(db)
  ]);
  const pluginNames = new Map(manifests.map((manifest) => [manifest.pluginId, manifest.name?.trim() || manifest.pluginId]));
  const owners = permissionOwners(manifests);
  return rows.map((row) => ({
    id: row.id,
    pluginId: row.pluginId,
    pluginName: pluginNames.get(row.pluginId) ?? row.pluginId,
    scopeId: row.scopeId,
    scopeName: row.unit.name,
    identityId: row.identityId,
    wid: row.identity.wid,
    displayName: row.identity.displayName,
    permissions: row.permissions.map((action) => {
      const owner = owners.get(action);
      return { action, ...(owner?.title ? { title: owner.title } : {}), ...(owner ? { pluginName: owner.pluginName } : {}) };
    }),
    reason: row.reason,
    startedAt: row.startedAt,
    ...(row.endsAt ? { endsAt: row.endsAt } : {})
  }));
}
