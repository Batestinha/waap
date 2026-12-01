import { KnownAccessPlane, PermissionEffect, Prisma, ScopeKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { DEFAULT_PERMISSION_ACTIONS, DEFAULT_ROLES, ROLE_DESCRIPTIONS, ROLE_PERMISSION_GRANTS } from '../authz/permissions';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { PolicyEngine } from '../authz/policyEngine';
import { IdentityAccessService } from '../authz/accessPlanes';
import { formatUserLabel } from '../../identity/userLabel';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { ensureWhatsAppAccount, resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import type { TranslateFn } from '../../i18n';

export type PermissionInspectionFilter =
  | { kind: 'identity'; value: string }
  | { kind: 'query'; value: string };

export interface RoleAssignmentSummary {
  id: string;
  principalWid: string;
  principalDisplayName?: string | null | undefined;
  roleName: string;
  scopeId: string;
  scopeName: string;
  grantedByWid?: string | undefined;
  grantedByDisplayName?: string | null | undefined;
  expiresAt?: Date | null | undefined;
  createdAt: Date;
}

export interface PermissionOverrideSummary {
  id: string;
  principalIdentityId: string;
  principalWid: string;
  principalDisplayName?: string | null | undefined;
  permissionAction: string;
  effect: PermissionEffect;
  scopeId: string;
  scopeName: string;
  expiresAt?: Date | null | undefined;
  createdAt: Date;
}

export type EffectivePermissionSummary =
  | { kind: 'principal-not-found'; targetWid: string }
  | { kind: 'scope-not-found'; scopeId: string }
  | {
      kind: 'ok';
      principalWid: string;
      principalDisplayName?: string | null | undefined;
      scopeId: string;
      scopeName: string;
      roles: string[];
      roleAllows: string[];
      overrideAllows: string[];
      overrideDenies: string[];
      effectiveAllows: string[];
      effectiveDenies: string[];
      notGranted: string[];
      conflicts: string[];
      actorIsOwner: boolean;
      actorIsSubowner: boolean;
      actorHasBotAdminAccessPlane: boolean;
    };

export interface PermissionOverrideMutationInput {
  actorWid: string;
  targetWid: string;
  action: string;
  effect: PermissionEffect;
  scopeId?: string | undefined;
  reason?: string | undefined;
}

export interface PermissionOverrideClearInput {
  actorWid: string;
  targetWid: string;
  action: string;
  scopeId?: string | undefined;
}

export interface PermissionAllowReconcileInput {
  actorWid: string;
  action: string;
  previousAction?: string | undefined;
  scopeId: string;
  identityIds: string[];
  reason?: string | undefined;
}

export type PermissionOverrideMutationResult =
  | {
      ok: true;
      targetWid: string;
      targetDisplayName?: string | null | undefined;
      action: string;
      effect: PermissionEffect;
      scopeId: string;
      scopeName: string;
      reasonStored: boolean;
    }
  | { ok: false; reason: 'unknown-permission'; action: string }
  | { ok: false; reason: 'scope-not-found'; scopeId: string }
  | { ok: false; reason: 'unsafe-owner-deny'; targetWid: string; action: string };

export type PermissionOverrideClearResult =
  | {
      ok: true;
      cleared: boolean;
      targetWid: string;
      targetDisplayName?: string | null | undefined;
      action: string;
      scopeId: string;
      scopeName: string;
    }
  | { ok: false; reason: 'principal-not-found'; targetWid: string }
  | { ok: false; reason: 'unknown-permission'; action: string }
  | { ok: false; reason: 'scope-not-found'; scopeId: string };

export type PermissionAllowReconcileResult =
  | {
      ok: true;
      action: string;
      previousAction?: string | undefined;
      scopeId: string;
      scopeName: string;
      identityIds: string[];
      desiredCount: number;
      createdCount: number;
      updatedCount: number;
      clearedCount: number;
      currentActionClearedCount: number;
      previousActionClearedCount: number;
      unchangedCount: number;
      changed: boolean;
      reasonStored: boolean;
    }
  | { ok: false; reason: 'unknown-permission'; action: string }
  | { ok: false; reason: 'scope-not-found'; scopeId: string }
  | { ok: false; reason: 'identity-not-found'; identityIds: string[] };

const OWNER_CRITICAL_PERMISSION_ACTIONS = new Set([
  'permission.grant',
  'permission.revoke',
  'permission.inspect'
]);

export class PermissionManager {
  private readonly identityAddresses: IdentityAddressService;
  private readonly policy: PolicyEngine;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.identityAddresses = new IdentityAddressService(db);
    this.policy = new PolicyEngine(db, whatsAppAccountId, this.runtimeBindingId);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
  }

  async setOverride(input: PermissionOverrideMutationInput): Promise<PermissionOverrideMutationResult> {
    const permission = await this.db.permission.findUnique({
      where: { action: input.action },
      select: { id: true, action: true }
    });
    if (!permission) {
      return { ok: false, reason: 'unknown-permission', action: input.action };
    }

    const scope = await this.resolveOverrideScope({
      actorWid: input.actorWid,
      scopeId: input.scopeId,
      createGlobal: true
    });
    if (!scope) {
      return { ok: false, reason: 'scope-not-found', scopeId: input.scopeId ?? 'global' };
    }

    const [actor, target] = await Promise.all([
      this.identityAddresses.ensureIdentity(input.actorWid),
      this.identityAddresses.ensureIdentity(input.targetWid)
    ]);
    if (
      input.effect === PermissionEffect.DENY &&
      OWNER_CRITICAL_PERMISSION_ACTIONS.has(permission.action) &&
      await this.isBoundOwner(target.id)
    ) {
      return { ok: false, reason: 'unsafe-owner-deny', targetWid: target.wid, action: permission.action };
    }

    await this.db.permissionOverride.upsert({
      where: {
        identityId_permissionId_scopeId: {
          identityId: target.id,
          permissionId: permission.id,
          scopeId: scope.id
        }
      },
      create: {
        identityId: target.id,
        permissionId: permission.id,
        scopeId: scope.id,
        effect: input.effect
      },
      update: {
        effect: input.effect,
        expiresAt: null
      }
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: scope.id,
      action: input.effect === PermissionEffect.ALLOW ? 'permission.override.allowed' : 'permission.override.denied',
      targetJson: {
        targetWid: target.wid,
        permission: permission.action,
        effect: input.effect,
        reasonStored: false,
        ...(input.reason ? { reason: input.reason } : {})
      }
    });

    return {
      ok: true,
      targetWid: target.wid,
      targetDisplayName: target.displayName,
      action: permission.action,
      effect: input.effect,
      scopeId: scope.id,
      scopeName: scope.name,
      reasonStored: false
    };
  }

  async clearOverride(input: PermissionOverrideClearInput): Promise<PermissionOverrideClearResult> {
    const target = await this.identityAddresses.findByWid(input.targetWid);
    if (!target) {
      return { ok: false, reason: 'principal-not-found', targetWid: input.targetWid };
    }
    const permission = await this.db.permission.findUnique({
      where: { action: input.action },
      select: { id: true, action: true }
    });
    if (!permission) {
      return { ok: false, reason: 'unknown-permission', action: input.action };
    }

    const scope = await this.resolveOverrideScope({
      actorWid: input.actorWid,
      scopeId: input.scopeId,
      createGlobal: false
    });
    if (!scope) {
      return { ok: false, reason: 'scope-not-found', scopeId: input.scopeId ?? 'global' };
    }

    const deleted = await this.db.permissionOverride.deleteMany({
      where: {
        identityId: target.id,
        permissionId: permission.id,
        scopeId: scope.id
      }
    });
    if (deleted.count > 0) {
      const actor = await this.identityAddresses.ensureIdentity(input.actorWid);
      await this.audit.record({
        actorIdentityId: actor.id,
        scopeId: scope.id,
        action: 'permission.override.cleared',
        targetJson: {
          targetWid: target.wid,
          permission: permission.action,
          count: deleted.count
        }
      });
    }

    return {
      ok: true,
      cleared: deleted.count > 0,
      targetWid: target.wid,
      targetDisplayName: target.displayName,
      action: permission.action,
      scopeId: scope.id,
      scopeName: scope.name
    };
  }

  async reconcileAllows(input: PermissionAllowReconcileInput): Promise<PermissionAllowReconcileResult> {
    const identityIds = unique(input.identityIds.map((identityId) => identityId.trim()).filter(Boolean)).sort();
    const action = input.action.trim();
    const requestedPreviousAction = input.previousAction?.trim();
    const previousAction = requestedPreviousAction && requestedPreviousAction !== action
      ? requestedPreviousAction
      : undefined;
    const [permission, previousPermission] = await Promise.all([
      this.db.permission.findUnique({
        where: { action },
        select: { id: true, action: true }
      }),
      previousAction
        ? this.db.permission.findUnique({
            where: { action: previousAction },
            select: { id: true, action: true }
          })
        : Promise.resolve(null)
    ]);
    if (!permission) {
      return { ok: false, reason: 'unknown-permission', action };
    }
    if (previousAction && !previousPermission) {
      return { ok: false, reason: 'unknown-permission', action: previousAction };
    }

    const scope = await this.findOwnedScopeById(input.scopeId);
    if (!scope) {
      return { ok: false, reason: 'scope-not-found', scopeId: input.scopeId };
    }

    const now = new Date();
    const reconciled = await runSerializablePermissionTransaction(this.db, async (tx) => {
      const identities = identityIds.length > 0
        ? await tx.waIdentity.findMany({
            where: { id: { in: identityIds } },
            select: { id: true }
          })
        : [];
      const foundIdentityIds = new Set(identities.map((identity) => identity.id));
      const missingIdentityIds = identityIds.filter((identityId) => !foundIdentityIds.has(identityId));
      if (missingIdentityIds.length > 0) {
        return { kind: 'identity-not-found' as const, identityIds: missingIdentityIds };
      }

      const existing = await tx.permissionOverride.findMany({
        where: {
          permissionId: permission.id,
          scopeId: scope.id
        },
        select: {
          id: true,
          identityId: true,
          effect: true,
          expiresAt: true
        }
      });
      const previousExisting = previousPermission
        ? await tx.permissionOverride.findMany({
            where: {
              permissionId: previousPermission.id,
              scopeId: scope.id,
              effect: PermissionEffect.ALLOW
            },
            select: {
              id: true,
              identityId: true,
              effect: true,
              expiresAt: true
            }
          })
        : [];
      const desired = new Set(identityIds);
      const existingByIdentityId = new Map(existing.map((override) => [override.identityId, override]));
      const createIdentityIds: string[] = [];
      const updateIdentityIds: string[] = [];
      let unchangedCount = 0;

      for (const identityId of identityIds) {
        const override = existingByIdentityId.get(identityId);
        if (!override) {
          createIdentityIds.push(identityId);
          continue;
        }
        const active = override.expiresAt === null || override.expiresAt > now;
        if (override.effect === PermissionEffect.ALLOW && active) {
          unchangedCount += 1;
        } else {
          updateIdentityIds.push(identityId);
        }
      }

      const currentActionClearIds = existing
        .filter((override) => override.effect === PermissionEffect.ALLOW && !desired.has(override.identityId))
        .map((override) => override.id);
      const previousActionClearIds = previousExisting.map((override) => override.id);
      const clearIds = [...currentActionClearIds, ...previousActionClearIds];

      if (clearIds.length > 0) {
        await tx.permissionOverride.deleteMany({ where: { id: { in: clearIds } } });
      }
      if (createIdentityIds.length > 0) {
        await tx.permissionOverride.createMany({
          data: createIdentityIds.map((identityId) => ({
            identityId,
            permissionId: permission.id,
            scopeId: scope.id,
            effect: PermissionEffect.ALLOW
          }))
        });
      }
      if (updateIdentityIds.length > 0) {
        await tx.permissionOverride.updateMany({
          where: {
            identityId: { in: updateIdentityIds },
            permissionId: permission.id,
            scopeId: scope.id
          },
          data: {
            effect: PermissionEffect.ALLOW,
            expiresAt: null
          }
        });
      }

      return {
        kind: 'ok' as const,
        createdCount: createIdentityIds.length,
        updatedCount: updateIdentityIds.length,
        clearedCount: clearIds.length,
        currentActionClearedCount: currentActionClearIds.length,
        previousActionClearedCount: previousActionClearIds.length,
        unchangedCount
      };
    });

    if (reconciled.kind === 'identity-not-found') {
      return { ok: false, reason: 'identity-not-found', identityIds: reconciled.identityIds };
    }

    const changed = reconciled.createdCount > 0 || reconciled.updatedCount > 0 || reconciled.clearedCount > 0;
    if (changed) {
      const actor = await this.identityAddresses.ensureIdentity(input.actorWid);
      await this.audit.record({
        actorIdentityId: actor.id,
        scopeId: scope.id,
        action: 'permission.overrides.reconciled',
        targetJson: {
          permission: permission.action,
          ...(previousPermission ? { previousPermission: previousPermission.action } : {}),
          identityIds,
          desiredCount: identityIds.length,
          createdCount: reconciled.createdCount,
          updatedCount: reconciled.updatedCount,
          clearedCount: reconciled.clearedCount,
          currentActionClearedCount: reconciled.currentActionClearedCount,
          previousActionClearedCount: reconciled.previousActionClearedCount,
          reasonStored: false,
          ...(input.reason ? { reason: input.reason } : {})
        }
      });
    }

    return {
      ok: true,
      action: permission.action,
      ...(previousPermission ? { previousAction: previousPermission.action } : {}),
      scopeId: scope.id,
      scopeName: scope.name,
      identityIds,
      desiredCount: identityIds.length,
      createdCount: reconciled.createdCount,
      updatedCount: reconciled.updatedCount,
      clearedCount: reconciled.clearedCount,
      currentActionClearedCount: reconciled.currentActionClearedCount,
      previousActionClearedCount: reconciled.previousActionClearedCount,
      unchangedCount: reconciled.unchangedCount,
      changed,
      reasonStored: false
    };
  }

  async listAssignments(filter?: PermissionInspectionFilter | undefined): Promise<RoleAssignmentSummary[]> {
    const now = new Date();
    const where: Prisma.RoleAssignmentWhereInput = {
      revokedAt: null,
      AND: [
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }
      ]
    };

    if (filter?.kind === 'identity') {
      const identity = await this.identityAddresses.findByWid(filter.value);
      if (!identity) {
        return [];
      }
      where.identityId = identity.id;
    } else if (filter?.kind === 'query') {
      const role = await this.db.role.findUnique({
        where: { name: filter.value },
        select: { id: true }
      });
      where.AND = [
        ...asWhereArray(where.AND),
        {
          OR: [
            { scopeId: filter.value },
            ...(role ? [{ roleId: role.id }] : [])
          ]
        }
      ];
    }

    const rows = await this.db.roleAssignment.findMany({
      where,
      include: {
        identity: { select: { wid: true, displayName: true } },
        role: { select: { name: true } },
        scope: { select: { id: true, name: true } },
        grantedBy: { select: { wid: true, displayName: true } }
      }
    });

    return rows.map((row) => ({
      id: row.id,
      principalWid: row.identity.wid,
      principalDisplayName: row.identity.displayName,
      roleName: row.role.name,
      scopeId: row.scope.id,
      scopeName: row.scope.name,
      grantedByWid: row.grantedBy?.wid,
      grantedByDisplayName: row.grantedBy?.displayName,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt
    })).sort(compareRoleAssignments);
  }

  async listOverrides(filter?: PermissionInspectionFilter | undefined): Promise<PermissionOverrideSummary[]> {
    const now = new Date();
    const where: Prisma.PermissionOverrideWhereInput = {
      AND: [
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }
      ]
    };

    if (filter?.kind === 'identity') {
      const identity = await this.identityAddresses.findByWid(filter.value);
      if (!identity) {
        return [];
      }
      where.identityId = identity.id;
    } else if (filter?.kind === 'query') {
      const permission = await this.db.permission.findUnique({
        where: { action: filter.value },
        select: { id: true }
      });
      where.AND = [
        ...asWhereArray(where.AND),
        {
          OR: [
            { scopeId: filter.value },
            ...(permission ? [{ permissionId: permission.id }] : [])
          ]
        }
      ];
    }

    const rows = await this.db.permissionOverride.findMany({
      where,
      include: {
        identity: { select: { id: true, wid: true, displayName: true } },
        permission: { select: { action: true } },
        scope: { select: { id: true, name: true } }
      }
    });

    return rows.map((row) => ({
      id: row.id,
      principalIdentityId: row.identity.id,
      principalWid: row.identity.wid,
      principalDisplayName: row.identity.displayName,
      permissionAction: row.permission.action,
      effect: row.effect,
      scopeId: row.scope.id,
      scopeName: row.scope.name,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt
    })).sort(comparePermissionOverrides);
  }

  async effectivePermissions(targetWid: string, scopeId?: string | undefined): Promise<EffectivePermissionSummary> {
    const identityBase = await this.identityAddresses.findByWid(targetWid);
    if (!identityBase) {
      return { kind: 'principal-not-found', targetWid };
    }

    const [identity, scope] = await Promise.all([
      this.db.waIdentity.findUnique({
        where: { id: identityBase.id },
        include: {
          subowners: {
            where: { whatsAppAccountId: this.whatsAppAccountId },
            take: 1
          }
        }
      }),
      scopeId
        ? this.findOwnedScopeById(scopeId)
        : this.db.scope.findFirst({ where: { whatsAppAccountId: this.whatsAppAccountId, kind: ScopeKind.GLOBAL, name: 'Global' }, select: { id: true, name: true } })
    ]);

    if (!identity) {
      return { kind: 'principal-not-found', targetWid };
    }
    if (!scope) {
      return { kind: 'scope-not-found', scopeId: scopeId ?? 'global' };
    }

    const now = new Date();
    const [assignments, overrides, ownerBinding, botAdminAccessRecord] = await Promise.all([
      this.db.roleAssignment.findMany({
        where: {
          identityId: identity.id,
          scopeId: scope.id,
          scope: { whatsAppAccountId: this.whatsAppAccountId },
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
        },
        include: {
          role: {
            include: {
              permissions: {
                include: { permission: true }
              }
            }
          }
        }
      }),
      this.db.permissionOverride.findMany({
        where: {
          identityId: identity.id,
          scopeId: scope.id,
          scope: { whatsAppAccountId: this.whatsAppAccountId },
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
        },
        include: { permission: true }
      }),
      this.isBoundOwner(identity.id),
      this.db.identityAccessRecord.findFirst({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          identityId: identity.id,
          active: true,
          plane: KnownAccessPlane.BOT_ADMIN,
          OR: [{ scopeId: scope.id }, { scopeId: null }]
        }
      })
    ]);

    const roleAllows = new Map<string, Set<string>>();
    for (const assignment of assignments) {
      for (const permission of assignment.role.permissions) {
        if (permission.effect !== PermissionEffect.ALLOW) {
          continue;
        }
        const roles = roleAllows.get(permission.permission.action) ?? new Set<string>();
        roles.add(assignment.role.name);
        roleAllows.set(permission.permission.action, roles);
      }
    }

    const overrideAllows = new Set<string>();
    const overrideDenies = new Set<string>();
    for (const override of overrides) {
      if (override.effect === PermissionEffect.ALLOW) {
        overrideAllows.add(override.permission.action);
      } else {
        overrideDenies.add(override.permission.action);
      }
    }

    const actionUniverse = unique([
      ...DEFAULT_PERMISSION_ACTIONS,
      ...roleAllows.keys(),
      ...overrideAllows,
      ...overrideDenies
    ]).sort();
    const actorIsOwner = ownerBinding;
    const actorIsSubowner = activeSubownerStatus(identity) === 'ACTIVE';
    const actorHasBotAdminAccessPlane = Boolean(botAdminAccessRecord);
    const broadAllow = actorIsOwner || actorIsSubowner || actorHasBotAdminAccessPlane;
    const effectiveAllows: string[] = [];
    const effectiveDenies: string[] = [];
    const notGranted: string[] = [];
    const conflicts: string[] = [];

    for (const action of actionUniverse) {
      const denied = overrideDenies.has(action);
      const allowedByGrant = broadAllow || overrideAllows.has(action) || roleAllows.has(action);
      if (denied) {
        effectiveDenies.push(action);
        if (allowedByGrant) {
          conflicts.push(`${action}: explicit deny overrides grant`);
        }
        continue;
      }
      if (allowedByGrant) {
        effectiveAllows.push(action);
      } else {
        notGranted.push(action);
      }
    }

    return {
      kind: 'ok',
      principalWid: identity.wid,
      principalDisplayName: identity.displayName,
      scopeId: scope.id,
      scopeName: scope.name,
      roles: unique(assignments.map((assignment) => assignment.role.name)).sort(),
      roleAllows: [...roleAllows.keys()].sort(),
      overrideAllows: [...overrideAllows].sort(),
      overrideDenies: [...overrideDenies].sort(),
      effectiveAllows,
      effectiveDenies,
      notGranted,
      conflicts,
      actorIsOwner,
      actorIsSubowner,
      actorHasBotAdminAccessPlane
    };
  }

  async seedDefaults(): Promise<void> {
    for (const action of DEFAULT_PERMISSION_ACTIONS) {
      await this.db.permission.upsert({
        where: { action },
        create: { action, description: `Allows ${action}.` },
        update: {}
      });
    }

    for (const roleName of DEFAULT_ROLES) {
      const role = await this.db.role.upsert({
        where: { name: roleName },
        create: {
          name: roleName,
          description: ROLE_DESCRIPTIONS[roleName],
          builtIn: true
        },
        update: {
          description: ROLE_DESCRIPTIONS[roleName],
          builtIn: true
        }
      });

      for (const action of ROLE_PERMISSION_GRANTS[roleName]) {
        const permission = await this.db.permission.findUniqueOrThrow({ where: { action } });
        await this.db.rolePermission.upsert({
          where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
          create: {
            roleId: role.id,
            permissionId: permission.id,
            effect: PermissionEffect.ALLOW
          },
          update: { effect: PermissionEffect.ALLOW }
        });
      }
    }
  }

  async ensureGlobalScope(createdByWid?: string): Promise<string> {
    const createdBy = createdByWid ? await this.identityAddresses.ensureIdentity(createdByWid) : null;
    await ensureWhatsAppAccount(this.db, this.whatsAppAccountId);
    const existing = await this.db.scope.findFirst({
      where: { whatsAppAccountId: this.whatsAppAccountId, kind: ScopeKind.GLOBAL, name: 'Global' }
    });
    if (existing) {
      return existing.id;
    }
    const data: Prisma.ScopeUncheckedCreateInput = {
      kind: ScopeKind.GLOBAL,
      name: 'Global',
      whatsAppAccountId: this.whatsAppAccountId,
      ...(createdBy ? { createdByIdentityId: createdBy.id } : {})
    };
    const scope = await this.db.scope.create({
      data
    });
    return scope.id;
  }

  async listRoles(locale = 'en'): Promise<Array<{
    name: string; description: string; builtIn: boolean; label: string;
    ownerPluginId?: string; ownerPluginName?: string; labelKey?: string; descriptionKey?: string;
    administrator: boolean;
    permissions: string[];
  }>> {
    const [roles, installations, packs] = await Promise.all([
      this.db.role.findMany({
        select: { name: true, description: true, builtIn: true,
          permissions: { where: { effect: PermissionEffect.ALLOW }, select: { permission: { select: { action: true } } } } },
        orderBy: { name: 'asc' }
      }),
      this.db.pluginInstallation.findMany({ where: { status: 'INSTALLED' },
        select: { pluginId: true, packageManifestJson: true, manifestJson: true } }),
      this.db.languagePackInstallation.findMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, locale: { in: [locale, locale.split('-')[0]!] }, enabled: true },
        select: { locale: true, catalogsJson: true }
      })
    ]);
    const installed = new Map(installations.map((installation) => [installation.pluginId, installation]));
    const translated = new Map<string, string>();
    for (const pack of [...packs].sort((left, right) => left.locale === locale ? 1 : right.locale === locale ? -1 : 0)) {
      const catalogs = pack.catalogsJson;
      if (!catalogs || typeof catalogs !== 'object' || Array.isArray(catalogs)) continue;
      for (const catalog of Object.values(catalogs)) {
        if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) continue;
        for (const [key, value] of Object.entries(catalog)) if (typeof value === 'string') translated.set(key, value);
      }
    }
    return roles.map((role) => {
      const separator = role.name.lastIndexOf(':');
      const pluginId = separator < 0 ? '' : role.name.slice(0, separator);
      const installation = installed.get(pluginId);
      const manifest = installation?.packageManifestJson;
      const record = manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest as Record<string, unknown> : undefined;
      const runtimeManifest = installation?.manifestJson;
      const runtimeRecord = runtimeManifest && typeof runtimeManifest === 'object' && !Array.isArray(runtimeManifest) ? runtimeManifest as Record<string, unknown> : undefined;
      const defaults = runtimeRecord?.defaultMessages && typeof runtimeRecord.defaultMessages === 'object' && !Array.isArray(runtimeRecord.defaultMessages)
        ? runtimeRecord.defaultMessages as Record<string, unknown> : {};
      const declarations = Array.isArray(record?.roles) ? record.roles : [];
      const key = separator < 0 ? '' : role.name.slice(separator + 1);
      const declaration = declarations.find((candidate): candidate is Record<string, unknown> =>
        typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate) &&
        (candidate as Record<string, unknown>).key === key);
      const humanize = (value: string) => value.replace(/[-_]/g, ' ').replace(/\b\w/g, (part) => part.toUpperCase());
      return {
        name: role.name, description: declaration ? translated.get(String(declaration.descriptionKey)) ?? role.description : role.description,
        builtIn: role.builtIn,
        label: declaration ? translated.get(String(declaration.labelKey)) ?? String(defaults[String(declaration.labelKey)] ?? humanize(key)) : humanize(role.name),
        // A plugin role declares itself administrative (Core API 0.3.47); the named roles are the fallback for
        // plugin releases that predate the declaration.
        administrator: role.name === 'scope_admin' || declaration?.administrator === true
          || (pluginId === 'official.community-admin' && (key === 'group-admin' || key === 'community-admin')),
        ...(declaration ? { ownerPluginId: pluginId,
          ownerPluginName: typeof record?.name === 'string' ? record.name : pluginId,
          labelKey: String(declaration.labelKey), descriptionKey: String(declaration.descriptionKey) } : {}),
        permissions: role.permissions.map((permission) => permission.permission.action)
      };
    });
  }

  async listPermissionCatalog(): Promise<Array<{ action: string; label: string; ownerPluginId?: string; ownerPluginName?: string }>> {
    const [permissions, installations] = await Promise.all([
      this.db.permission.findMany({ select: { action: true }, orderBy: { action: 'asc' } }),
      this.db.pluginInstallation.findMany({ where: { status: 'INSTALLED' },
        select: { pluginId: true, packageManifestJson: true } })
    ]);
    const owners = new Map<string, { pluginId: string; name: string }>();
    for (const installation of installations) {
      const value = installation.packageManifestJson;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const manifest = value as Record<string, unknown>;
      for (const action of Array.isArray(manifest.requiredPermissions) ? manifest.requiredPermissions : []) {
        if (typeof action === 'string') owners.set(action, {
          pluginId: installation.pluginId,
          name: typeof manifest.name === 'string' ? manifest.name : installation.pluginId
        });
      }
    }
    return permissions.map(({ action }) => {
      const owner = owners.get(action);
      return { action, label: action, ...(owner ? { ownerPluginId: owner.pluginId, ownerPluginName: owner.name } : {}) };
    });
  }

  async grantRole(input: { actorWid: string; targetWid: string; roleName: string; scopeId?: string | undefined }): Promise<void> {
    await this.seedDefaults();
    const scopeId = input.scopeId ?? (await this.ensureGlobalScope(input.actorWid));
    const [actor, target, role] = await Promise.all([
      this.identityAddresses.ensureIdentity(input.actorWid),
      this.identityAddresses.ensureIdentity(input.targetWid),
      this.db.role.findUniqueOrThrow({ where: { name: input.roleName } })
    ]);

    const assignment = await this.db.roleAssignment.create({
      data: {
        identityId: target.id,
        roleId: role.id,
        scopeId,
        grantedByIdentityId: actor.id
      }
    });
    await this.access.rememberRoleAccessForIdentity({
      identityId: target.id,
      roleName: input.roleName,
      scopeId,
      sourceId: assignment.id
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId,
      action: 'permission.role.granted',
      targetJson: { targetWid: input.targetWid, roleName: input.roleName }
    });
  }

  async revokeRole(input: { actorWid: string; targetWid: string; roleName: string; scopeId?: string | undefined }): Promise<number> {
    const scopeId = input.scopeId ?? (await this.ensureGlobalScope(input.actorWid));
    const [actor, target, role] = await Promise.all([
      this.identityAddresses.ensureIdentity(input.actorWid),
      this.identityAddresses.findByWid(input.targetWid),
      this.db.role.findUnique({ where: { name: input.roleName } })
    ]);
    if (!target || !role) {
      return 0;
    }
    const assignments = await this.db.roleAssignment.findMany({
      where: {
        identityId: target.id,
        roleId: role.id,
        scopeId,
        revokedAt: null
      },
      select: { id: true }
    });
    const updated = await this.db.roleAssignment.updateMany({
      where: {
        id: { in: assignments.map((assignment) => assignment.id) }
      },
      data: { revokedAt: new Date() }
    });
    await this.access.deactivateRoleAccess(assignments.map((assignment) => assignment.id));
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId,
      action: 'permission.role.revoked',
      targetJson: { targetWid: input.targetWid, roleName: input.roleName, count: updated.count }
    });
    return updated.count;
  }

  async permissionMatrix(): Promise<string> {
    const roles = await this.db.role.findMany({
      include: {
        permissions: {
          include: { permission: true }
        }
      },
      orderBy: { name: 'asc' }
    });
    return roles
      .map((role) => {
        const actions = role.permissions
          .filter((permission) => permission.effect === PermissionEffect.ALLOW)
          .map((permission) => permission.permission.action)
          .sort();
        return `${role.name}: ${actions.join(', ') || 'none'}`;
      })
      .join('\n');
  }

  async whoCan(action: string, scopeId?: string): Promise<string[]> {
    const effectiveScopeId = scopeId ?? (await this.ensureGlobalScope());
    const permission = await this.db.permission.findUnique({ where: { action } });
    if (!permission) {
      return [];
    }
    const assignments = await this.db.roleAssignment.findMany({
      where: {
        scopeId: effectiveScopeId,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        role: {
          permissions: {
            some: {
              permissionId: permission.id,
              effect: PermissionEffect.ALLOW
            }
          }
        }
      },
      include: { identity: true, role: true }
    });
    return assignments.map((assignment) => `${formatUserLabel(assignment.identity.wid, assignment.identity.displayName)} via ${assignment.role.name}`);
  }

  async why(actorWid: string, action: string, scopeId?: string, targetWid?: string, t?: TranslateFn): Promise<string> {
    await this.seedDefaults();
    const effectiveScopeId = scopeId ?? (await this.ensureGlobalScope(actorWid));
    const decision = await this.policy.explain({ actorWid, action, scopeId: effectiveScopeId, targetWid });
    const status = t
      ? t(decision.allowed ? 'core.permission.decisionAllow' : 'core.permission.decisionDeny')
      : decision.allowed ? 'ALLOW' : 'DENY';
    const reasons = t && decision.reasonMessages?.length
      ? decision.reasonMessages.map((message) => t(message.key, message.params)).join('\n')
      : decision.reasons.join('\n');
    return `${status}\n${reasons}`;
  }

  private async resolveOverrideScope(input: {
    actorWid: string;
    scopeId?: string | undefined;
    createGlobal: boolean;
  }): Promise<{ id: string; name: string } | null> {
    if (input.scopeId) {
      return this.findOwnedScopeById(input.scopeId);
    }

    if (input.createGlobal) {
      const scopeId = await this.ensureGlobalScope(input.actorWid);
      return this.db.scope.findFirst({
        where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId },
        select: { id: true, name: true }
      });
    }

    return this.db.scope.findFirst({
      where: { whatsAppAccountId: this.whatsAppAccountId, kind: ScopeKind.GLOBAL, name: 'Global' },
      select: { id: true, name: true }
    });
  }

  private async isBoundOwner(identityId: string): Promise<boolean> {
    const whatsAppSession = (this.db as PrismaClient & { whatsAppSession?: PrismaClient['whatsAppSession'] }).whatsAppSession;
    if (!whatsAppSession?.findFirst) {
      return false;
    }
    const session = await whatsAppSession.findFirst({
      where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { not: null } },
      select: { wid: true }
    });
    if (!session?.wid) {
      return false;
    }
    const ownerIdentity = await this.identityAddresses.findByWid(session.wid);
    return ownerIdentity?.id === identityId;
  }

  private async findOwnedScopeById(scopeId: string): Promise<{ id: string; name: string } | null> {
    const scope = await this.db.scope.findUnique({
      where: { id: scopeId },
      select: { id: true, name: true, whatsAppAccountId: true }
    });
    if (!scope) {
      return null;
    }
    return !scope.whatsAppAccountId || scope.whatsAppAccountId === this.whatsAppAccountId
      ? { id: scope.id, name: scope.name }
      : null;
  }
}

function asWhereArray<T>(value: T | T[] | undefined): T[] {
  if (!value) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function compareRoleAssignments(left: RoleAssignmentSummary, right: RoleAssignmentSummary): number {
  return left.scopeName.localeCompare(right.scopeName) ||
    left.scopeId.localeCompare(right.scopeId) ||
    left.roleName.localeCompare(right.roleName) ||
    left.principalWid.localeCompare(right.principalWid) ||
    left.createdAt.toISOString().localeCompare(right.createdAt.toISOString()) ||
    left.id.localeCompare(right.id);
}

function comparePermissionOverrides(left: PermissionOverrideSummary, right: PermissionOverrideSummary): number {
  return left.scopeName.localeCompare(right.scopeName) ||
    left.scopeId.localeCompare(right.scopeId) ||
    left.permissionAction.localeCompare(right.permissionAction) ||
    left.effect.localeCompare(right.effect) ||
    left.principalWid.localeCompare(right.principalWid) ||
    left.createdAt.toISOString().localeCompare(right.createdAt.toISOString()) ||
    left.id.localeCompare(right.id);
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function activeSubownerStatus(identity: unknown): string | undefined {
  const shaped = identity as {
    subowner?: { status?: string } | null;
    subowners?: Array<{ status?: string }>;
  } | null | undefined;
  return shaped?.subowners?.[0]?.status ?? shaped?.subowner?.status;
}

async function runSerializablePermissionTransaction<T>(
  db: PrismaClient,
  operation: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await db.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2034' || attempt === maxAttempts) {
        throw error;
      }
    }
  }
  throw new Error('Permission reconciliation transaction retry exhausted.');
}
