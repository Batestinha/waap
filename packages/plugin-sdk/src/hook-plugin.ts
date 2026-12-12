import type { ServicePluginContext } from './service-plugin';
import type { PluginManifest } from './manifest';
import type { PluginRuntimeHooks } from './hooks';
import type { StableIdentityAddressResolution } from './identity';
import type { WhatsAppUserProfileNames } from './transport';
import type { PluginJobInput } from './jobs';
import type { PluginOperatorActionContext } from './operator-actions';
import type { PluginExternalActionRegistration } from './external-actions';

export type PluginMemberScopeFor = (scopeId: string) => Promise<{ id: string; name: string }>;

export interface PluginCoveredGroup {
  scopeId: string;
  groupId: string;
  groupWid: string;
  groupDisplayName?: string | undefined;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
}

/** Capabilities supplied by the host; no host configuration or account database is imported. */
export interface PluginHookContext extends ServicePluginContext {
  /** A narrow admission grant never authorizes other management operations. */
  canApproveMembership?: ((scopeId: string, groupWid: string) => Promise<boolean>) | undefined;
  crewCollection?: import('./data-store').PluginCrewCollection | undefined;
  contacts?: import('./contacts').PluginContactCapabilities | undefined;
  dataStore?: import('./data-store').PluginDataStore | undefined;
  getGroupParticipants?: ((wid: string) => Promise<import('./transport').GroupParticipant[]>) | undefined;
  /** Pending requests to join a group the plugin's scope covers (approve or reject with group actions). */
  getGroupMembershipRequests?: ((wid: string) => Promise<import('./transport').GroupMembershipRequest[]>) | undefined;
  getCurrentBotWid?: (() => Promise<string | undefined>) | undefined;
  /** Core API 0.3.59: every bot of this operator, also stopped ones; throws rather than return part of the list. */
  getOperatorBots?: import('./operator-bots').PluginGetOperatorBots | undefined;
  /** Community or standalone scope that owns member preferences and editions. */
  memberScopeFor?: import('./hook-plugin').PluginMemberScopeFor | undefined;
  listEnabledScopes?: (() => Promise<Array<{ scopeId: string }>>) | undefined;
  enqueuePluginJob?: ((input: PluginJobInput) => Promise<unknown>) | undefined;
  /** Core API 0.3.42: where the plugin's own queued private messages stand (WABP paces them). */
  privateDeliveryStatus?: import('./private-delivery').PluginPrivateDeliveryStatus | undefined;
  /** Core API 0.3.61: how long private messages to these people would take under the bot's limits (nothing is sent). */
  privateDeliveryEstimate?: import('./private-delivery').PluginPrivateDeliveryEstimate | undefined;
  coveredGroupsForScope?: ((scopeId: string) => Promise<PluginCoveredGroup[]>) | undefined;
  /** Core API 0.3.24: active moderation standings in a scope where the plugin is enabled. */
  memberStandingsForScope?: import('./member-standing').PluginMemberStandingsForScope | undefined;
  /** Core API 0.3.36: the plugin's own active access restrictions in an enabled scope. */
  accessRestrictionsForScope?: import('./access-restrictions').PluginAccessRestrictionsForScope | undefined;
  permissionHoldersForScope?: import('./permission-holders').PluginPermissionHoldersForScope | undefined;
  /** Core API 0.3.77: the plugin's own active permission suspensions in an enabled scope. */
  permissionSuspensionsForScope?: import('./permission-suspensions').PluginPermissionSuspensionsForScope | undefined;
  /** Core API 0.3.77: what the plugin could suspend in an enabled scope, and whether the operator allows it. */
  suspendablePermissionsForScope?: import('./permission-suspensions').PluginSuspendablePermissionsForScope | undefined;
  /** Core API 0.3.25: a member guide for a scope where the plugin is enabled, built from the /help data. */
  newcomerGuideFor?: import('./newcomer-guide').PluginNewcomerGuideFor | undefined;
  getUserProfileNames?: ((wids: string[]) => Promise<WhatsAppUserProfileNames[]>) | undefined;
  isKnownContact?: ((wid: string) => Promise<boolean>) | undefined;
  resolveIdentityAddress?: ((wid: string) => Promise<StableIdentityAddressResolution>) | undefined;
  resolveStableIdentityById?: ((identityId: string) => Promise<StableIdentityAddressResolution>) | undefined;
}

export interface HookPlugin<C extends PluginHookContext = PluginHookContext> {
  registerConsoleOperations?: import('./console-operations').ConsolePlugin['registerConsoleOperations'];
  /** Shared only after a crew has completed its storage migration. */
  crewSharedData?: boolean;
  manifest: PluginManifest;
  registerHooks(context: C): PluginRuntimeHooks | void;
  registerExternalActions?(context: PluginOperatorActionContext): PluginExternalActionRegistration<any, any>[] | void;
}
