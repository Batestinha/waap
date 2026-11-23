export type DismantleManagedGroupStepName =
  | 'listCommunityChildren'
  | 'dismantleCommunityChild'
  | 'preflightGroupDismantle'
  | 'preflightCommunityDismantle'
  | 'deactivateCommunity'
  | 'dismantleCommunityRootGroup'
  | 'readMetadata'
  | 'checkCapabilities'
  | 'resolveBotIdentity'
  | 'lockJoins'
  | 'fetchParticipants'
  | 'removeParticipants'
  | 'unlinkCommunity'
  | 'leaveGroup'
  | 'verifyWhatsAppAbsence'
  | 'deleteChat'
  | 'managementCleanup';

export type DismantleManagedGroupStepStatus = 'succeeded' | 'failed' | 'skipped' | 'partial';

export interface DismantleManagedGroupStep {
  name: DismantleManagedGroupStepName;
  status: DismantleManagedGroupStepStatus;
  message?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

export interface DismantleManagedGroupResult {
  chatId: string;
  alreadyAbsent: boolean;
  steps: DismantleManagedGroupStep[];
  removedParticipantWids: string[];
  failedParticipantRemovals: Array<{ wid: string; message: string }>;
  capabilityCheckFailed?: string | undefined;
  botWidLookupFailed?: string | undefined;
  participantFetchFailed?: string | undefined;
  participantRemovalSkippedReason?: string | undefined;
  linkedParentChatId?: string | undefined;
  communityUnlinked: boolean;
  communityUnlinkFailed?: string | undefined;
  left: boolean;
  whatsAppAbsenceVerified?: boolean | undefined;
  whatsAppAbsenceVerificationFailed?: string | undefined;
  leaveFailed?: string | undefined;
  chatDeleted: boolean;
  chatDeleteFailed?: string | undefined;
  chatDeleteSkippedReason?: string | undefined;
  communityDeactivated?: boolean | undefined;
  communityDeactivateFailed?: string | undefined;
  managementMarkedLeft?: boolean | undefined;
  managementMarkLeftFailed?: string | undefined;
  childResults?: DismantleManagedGroupResult[] | undefined;
}

