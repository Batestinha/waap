import type { PrismaClient } from '@prisma/client';
import { UnitResolver } from '../units/unitResolver';
import { prisma } from '../../db/prisma';

import { IdentityAddressService } from '../../identity/identityAddressService';
import { IdentityAccessService, type CurrentManagedGroupMembershipMode } from './accessPlanes';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';
import { activePermissionSuspensions, installedPermissionTitle, type ActivePermissionSuspension } from '../permissions/permissionSuspensionService';


export { evaluatePolicySnapshot, type PolicySnapshot, type PolicyDecision, type PolicyReasonMessage } from './policySnapshot';
import { evaluatePolicySnapshot, type PolicyDecision } from './policySnapshot';

export class PolicyEngine {
  private readonly identityAddresses: IdentityAddressService;
  private readonly access: IdentityAccessService;
  private readonly scopeResolver: PluginScopeResolver;

  private readonly units: UnitResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.identityAddresses = new IdentityAddressService(db);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
    this.units = new UnitResolver(db, this.runtimeBindingId);
    this.scopeResolver = new PluginScopeResolver(db, whatsAppAccountId, this.runtimeBindingId, this.units);
  }

  /**
   * Roles and overrides held in a unit. Until Bot Profiles v2 a unit is one bot's profile, so they are read through
   * that bot's account; with v2 a unit belongs to no bot and its grants hold for every bot that acts there.
   */
  private async unitGrantFilter(): Promise<{ unit?: { whatsAppAccountId: string } }> {
    return (await this.units.profilesMode()).v2 ? {} : { unit: { whatsAppAccountId: this.whatsAppAccountId } };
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
    /** Core API 0.3.77: the command declares `permissionDefault: 'allow'`; only denials (exceptions, suspensions) stop it. */
    permissionAllowedByDefault?: boolean | undefined;
    currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
    targetWid?: string | undefined;
  }): Promise<PolicyDecision> {
    const actorBase = await this.identityAddresses.findByWid(input.actorWid);
    if (!actorBase) {
      return {
        allowed: false,
        reasons: ['Sender identity is unknown to the bot.'],
        reasonMessages: [{ key: 'core.guard.senderIdentityUnknown' }]
      };
    }
    return this.explainIdentity({
      ...input,
      actorIdentityId: actorBase.id
    });
  }

  async explainIdentity(input: {
    resourceVisibilityGrantsAccess?: boolean | undefined;
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    requiredBotCapability?: string | undefined;
    botCapabilityOk?: boolean | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
    /** Core API 0.3.77: the command declares `permissionDefault: 'allow'`; only denials (exceptions, suspensions) stop it. */
    permissionAllowedByDefault?: boolean | undefined;
    currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
    targetWid?: string | undefined;
  }): Promise<PolicyDecision> {
    const actorIdentityId = input.actorIdentityId.trim();
    if (!actorIdentityId) {
      return {
        allowed: false,
        reasons: ['Sender identity is unknown to the bot.'],
        reasonMessages: [{ key: 'core.guard.senderIdentityUnknown' }]
      };
    }
    let actorWid: string;
    try {
      actorWid = (await this.identityAddresses.resolveStableIdentityById(actorIdentityId)).canonicalWid;
    } catch {
      return {
        allowed: false,
        reasons: ['Sender identity is unknown to the bot.'],
        reasonMessages: [{ key: 'core.guard.senderIdentityUnknown' }]
      };
    }
    const actor = await this.db.waIdentity.findUnique({
        where: { id: actorIdentityId },
        include: {
          subowners: {
            where: { whatsAppAccountId: this.whatsAppAccountId },
            take: 1
          }
        }
      });
    if (!actor) {
      return {
        allowed: false,
        reasons: ['Sender identity is unknown to the bot.'],
        reasonMessages: [{ key: 'core.guard.senderIdentityUnknown' }]
      };
    }

    const permission = await this.db.permission.findUnique({ where: { action: input.action } });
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
    const unitGrants = await this.unitGrantFilter();
    const [pluginInstance, overrides, assignments, target, ownerBinding, currentManagedGroupMembershipOk, suspensions] = await Promise.all([
      input.pluginId
        ? this.findEnabledPluginInstance(input.pluginId, input.scopeId)
        : Promise.resolve(null),
      actor
        ? this.db.permissionOverride.findMany({
            where: {
              identityId: actorIdentityId,
              scopeId: input.scopeId,
              ...unitGrants,
              permissionId: permission.id,
              OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
            }
          })
        : Promise.resolve([]),
      actor
        ? this.db.roleAssignment.findMany({
            where: {
              identityId: actorIdentityId,
              scopeId: input.scopeId,
              ...unitGrants,
              revokedAt: null,
              AND: [{ OR: [{ role: { humanOnly: false } }, { identity: { whatsAppAccount: null } }] }],
              OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
            },
            include: {
              role: {
                include: {
                  permissions: { where: { permissionId: permission.id } }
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
                  ...unitGrants,
                  revokedAt: null,
                  AND: [{ OR: [{ role: { humanOnly: false } }, { identity: { whatsAppAccount: null } }] }],
                  OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
                },
                include: { role: true }
              }
            }
          })
        : Promise.resolve(null),
      this.isBoundOwnerIdentity(actorIdentityId),
      input.requiresCurrentManagedGroupMembership
        ? this.access.hasCurrentManagedGroupMembershipForIdentity({
            identityId: actorIdentityId,
            scopeId: input.scopeId,
            ...(input.groupId ? { groupId: input.groupId } : {}),
            ...(input.groupWid ? { groupWid: input.groupWid } : {}),
            ...(input.currentManagedGroupMembershipMode
              ? { mode: input.currentManagedGroupMembershipMode }
              : {})
          })
        : Promise.resolve(undefined),
      this.permissionSuspensionsFor(actorIdentityId, input.scopeId, permission.action)
    ]);

    // Only a refusal needs the permission's readable name; owners and subowners are never refused for a suspension.
    const actionTitle = suspensions.length > 0 && !ownerBinding && activeSubownerStatus(actor) !== 'ACTIVE'
      ? await installedPermissionTitle(this.db, permission.action).catch(() => undefined)
      : undefined;
    return evaluatePolicySnapshot({
      actorWid,
      action: input.action,
      pluginId: input.pluginId,
      pluginEnabled: input.pluginId ? Boolean(pluginInstance?.enabled) : undefined,
      requiredBotCapability: input.requiredBotCapability,
      botCapabilityOk: input.botCapabilityOk,
      currentManagedGroupMembershipRequired: input.requiresCurrentManagedGroupMembership,
      currentManagedGroupMembershipOk,
      actorRoles: assignments.map((assignment) => assignment.role.name),
      actorIsOwner: ownerBinding,
      actorIsSubowner: activeSubownerStatus(actor) === 'ACTIVE',
      actorPermissionEffects: overrides.map((override) => override.effect),
      actorPermissionSuspensions: suspensions.map((suspension) => ({ pluginId: suspension.pluginId, endsAt: suspension.endsAt })),
      ...(actionTitle ? { actionTitle } : {}),
      rolePermissionEffects: assignments.flatMap((assignment) =>
        assignment.role.permissions.map((permissionRow) => permissionRow.effect)
      ),
      allowCurrentManagedGroupMember: input.allowCurrentManagedGroupMember,
      permissionAllowedByDefault: input.permissionAllowedByDefault,
      resourceVisibilityGrantsAccess: input.resourceVisibilityGrantsAccess,
      targetWid: input.targetWid,
      targetRoles: target?.roleAssignments.map((assignment) => assignment.role.name),
      targetIsSubowner: activeSubownerStatus(target) === 'ACTIVE'
    });
  }

  /**
   * Core API 0.3.77: plugin-recorded suspensions in force for an identity, recorded in the scope's lineage
   * (a suspension in a community scope covers its groups). With `permission`, only those naming it.
   */
  async permissionSuspensionsFor(identityId: string, scopeId: string, permission?: string | undefined): Promise<ActivePermissionSuspension[]> {
    return activePermissionSuspensions(this.db, {
      runtimeBindingId: this.runtimeBindingId,
      identityIds: [identityId],
      scopeIds: await this.effectiveScopeIds(scopeId),
      ...(permission ? { permission } : {})
    });
  }

  private async findEnabledPluginInstance(pluginId: string, scopeId: string) {
    if ((await this.units.profilesMode()).v2) {
      // The unit's settings are the profile this bot uses in the chat the check is about.
      const profile = await this.units.profileInContext(scopeId);
      return profile ? this.db.pluginInstance.findFirst({ where: { pluginId, enabled: true, botProfileId: profile } }) : null;
    }
    const scopeIds = await this.effectiveScopeIds(scopeId);
    return this.db.pluginInstance.findFirst({
      where: {
        pluginId,
        enabled: true,
        botProfileId: { in: scopeIds },
        botProfile: { whatsAppAccountId: this.whatsAppAccountId }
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

  private async isBoundOwnerIdentity(identityId: string): Promise<boolean> {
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
}

function activeSubownerStatus(identity: unknown): string | undefined {
  const shaped = identity as {
    subowner?: { status?: string } | null;
    subowners?: Array<{ status?: string }>;
  } | null | undefined;
  return shaped?.subowners?.[0]?.status ?? shaped?.subowner?.status;
}
