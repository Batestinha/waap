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
  actorPermissionEffects: Array<'ALLOW' | 'DENY'>;
  rolePermissionEffects: Array<'ALLOW' | 'DENY'>;
  /** Core API 0.3.77: plugin-recorded suspensions of this permission for the actor; any one denies it (never the owner or a subowner). */
  actorPermissionSuspensions?: ReadonlyArray<{ pluginId: string; endsAt?: Date | string | undefined }> | undefined;
  /** The permission as people read it (its title, else its plugin's name), for the suspension refusal. */
  actionTitle?: string | undefined;
  allowCurrentManagedGroupMember?: boolean | undefined;
  /** Core API 0.3.77: the entry point allows its permission by default (`permissionDefault: 'allow'`). */
  permissionAllowedByDefault?: boolean | undefined;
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
    addReason(`Plugin ${snapshot.pluginId} is disabled in this Bot Profile.`, {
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

  // A suspension never binds the owner or a subowner: the host refuses to record one for them, and one recorded
  // before the person was appointed stops counting.
  const suspensions = snapshot.actorIsOwner || snapshot.actorIsSubowner ? [] : snapshot.actorPermissionSuspensions ?? [];
  if (suspensions.length > 0) {
    const until = suspensionEnd(suspensions);
    const title = snapshot.actionTitle?.trim() || snapshot.action;
    addReason(until ? `A plugin revoked ${snapshot.action} for this person until ${until}.` : `A plugin revoked ${snapshot.action} for this person.`, until
      ? { key: 'core.guard.policyPermissionSuspendedUntil', params: { action: snapshot.action, title, until } }
      : { key: 'core.guard.policyPermissionSuspended', params: { action: snapshot.action, title } });
  }

  const hasAllow =
    snapshot.actorIsOwner ||
    snapshot.actorIsSubowner ||
    snapshot.actorPermissionEffects.includes('ALLOW') ||
    snapshot.rolePermissionEffects.includes('ALLOW') ||
    snapshot.resourceVisibilityGrantsAccess === true ||
    snapshot.permissionAllowedByDefault === true ||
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


/** When the last suspension ends, as "YYYY-MM-DD HH:mm UTC"; undefined while any of them lasts until restored. */
function suspensionEnd(suspensions: ReadonlyArray<{ endsAt?: Date | string | undefined }>): string | undefined {
  let latest = 0;
  for (const suspension of suspensions) {
    if (!suspension.endsAt) return undefined;
    const time = new Date(suspension.endsAt).getTime();
    if (Number.isNaN(time)) return undefined;
    latest = Math.max(latest, time);
  }
  return new Date(latest).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}
