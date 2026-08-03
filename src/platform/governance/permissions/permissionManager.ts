import { KnownAccessPlane, PermissionEffect, Prisma, ScopeKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { DEFAULT_PERMISSION_ACTIONS, DEFAULT_ROLES, ROLE_DESCRIPTIONS, ROLE_PERMISSION_GRANTS } from '../authz/permissions';
import { IdentityRepository } from '../owners/identityRepository';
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

const OWNER_CRITICAL_PERMISSION_ACTIONS = new Set([
  'permission.grant',
  'permission.revoke',
  'permission.inspect'
]);

export class PermissionManager {
  private readonly identities: IdentityRepository;
  private readonly identityAddresses: IdentityAddressService;
  private readonly policy: PolicyEngine;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.identities = new IdentityRepository(db);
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
      this.identities.ensureIdentity(input.actorWid),
      this.identities.ensureIdentity(input.targetWid)
    ]);
    if (
      input.effect === PermissionEffect.DENY &&
      OWNER_CRITICAL_PERMISSION_ACTIONS.has(permission.action) &&
      await this.isBoundOwner(target.id, input.targetWid)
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
      const actor = await this.identities.ensureIdentity(input.actorWid);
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
        identity: { select: { wid: true, displayName: true } },
        permission: { select: { action: true } },
        scope: { select: { id: true, name: true } }
      }
    });

    return rows.map((row) => ({
      id: row.id,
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
          aliases: { select: { wid: true } },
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
      ((this.db as any).whatsAppSession?.findFirst
        ? (this.db as any).whatsAppSession.findFirst({
          where: {
            runtimeBindings: { some: { id: this.runtimeBindingId } },
            wid: {
              in: unique([targetWid, identity.wid, ...identity.aliases.map((alias) => alias.wid)])
            }
          }
        })
        : Promise.resolve(null)),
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
    const actorIsOwner = Boolean(ownerBinding);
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
    const createdBy = createdByWid ? await this.identities.ensureIdentity(createdByWid) : null;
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

  async listRoles(): Promise<Array<{ name: string; description: string; builtIn: boolean }>> {
    return this.db.role.findMany({
      select: { name: true, description: true, builtIn: true },
      orderBy: { name: 'asc' }
    });
  }

  async grantRole(input: { actorWid: string; targetWid: string; roleName: string; scopeId?: string | undefined }): Promise<void> {
    await this.seedDefaults();
    const scopeId = input.scopeId ?? (await this.ensureGlobalScope(input.actorWid));
    const [actor, target, role] = await Promise.all([
      this.identities.ensureIdentity(input.actorWid),
      this.identities.ensureIdentity(input.targetWid),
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
    await this.access.rememberRoleAccess({
      wid: input.targetWid,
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
      this.identities.ensureIdentity(input.actorWid),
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

  private async isBoundOwner(identityId: string, requestedWid: string): Promise<boolean> {
    const identity = await this.db.waIdentity.findUnique({
      where: { id: identityId },
      include: { aliases: { select: { wid: true } } }
    });
    const candidateWids = unique([
      requestedWid,
      identity?.wid,
      ...(identity?.aliases.map((alias) => alias.wid) ?? [])
    ].filter((wid): wid is string => Boolean(wid)));
    const whatsAppSession = (this.db as PrismaClient & { whatsAppSession?: PrismaClient['whatsAppSession'] }).whatsAppSession;
    return Boolean(whatsAppSession?.findFirst && await whatsAppSession.findFirst({
      where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { in: candidateWids } }
    }));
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
