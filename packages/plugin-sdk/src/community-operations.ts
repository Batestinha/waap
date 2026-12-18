import type { ManagedCommunitySubgroup, CreatedCommunitySubgroupCandidate, CreatedGroup, RequiredCreatorBinding, PersistedRequiredCreatorReference, GroupCapabilities } from './transport';
import type { ServicePluginContext } from './service-plugin';
import type { StatefulPluginCommandContext } from './stateful-plugin';

export interface ManagedCommunitySubgroupProvisioningResult {
  created: ManagedCommunitySubgroup;
  participantCount?: number | undefined;
}

export interface ManagedCommunitySubgroupCandidateResult {
  created: CreatedCommunitySubgroupCandidate;
}

export interface ManagedCommunitySubgroupConfigurationResult {
  created: ManagedCommunitySubgroup;
}

export interface CompleteManagedCommunitySubgroupInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  chatId: string;
  title: string;
  requiredCreator: RequiredCreatorBinding;
  description?: string | undefined;
  participantWids: string[];
  participants?: CreatedGroup['participants'] | undefined;
  parentCommunityWid: string;
  creationPolicy: ManagedCommunitySubgroupCreationPolicy;
}

export interface ConfigureManagedCommunitySubgroupInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  chatId: string;
  title: string;
  requiredCreator: RequiredCreatorBinding;
  description?: string | undefined;
  participants?: CreatedGroup['participants'] | undefined;
  parentCommunityWid: string;
  creationPolicy: ManagedCommunitySubgroupCreationPolicy;
}

export interface ReconcileManagedCommunitySubgroupCreatorInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  chatId: string;
  title: string;
  requiredCreator: PersistedRequiredCreatorReference;
  participants?: CreatedGroup['participants'] | undefined;
  parentCommunityWid: string;
}

export interface ManagedCommunitySubgroupCreationPolicy {
  infoEditPermission: 'all_members' | 'admins_only';
  sendMessagesPermission: 'all_members' | 'admins_only';
  memberAddPermission: 'all_members' | 'admins_only';
  joinApproval: boolean;
  disappearingMessages: 'off' | '24h' | '7d' | '90d';
  parentGroupCreatePermission: 'everyone' | 'community_admins';
  parentMemberAddPermission: 'everyone' | 'community_admins';
  /** Who may share message history on a new subgroup. Absent leaves WhatsApp's current value. */
  historySharePermission?: 'all_members' | 'admins_only' | undefined;
}

export interface PluginCommunitySubgroupOperations {
  createManagedCommunitySubgroupCandidate(input: {
    membershipApprovalMode?: boolean | undefined;
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId: string;
    title: string;
    parentCommunityWid: string;
    creatorIdentityId: string;
  }): Promise<ManagedCommunitySubgroupCandidateResult>;
  reconcileManagedCommunitySubgroupCreator(
    input: ReconcileManagedCommunitySubgroupCreatorInput
  ): Promise<ManagedCommunitySubgroupConfigurationResult>;
  configureManagedCommunitySubgroup(
    input: ConfigureManagedCommunitySubgroupInput
  ): Promise<ManagedCommunitySubgroupConfigurationResult>;
  completeManagedCommunitySubgroup(
    input: CompleteManagedCommunitySubgroupInput
  ): Promise<ManagedCommunitySubgroupProvisioningResult>;
}

export interface CommunityServicePluginContext extends ServicePluginContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  platform: { communityOperations?: PluginCommunitySubgroupOperations | undefined };
}

export interface CommunityCommandPluginContext extends StatefulPluginCommandContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  botCapabilitiesFor?(groupWid: string): Promise<GroupCapabilities | undefined>;
  communityGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  communityParentGroupWidForGroup?(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup?(groupWid: string): Promise<boolean>;
}
