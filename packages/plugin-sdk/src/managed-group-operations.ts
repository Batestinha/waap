import type { PluginCommunitySubgroupOperations } from './community-operations';
import type { CreatedGroup } from './transport';
import type { ChatArchiveReplayResult } from './archive-policy';
import type { DismantleManagedGroupStep } from './group-lifecycle';
export interface CommunitySuggestionTargetInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  communityJid?: string | undefined;
}

export interface CommunitySuggestionTarget {
  communityJid: string;
  joinedSubgroupHintJid: string;
}

export interface PluginCommunityOperations extends PluginCommunitySubgroupOperations {
  communityGroupWidForScope(scopeId: string): Promise<string | undefined>;
  communityAnnouncementGroupWidForScope(scopeId: string): Promise<string | undefined>;
  resolveCommunitySuggestionTarget(input: CommunitySuggestionTargetInput): Promise<CommunitySuggestionTarget>;
  communityParentGroupWidForGroup(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup(groupWid: string): Promise<boolean>;
  createGroup(input: {
    title: string;
    participantWids: string[];
    autoSendInviteV4?: boolean | undefined;
  }): Promise<CreatedGroup>;
  registerManagedGroup(input: {
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId: string;
    chatId: string;
    displayName?: string | undefined;
  }): Promise<void>;
  detachManagedGroup(input: {
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId: string;
    chatId: string;
  }): Promise<void>;
  removeParticipant(chatId: string, participantWid: string): Promise<void>;
  leaveGroup(chatId: string): Promise<void>;
  dismantleManagedGroup(input: {
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId: string;
    chatId: string;
    reason?: string | undefined;
  }): Promise<{
    chatId: string;
    alreadyAbsent: boolean;
    removedWids: string[];
    failedRemovals: Array<{ wid: string; reason: string }>;
    archiveReplay: ChatArchiveReplayResult;
    steps: DismantleManagedGroupStep[];
    linkedParentChatId?: string | undefined;
    communityUnlinked: boolean;
    communityUnlinkFailed?: string | undefined;
    left: boolean;
    leaveFailed?: string | undefined;
    chatDeleted: boolean;
    chatDeleteFailed?: string | undefined;
    communityDeactivated?: boolean | undefined;
    communityDeactivateFailed?: string | undefined;
    managementMarkedLeft: boolean;
    managementMarkLeftFailed?: string | undefined;
  }>;
}

export interface PluginGroupDismantleResult {
  chatId: string;
  alreadyAbsent: boolean;
  removedWids: string[];
  failedRemovals: Array<{ wid: string; reason: string }>;
  archiveReplay: ChatArchiveReplayResult;
  steps: DismantleManagedGroupStep[];
  linkedParentChatId?: string | undefined;
  communityUnlinked: boolean;
  communityUnlinkFailed?: string | undefined;
  left: boolean;
  leaveFailed?: string | undefined;
  chatDeleted: boolean;
  chatDeleteFailed?: string | undefined;
  communityDeactivated?: boolean | undefined;
  communityDeactivateFailed?: string | undefined;
  managementMarkedLeft: boolean;
  managementMarkLeftFailed?: string | undefined;
}
