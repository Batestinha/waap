import { evaluatePolicySnapshot } from '../../../../governance/authz/policySnapshot';
import { asArray, asRecord, stringValue, type JsonRecord } from '../components/value';

export function permissionAccessRows(input: {
  accounts: JsonRecord[];
  overrides: JsonRecord[];
  action: string;
  explicitIdentityIds: string[];
  allowScopeMembers: boolean;
  pluginEnabled: boolean;
  requireMembership?: boolean | undefined;
  resourceVisibility?: boolean | undefined;
  now?: number;
}) {
  const selected = new Set(input.explicitIdentityIds);
  const denied = new Set(input.overrides.filter(row =>
    row.permissionAction === input.action && row.effect === 'DENY' &&
    (!row.expiresAt || Date.parse(String(row.expiresAt)) > (input.now ?? Date.now()))
  ).map(row => stringValue(row.principalIdentityId)));
  return input.accounts.map(account => {
    const identityId = stringValue(account.identityId);
    const currentMember = account.currentManagedGroupMember === true;
    const explicit = selected.has(identityId);
    // Saving a selection rewrites the identity's override to ALLOW (permissionManager), so a
    // selected member's deny is being replaced: show the access the save will produce.
    const deniedNow = denied.has(identityId) && !explicit;
    const roleEffects = asArray(account.rolePermissions).map(asRecord)
      .filter(row => row.action === input.action)
      .map(row => row.effect as 'ALLOW' | 'DENY');
    const inherited = account.actorIsOwner === true || account.actorIsSubowner === true ||
      account.actorHasBotAdminAccessPlane === true || input.resourceVisibility || roleEffects.includes('ALLOW') || input.allowScopeMembers;
    const decision = evaluatePolicySnapshot({
      actorWid: stringValue(account.wid), action: input.action,
      pluginId: 'selected-plugin', pluginEnabled: input.pluginEnabled,
      currentManagedGroupMembershipRequired: input.requireMembership ?? true, currentManagedGroupMembershipOk: currentMember,
      actorRoles: asArray(account.actorRoles).map(String),
      actorIsOwner: account.actorIsOwner === true,
      actorIsSubowner: account.actorIsSubowner === true,
      actorHasBotAdminAccessPlane: account.actorHasBotAdminAccessPlane === true,
      actorPermissionEffects: explicit ? ['ALLOW' as const] : deniedNow ? ['DENY' as const] : [],
      rolePermissionEffects: roleEffects,
      allowCurrentManagedGroupMember: input.allowScopeMembers,
      resourceVisibilityGrantsAccess: input.resourceVisibility
    });
    const source = !input.pluginEnabled ? 'Plugin disabled in this scope'
      : (input.requireMembership ?? true) && !currentMember ? 'Not a current scope member'
      : deniedNow ? 'Explicitly denied'
      : account.actorIsOwner ? 'Bound bot owner'
      : account.actorIsSubowner ? 'Active bot subowner'
      : account.actorHasBotAdminAccessPlane ? 'Bot administrator access record'
      : roleEffects.includes('ALLOW') ? 'Role permission'
      : input.resourceVisibility ? 'Archive visibility rules'
      : input.allowScopeMembers && currentMember ? 'Active scope membership'
      : explicit ? 'Explicit grant' : 'No permission';
    return {
      account, identityId, currentMember, explicit, allowed: decision.allowed, source,
      inherited: decision.allowed && inherited,
      editable: input.pluginEnabled && (!(input.requireMembership ?? true) || currentMember) && !(decision.allowed && inherited)
    };
  });
}
