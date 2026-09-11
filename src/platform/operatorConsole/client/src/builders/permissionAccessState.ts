import { evaluatePolicySnapshot } from '../../../../governance/authz/policySnapshot';
import { asArray, asRecord, stringValue, type JsonRecord } from '../components/value';

export function permissionAccessRows(input: {
  accounts: JsonRecord[];
  overrides: JsonRecord[];
  action: string;
  explicitIdentityIds: string[];
  allowScopeMembers: boolean;
  pluginEnabled: boolean;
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
    const roleEffects = asArray(account.rolePermissions).map(asRecord)
      .filter(row => row.action === input.action)
      .map(row => row.effect as 'ALLOW' | 'DENY');
    const inherited = account.actorIsOwner === true || account.actorIsSubowner === true ||
      account.actorHasBotAdminAccessPlane === true || roleEffects.includes('ALLOW') || input.allowScopeMembers;
    const decision = evaluatePolicySnapshot({
      actorWid: stringValue(account.wid), action: input.action,
      pluginId: 'selected-plugin', pluginEnabled: input.pluginEnabled,
      currentManagedGroupMembershipRequired: true, currentManagedGroupMembershipOk: currentMember,
      actorRoles: asArray(account.actorRoles).map(String),
      actorIsOwner: account.actorIsOwner === true,
      actorIsSubowner: account.actorIsSubowner === true,
      actorHasBotAdminAccessPlane: account.actorHasBotAdminAccessPlane === true,
      actorPermissionEffects: explicit ? ['ALLOW'] : denied.has(identityId) ? ['DENY'] : [],
      rolePermissionEffects: roleEffects,
      allowCurrentManagedGroupMember: input.allowScopeMembers
    });
    const source = !input.pluginEnabled ? 'Plugin disabled in this scope'
      : !currentMember ? 'Not a current scope member'
      : !explicit && denied.has(identityId) ? 'Explicitly denied'
      : account.actorIsOwner || account.actorIsSubowner || account.actorHasBotAdminAccessPlane ? 'Bot administrator'
      : roleEffects.includes('ALLOW') ? 'Role permission'
      : input.allowScopeMembers ? 'Active scope membership'
      : explicit ? 'Explicit grant' : 'No permission';
    return {
      account, identityId, currentMember, explicit, allowed: decision.allowed, source,
      inherited: decision.allowed && inherited,
      editable: input.pluginEnabled && currentMember && !(decision.allowed && inherited)
    };
  });
}
