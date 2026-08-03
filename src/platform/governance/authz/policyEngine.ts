import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { canActorTarget } from './roleHierarchy';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { IdentityAccessService } from './accessPlanes';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';
import type { MessageParams } from '../../i18n/types';

export interface PolicySnapshot {
  actorWid: string;
  action: string;
  pluginId?: string | undefined;
  pluginEnabled?: boolean | undefined;
  requiredBotCapability?: string | undefined;
  botCapabilityOk?: boolean | undefined;
  currentManagedGroupMembershipRequired?: boolean | undefined;
  currentManagedGroupMembershipOk?: boolean | undefined;
  actorRoles: string[];
  actorIsOwner?: boolean | undefined;
  actorIsSubowner?: boolean | undefined;
  actorHasBotAdminAccessPlane?: boolean | undefined;
  actorPermissionEffects: Array<'ALLOW' | 'DENY'>;
  rolePermissionEffects: Array<'ALLOW' | 'DENY'>;
  allowCurrentManagedGroupMember?: boolean | undefined;
  targetWid?: string | undefined;
  targetRoles?: string[] | undefined;
  targetIsSubowner?: boolean | undefined;
}

export interface PolicyDecision {
  allowed: boolean;
  reasons: string[];
  reasonMessages?: PolicyReasonMessage[] | undefined;
}

export interface PolicyReasonMessage {
  key: string;
  params?: MessageParams | undefined;
}

export function evaluatePolicySnapshot(snapshot: PolicySnapshot): PolicyDecision {
  const reasons: string[] = [];
  const reasonMessages: PolicyReasonMessage[] = [];
  const addReason = (reason: string, message?: PolicyReasonMessage | undefined): void => {
    reasons.push(reason);
    if (message) {
      reasonMessages.push(message);
    }
  };

  if (snapshot.pluginId && snapshot.pluginEnabled === false) {
    addReason(`Plugin ${snapshot.pluginId} is disabled in this scope.`, {
      key: 'core.guard.pluginDisabled',
      params: { pluginId: snapshot.pluginId }
    });
  }

  if (snapshot.requiredBotCapability && snapshot.botCapabilityOk === false) {
    addReason(`Bot lacks required capability: ${snapshot.requiredBotCapability}.`, {
      key: 'core.guard.botCapabilityMissing',
      params: { capability: snapshot.requiredBotCapability }
    });
  }

  if (snapshot.currentManagedGroupMembershipRequired && snapshot.currentManagedGroupMembershipOk === false) {
    addReason('Current managed group membership is required for this action.', {
      key: 'core.guard.currentManagedGroupMembershipRequired'
    });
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
    addReason('Role hierarchy prevents targeting a user with equal or higher protected role.', {
      key: 'core.guard.policyRoleHierarchyDenied'
    });
  }

  if (snapshot.actorPermissionEffects.includes('DENY')) {
    addReason(`A permission override denies ${snapshot.action}.`, {
      key: 'core.guard.policyPermissionOverrideDenied',
      params: { action: snapshot.action }
    });
  }

  const hasAllow =
    snapshot.actorIsOwner ||
    snapshot.actorIsSubowner ||
    snapshot.actorHasBotAdminAccessPlane ||
    snapshot.actorPermissionEffects.includes('ALLOW') ||
    snapshot.rolePermissionEffects.includes('ALLOW') ||
    (snapshot.allowCurrentManagedGroupMember === true && snapshot.currentManagedGroupMembershipOk === true);

  if (!hasAllow) {
    addReason(`No role or override grants ${snapshot.action}.`, {
      key: 'core.guard.policyNoGrant',
      params: { action: snapshot.action }
    });
  }

  if (reasons.length === 0) {
    return {
      allowed: true,
      reasons: [`Allowed to perform ${snapshot.action}.`],
      reasonMessages: [{
        key: 'core.permission.policyAllowed',
        params: { action: snapshot.action }
      }]
    };
  }

  return {
    allowed: false,
    reasons,
    reasonMessages
  };
}

export class PolicyEngine {
  private readonly identityAddresses: IdentityAddressService;
  private readonly access: IdentityAccessService;
  private readonly scopeResolver: PluginScopeResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.identityAddresses = new IdentityAddressService(db);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
    this.scopeResolver = new PluginScopeResolver(db, whatsAppAccountId, this.runtimeBindingId);
  }

  async explain(input: {
    actorWid: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    requiredBotCapability?: string | undefined;
    botCapabilityOk?: boolean | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
    targetWid?: string | undefined;
  }): Promise<PolicyDecision> {
    const actorHasBotAdminAccessPlane = await this.access.hasPlane({
      wid: input.actorWid,
      plane: 'bot_admin',
      scopeId: input.scopeId,
      groupId: input.groupId
    });
    const actorBase = await this.identityAddresses.findByWid(input.actorWid);
    const actor = actorBase
      ? await this.db.waIdentity.findUnique({
          where: { id: actorBase.id },
          include: {
            subowners: {
              where: { whatsAppAccountId: this.whatsAppAccountId },
              take: 1
            },
            aliases: true
          }
        })
      : null;

    if (!actor && !actorHasBotAdminAccessPlane) {
      return {
        allowed: false,
        reasons: ['Sender identity is unknown to the bot.'],
        reasonMessages: [{ key: 'core.guard.senderIdentityUnknown' }]
      };
    }

    const permission = await this.db.permission.findUnique({
      where: { action: input.action }
    });
    if (!permission) {
      return {
        allowed: false,
        reasons: [`Unknown permission action: ${input.action}.`],
        reasonMessages: [{
          key: 'core.guard.unknownPermissionAction',
          params: { action: input.action }
        }]
      };
    }

    const targetBase = input.targetWid ? await this.identityAddresses.findByWid(input.targetWid) : null;

    const actorWids = actor
      ? unique([input.actorWid, actor.wid, ...actor.aliases.map((alias) => alias.wid)])
      : [input.actorWid];

    const [pluginInstance, overrides, assignments, target, ownerBinding, currentManagedGroupMembershipOk] = await Promise.all([
      input.pluginId
        ? this.findEnabledPluginInstance(input.pluginId, input.scopeId)
        : Promise.resolve(null),
      actor
        ? this.db.permissionOverride.findMany({
            where: {
              identityId: actor.id,
              scopeId: input.scopeId,
              scope: { whatsAppAccountId: this.whatsAppAccountId },
              permissionId: permission.id,
              OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
            }
          })
        : Promise.resolve([]),
      actor
        ? this.db.roleAssignment.findMany({
            where: {
              identityId: actor.id,
              scopeId: input.scopeId,
              scope: { whatsAppAccountId: this.whatsAppAccountId },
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
          })
        : Promise.resolve([]),
      targetBase
        ? this.db.waIdentity.findUnique({
            where: { id: targetBase.id },
            include: {
              subowners: {
                where: { whatsAppAccountId: this.whatsAppAccountId },
                take: 1
              },
              roleAssignments: {
                where: {
                  scopeId: input.scopeId,
                  scope: { whatsAppAccountId: this.whatsAppAccountId },
                  revokedAt: null,
                  OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
                },
                include: { role: true }
              }
            }
          })
        : Promise.resolve(null),
      ((this.db as any).whatsAppSession?.findFirst ? (this.db as any).whatsAppSession.findFirst({ where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { in: actorWids } } }) : Promise.resolve(null)),
      input.requiresCurrentManagedGroupMembership
        ? this.access.hasCurrentManagedGroupMembership({
            wid: input.actorWid,
            scopeId: input.scopeId,
            ...(input.groupId ? { groupId: input.groupId } : {}),
            ...(input.groupWid ? { groupWid: input.groupWid } : {})
          })
        : Promise.resolve(undefined)
    ]);

    return evaluatePolicySnapshot({
      actorWid: input.actorWid,
      action: input.action,
      pluginId: input.pluginId,
      pluginEnabled: input.pluginId ? Boolean(pluginInstance?.enabled) : undefined,
      requiredBotCapability: input.requiredBotCapability,
      botCapabilityOk: input.botCapabilityOk,
      currentManagedGroupMembershipRequired: input.requiresCurrentManagedGroupMembership,
      currentManagedGroupMembershipOk,
      actorRoles: assignments.map((assignment) => assignment.role.name),
      actorIsOwner: Boolean(ownerBinding),
      actorIsSubowner: activeSubownerStatus(actor) === 'ACTIVE',
      actorHasBotAdminAccessPlane,
      actorPermissionEffects: overrides.map((override) => override.effect),
      rolePermissionEffects: assignments.flatMap((assignment) =>
        assignment.role.permissions.map((permissionRow) => permissionRow.effect)
      ),
      allowCurrentManagedGroupMember: input.allowCurrentManagedGroupMember,
      targetWid: input.targetWid,
      targetRoles: target?.roleAssignments.map((assignment) => assignment.role.name),
      targetIsSubowner: activeSubownerStatus(target) === 'ACTIVE'
    });
  }

  private async findEnabledPluginInstance(pluginId: string, scopeId: string) {
    const scopeIds = await this.effectiveScopeIds(scopeId);
    return this.db.pluginInstance.findFirst({
      where: {
        pluginId,
        enabled: true,
        scopeId: { in: scopeIds },
        scope: { whatsAppAccountId: this.whatsAppAccountId }
      }
    });
  }

  private async effectiveScopeIds(scopeId: string): Promise<string[]> {
    try {
      return await this.scopeResolver.resolveEffectiveScopeIds(scopeId);
    } catch {
      return [scopeId];
    }
  }
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function activeSubownerStatus(identity: unknown): string | undefined {
  const shaped = identity as {
    subowner?: { status?: string } | null;
    subowners?: Array<{ status?: string }>;
  } | null | undefined;
  return shaped?.subowners?.[0]?.status ?? shaped?.subowner?.status;
}
