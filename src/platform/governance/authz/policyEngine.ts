import { IdentityAccessService, type CurrentManagedGroupMembershipMode } from './accessPlanes';
import type { BotPlugin } from '../../pluginRuntime/types';
import type { PluginDatabaseRegistry } from '../../../../packages/plugin-sdk/src/database';
import type { PrismaClient } from '@prisma/client';
import type { MessageParams } from '../../i18n/types';

export interface PolicyDecision {
  allowed: boolean;
  reasons: string[];
  reasonMessages?: Array<{ key: string; params?: MessageParams | undefined }> | undefined;
}

export type PluginAccessRequest = {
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
    permissionAllowedByDefault?: boolean | undefined;
    currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
    targetWid?: string | undefined;
  };

interface Providers {
  plugins: readonly BotPlugin[];
  enabledConfig(pluginId: string, scopeId: string, groupWid?: string): Promise<{ config: unknown } | null>;
  databases(plugin: BotPlugin): PluginDatabaseRegistry | undefined;
}

/** Missing, disabled or incompatible plugins cannot grant permissions. */
export class PolicyEngine {
  private readonly access: IdentityAccessService;
  constructor(db: PrismaClient, account: string, runtime: string, private readonly providers?: Providers) {
    this.access = new IdentityAccessService(db, account, runtime);
  }

  async explainIdentity(input: PluginAccessRequest): Promise<PolicyDecision> {
    const denied: PolicyDecision = { allowed: false, reasons: ['The plugin did not authorize this action.'],
      reasonMessages: [{ key: 'core.router.notAuthorized' }] };
    const { pluginId, actorIdentityId, scopeId, groupWid, groupId, action, targetWid } = input;
    if (!this.providers || !pluginId || !actorIdentityId || !scopeId || !action ||
        (input.requiredBotCapability && input.botCapabilityOk !== true)) return denied;
    try {
      const owners = this.providers.plugins.filter(plugin => plugin.manifest.pluginId === pluginId);
      const owner = owners[0];
      if (owners.length !== 1 || !owner) return denied;
      const declarations = owner.manifest.operationPermissions?.filter(operation => operation.action === action) ?? [];
      if (declarations.length > 1 || (!owner.authorizeAction && !declarations.length)) return denied;
      const operation = declarations[0];
      const settings = await this.providers.enabledConfig(pluginId, scopeId, groupWid);
      if (!settings) return denied;
      const actor = { identityId: actorIdentityId, scopeId, groupId, groupWid };
      let effectiveMember: boolean | undefined;
      const scopeMember = async () => effectiveMember ??= await this.access.hasCurrentManagedGroupMembershipForIdentity({
        ...actor, mode: 'effective_scope'
      });
      if (operation?.requiresScopeMembership && !await scopeMember()) return denied;
      if (input.requiresCurrentManagedGroupMembership) {
        const member = input.currentManagedGroupMembershipMode === 'effective_scope'
          ? await scopeMember()
          : await this.access.hasCurrentManagedGroupMembershipForIdentity({ ...actor, mode: input.currentManagedGroupMembershipMode });
        if (!member) return denied;
      }
      if (!owner.authorizeAction) {
        // Only a plugin's own declared operation may use a roster or a separately verified resource.
        // An administrative or explicit grant from the retired host catalog is never sufficient.
        if (operation?.defaultAccess === 'resource-visibility' && input.resourceVisibilityGrantsAccess === true) {
          return { allowed: true, reasons: [] };
        }
        if (operation?.defaultAccess !== 'scope-member' && !(operation?.defaultAccess === 'explicit'
            && operation.allowScopeMembersConfigPath && configuredMemberAccess(settings.config, operation.allowScopeMembersConfigPath))) return denied;
        return await scopeMember() ? { allowed: true, reasons: [] } : denied;
      }
      const planes = await this.access.getAccessPlanesForIdentity(actor);
      const allowed = await owner.authorizeAction({
        actorIdentityId, action, scopeId, groupId, groupWid, targetWid,
        profileConfig: settings.config, scopeMember: await scopeMember(),
        groupMember: planes.includes('group_member'), groupAdmin: Boolean(groupId) && planes.includes('group_admin'),
        databases: this.providers.databases(owner)
      });
      if (allowed === true) return { allowed: true, reasons: [] };
    } catch {
      // Invalid roster evidence or a failed plugin cannot grant a right.
    }
    return denied;
  }
}

function configuredMemberAccess(config: unknown, path: string): boolean {
  let value = config;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return false;
    value = (value as Record<string, unknown>)[key];
  }
  return value === true;
}
