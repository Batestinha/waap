import { PermissionEffect, Prisma, ScopeKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { DEFAULT_PERMISSION_ACTIONS, DEFAULT_ROLES, ROLE_DESCRIPTIONS, ROLE_PERMISSION_GRANTS } from '../../authz/permissions';
import { IdentityRepository } from '../ownerManager/identityRepository';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { PolicyEngine } from '../../authz/policyEngine';
import { IdentityAccessService } from '../../authz/accessPlanes';
import { formatUserLabel } from '../../identity/userLabel';
import { IdentityResolver } from '../../identity/identityResolver';

export class PermissionManager {
  private readonly identities: IdentityRepository;
  private readonly identityResolver: IdentityResolver;
  private readonly policy: PolicyEngine;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
    this.identityResolver = new IdentityResolver(db);
    this.policy = new PolicyEngine(db);
    this.access = new IdentityAccessService(db);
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
    const existing = await this.db.scope.findFirst({ where: { kind: ScopeKind.GLOBAL, name: 'Global' } });
    if (existing) {
      return existing.id;
    }
    const data: Prisma.ScopeUncheckedCreateInput = {
      kind: ScopeKind.GLOBAL,
      name: 'Global',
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
      this.identityResolver.findByWid(input.targetWid),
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

  async why(actorWid: string, action: string, scopeId?: string, targetWid?: string): Promise<string> {
    await this.seedDefaults();
    const effectiveScopeId = scopeId ?? (await this.ensureGlobalScope(actorWid));
    const decision = await this.policy.explain({ actorWid, action, scopeId: effectiveScopeId, targetWid });
    return `${decision.allowed ? 'ALLOW' : 'DENY'}\n${decision.reasons.join('\n')}`;
  }
}
