import { canActorTarget } from './roleHierarchy';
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
  resourceVisibilityGrantsAccess?: boolean | undefined;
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
    snapshot.resourceVisibilityGrantsAccess === true ||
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

