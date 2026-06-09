import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { canActorTarget } from './roleHierarchy';

export interface PolicySnapshot {
  actorWid: string;
  action: string;
  featureId?: string | undefined;
  featureEnabled?: boolean | undefined;
  requiredBotCapability?: string | undefined;
  botCapabilityOk?: boolean | undefined;
  actorRoles: string[];
  actorIsOwner?: boolean | undefined;
  actorIsSubowner?: boolean | undefined;
  actorPermissionEffects: Array<'ALLOW' | 'DENY'>;
  rolePermissionEffects: Array<'ALLOW' | 'DENY'>;
  targetWid?: string | undefined;
  targetRoles?: string[] | undefined;
  targetIsSubowner?: boolean | undefined;
}

export interface PolicyDecision {
  allowed: boolean;
  reasons: string[];
}

export function evaluatePolicySnapshot(snapshot: PolicySnapshot): PolicyDecision {
  const reasons: string[] = [];

  if (snapshot.featureId && snapshot.featureEnabled === false) {
    reasons.push(`Feature ${snapshot.featureId} is disabled in this scope.`);
  }

  if (snapshot.requiredBotCapability && snapshot.botCapabilityOk === false) {
    reasons.push(`Bot lacks required capability: ${snapshot.requiredBotCapability}.`);
  }

  if (
    snapshot.targetWid &&
    !canActorTarget({
      actorRoles: snapshot.actorRoles,
      targetRoles: snapshot.targetRoles ?? [],
      actorIsSubowner: snapshot.actorIsSubowner,
      targetIsSubowner: snapshot.targetIsSubowner
    })
  ) {
    reasons.push('Role hierarchy prevents targeting a user with equal or higher protected role.');
  }

  if (snapshot.actorPermissionEffects.includes('DENY')) {
    reasons.push(`A permission override denies ${snapshot.action}.`);
  }

  const hasAllow =
    snapshot.actorIsOwner ||
    snapshot.actorIsSubowner ||
    snapshot.actorPermissionEffects.includes('ALLOW') ||
    snapshot.rolePermissionEffects.includes('ALLOW');

  if (!hasAllow) {
    reasons.push(`No role or override grants ${snapshot.action}.`);
  }

  return {
    allowed: reasons.length === 0,
    reasons: reasons.length === 0 ? [`Allowed to perform ${snapshot.action}.`] : reasons
  };
}

export class PolicyEngine {
  constructor(private readonly db: PrismaClient = prisma) {}

  async explain(input: {
    actorWid: string;
    action: string;
    scopeId: string;
    featureId?: string | undefined;
    requiredBotCapability?: string | undefined;
    botCapabilityOk?: boolean | undefined;
    targetWid?: string | undefined;
  }): Promise<PolicyDecision> {
    const actor = await this.db.waIdentity.findUnique({
      where: { wid: input.actorWid },
      include: { subowner: true }
    });

    if (!actor) {
      return { allowed: false, reasons: ['Sender identity is unknown to the bot.'] };
    }

    const permission = await this.db.permission.findUnique({
      where: { action: input.action }
    });
    if (!permission) {
      return { allowed: false, reasons: [`Unknown permission action: ${input.action}.`] };
    }

    const [featureInstance, overrides, assignments, target, ownerBinding] = await Promise.all([
      input.featureId
        ? this.db.featureInstance.findUnique({
            where: { featureId_scopeId: { featureId: input.featureId, scopeId: input.scopeId } }
          })
        : Promise.resolve(null),
      this.db.permissionOverride.findMany({
        where: {
          identityId: actor.id,
          scopeId: input.scopeId,
          permissionId: permission.id,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
        }
      }),
      this.db.roleAssignment.findMany({
        where: {
          identityId: actor.id,
          scopeId: input.scopeId,
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
        },
        include: {
          role: {
            include: {
              permissions: {
                where: { permissionId: permission.id }
              }
            }
          }
        }
      }),
      input.targetWid
        ? this.db.waIdentity.findUnique({
            where: { wid: input.targetWid },
            include: {
              subowner: true,
              roleAssignments: {
                where: {
                  scopeId: input.scopeId,
                  revokedAt: null,
                  OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
                },
                include: { role: true }
              }
            }
          })
        : Promise.resolve(null)
      ,
      this.db.botInstance.findFirst({ where: { boundWid: input.actorWid } })
    ]);

    return evaluatePolicySnapshot({
      actorWid: input.actorWid,
      action: input.action,
      featureId: input.featureId,
      featureEnabled: input.featureId ? Boolean(featureInstance?.enabled) : undefined,
      requiredBotCapability: input.requiredBotCapability,
      botCapabilityOk: input.botCapabilityOk,
      actorRoles: assignments.map((assignment) => assignment.role.name),
      actorIsOwner: Boolean(ownerBinding),
      actorIsSubowner: actor.subowner?.status === 'ACTIVE',
      actorPermissionEffects: overrides.map((override) => override.effect),
      rolePermissionEffects: assignments.flatMap((assignment) =>
        assignment.role.permissions.map((permissionRow) => permissionRow.effect)
      ),
      targetWid: input.targetWid,
      targetRoles: target?.roleAssignments.map((assignment) => assignment.role.name),
      targetIsSubowner: target?.subowner?.status === 'ACTIVE'
    });
  }
}
