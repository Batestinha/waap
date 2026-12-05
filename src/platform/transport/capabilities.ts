import type { TransportAdapter } from './transportTypes';

export type TransportProviderId = string;

export type TransportMethodName = {
  [K in keyof TransportAdapter]-?: NonNullable<TransportAdapter[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof TransportAdapter] & string;

const WHATSMEOW_SETTINGS_METHODS = ['sendNativeAlbumPart', 'sendNativePrompt', 'operateNativeAccount', 'operateNativeContact', 'operateNativeChatSettings', 'operateNativeGroupSettings'] as const;

const WEB_NATIVE_OPERATIONS = ['operateNativeWebAccount','canRenderNativeCarousel','sendNativeWebMessage'] as const;

export const TRANSPORT_METHOD_NAMES = [
  ...WEB_NATIVE_OPERATIONS,
  'getBusinessCatalog',
  'operateCommunitySuggestions',
  ...WHATSMEOW_SETTINGS_METHODS,
  'voteInPoll',
  'getGroupMembershipRequests', 'joinGroupByInvite',
  'operateContact', 'operateChat',
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'sendText',
  'sendPoll',
  'getPollSendReceipt',
  'releasePollSendReceipt',
  'releasePollSendReceiptsByOwner',
  'reactivatePollSendHistoryOwner',
  'getPrivateProbeStatuses',
  'getPollVotes',
  'deleteArchiveShadows',
  'pruneArchiveShadows',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'getChatHistoryForArchive',
  'getPendingObjectStateUpdates',
  'acknowledgeObjectStateUpdates',
  'getQuotedMessageChain',
  'sendMedia',
  'sendStickerPack',
  'sendDocument',
  'downloadMedia',
  'downloadProfilePicture',
  'deleteMessage',
  'markMessageRead',
  'editMessage',
  'pinMessage',
  'unpinMessage',
  'getCurrentBotWid',
  'setAccountDisplayName',
  'getContactAliases',
  'getKnownGroups',
  'getCommunityLinkedGroups',
  'listCommunityGroupSuggestions',
  'rejectCommunityGroupSuggestion',
  'getKnownContacts',
  'getUserProfileNames',
  'getKnownChats',
  'isKnownContact',
  'saveContactToAddressBook',
  'setFavoriteStickers', 'listFavoriteStickers', 'getFavoriteSticker',
  'getAppStateStatus',
  'createGroup',
  'createCommunitySubgroupCandidate',
  'createCommunity',
  'deactivateCommunity',
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupParticipantSnapshot',
  'getGroupCapabilities',
  'canSendGroupHistoryBundle',
  'sendGroupHistoryBundle',
  'addParticipant',
  'claimRequiredGroupCreatorAdd',
  'addRequiredGroupCreatorOnce',
  'addParticipantsWithHistory',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'setGroupMemberTag',
  'approveMembershipRequest',
  'rejectMembershipRequest',
  'setGroupMessagesAdminsOnly',
  'setGroupInfoAdminsOnly',
  'setGroupAddMembersAdminsOnly',
  'setGroupInviteLinkAdminsOnly',
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'reconcileGroupSettings',
  'setGroupReportToAdminMode',
  'setGroupHistoryShareMode',
  'setCommunityMemberAddEveryoneAllowed',
  'setCommunityGroupCreateEveryoneAllowed',
  'setGroupSubject',
  'setGroupDescription',
  'setGroupPicture',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'probeCommunitySubgroupLink',
  'rearmNeverAttemptedCommunitySubgroupLink',
  'clearCommunityPendingInviteV4Participants',
  'linkCommunityGroup',
  'unlinkCommunityGroup',
  'leaveGroup',
  'deleteChat',
  'sendScheduledEvent'
] as const satisfies readonly TransportMethodName[];

export type RoutedTransportMethodName = (typeof TRANSPORT_METHOD_NAMES)[number];

/**
 * TransportAdapter utilities implemented directly by the router rather than
 * dispatched through its provider-selection proxy. Keeping this list explicit
 * makes additions to TransportAdapter fail type-checking until their routing
 * and group-control ownership are deliberately classified.
 */
export const NON_ROUTED_TRANSPORT_METHOD_NAMES = [
  'getTransportStatus',
  'getPrimaryProviderId',
  'setPrimaryProviderId',
  'prepareLink',
  'requestProviderPairingCode',
  'requestProviderQrCode',
  'requestProviderUnpair',
  'downloadMediaToFile'
] as const satisfies readonly TransportMethodName[];

type NonRoutedTransportMethodName = (typeof NON_ROUTED_TRANSPORT_METHOD_NAMES)[number];
type UnclassifiedTransportMethodName = Exclude<
  TransportMethodName,
  RoutedTransportMethodName | NonRoutedTransportMethodName
>;
type MultiplyClassifiedTransportMethodName = Extract<
  RoutedTransportMethodName,
  NonRoutedTransportMethodName
>;

const TRANSPORT_METHOD_CLASSIFICATION_IS_EXHAUSTIVE = {} as const satisfies Record<
  UnclassifiedTransportMethodName,
  never
>;
const TRANSPORT_METHOD_CLASSIFICATION_HAS_NO_OVERLAP = {} as const satisfies Record<
  MultiplyClassifiedTransportMethodName,
  never
>;
void TRANSPORT_METHOD_CLASSIFICATION_IS_EXHAUSTIVE;
void TRANSPORT_METHOD_CLASSIFICATION_HAS_NO_OVERLAP;

export const OPTIONAL_TRANSPORT_METHOD_NAMES = [
  ...WEB_NATIVE_OPERATIONS,
  'getBusinessCatalog',
  'operateCommunitySuggestions',
  ...WHATSMEOW_SETTINGS_METHODS,
  'voteInPoll',
  'getGroupMembershipRequests', 'joinGroupByInvite',
  'operateContact', 'operateChat',
  'markMessageRead',
  'editMessage',
  'requestPairingCode',
  'unpair',
  'getPrivateProbeStatuses',
  'getPollSendReceipt',
  'releasePollSendReceipt',
  'releasePollSendReceiptsByOwner',
  'reactivatePollSendHistoryOwner',
  'getGroupParticipantSnapshot',
  'syncChatHistory',
  'getChatHistoryForArchive',
  'getPendingObjectStateUpdates',
  'acknowledgeObjectStateUpdates',
  'getQuotedMessageChain',
  'getKnownChats',
  'deleteArchiveShadows',
  'pruneArchiveShadows',
  'sendStickerPack',
  'setFavoriteStickers', 'listFavoriteStickers', 'getFavoriteSticker',
  'getAppStateStatus'
] as const satisfies readonly TransportMethodName[];

export const TRANSPORT_LIFECYCLE_METHOD_NAMES = [
  'start',
  'stop'
] as const satisfies readonly TransportMethodName[];

export const WEB_FEATURE_TRANSPORT_METHOD_NAMES = [
  ...WEB_NATIVE_OPERATIONS,
  'operateContact', 'operateChat',
  'start',
  'stop',
  'getPrivateProbeStatuses',
  'getPollVotes',
  'getChatMessages',
  'getKnownChats',
  'downloadProfilePicture',
  'canSendGroupHistoryBundle',
  'addParticipantsWithHistory',
  'setAccountDisplayName',
  'sendScheduledEvent'
] as const satisfies readonly TransportMethodName[];

export const BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES = [
  'getBusinessCatalog',
  'operateCommunitySuggestions',
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'sendText',
  'sendPoll',
  'getChatMessages',
  'sendGroupHistoryBundle',
  'sendMedia',
  'sendDocument',
  'downloadMedia',
  'downloadProfilePicture',
  'deleteMessage',
  'getCurrentBotWid',
  'setAccountDisplayName',
  'getKnownGroups',
  'listCommunityGroupSuggestions',
  'rejectCommunityGroupSuggestion',
  'getKnownContacts',
  'isKnownContact',
  'createGroup',
  'createCommunitySubgroupCandidate',
  'createCommunity',
  'getGroupParticipants',
  'getGroupCapabilities',
  'addParticipant',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'setGroupMemberTag',
  'approveMembershipRequest',
  'rejectMembershipRequest',
  'setCommunityMemberAddEveryoneAllowed',
  'setCommunityGroupCreateEveryoneAllowed',
  'setGroupSubject',
  'setGroupPicture',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'probeCommunitySubgroupLink',
  'rearmNeverAttemptedCommunitySubgroupLink',
  'clearCommunityPendingInviteV4Participants',
  'linkCommunityGroup',
  'unlinkCommunityGroup',
  'leaveGroup',
  'sendScheduledEvent'
] as const satisfies readonly TransportMethodName[];

export const WHATSMEOW_BOOTSTRAP_TRANSPORT_METHOD_NAMES = [
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'getCurrentBotWid'
] as const satisfies readonly TransportMethodName[];

export const WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES = [
  ...WHATSMEOW_SETTINGS_METHODS,
  'voteInPoll',
  'deleteChat',
  'getGroupMembershipRequests', 'joinGroupByInvite',
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'sendText',
  'sendPoll',
  'getPollSendReceipt',
  'releasePollSendReceipt',
  'releasePollSendReceiptsByOwner',
  'reactivatePollSendHistoryOwner',
  'getPollVotes',
  'deleteArchiveShadows',
  'pruneArchiveShadows',
  'sendMedia',
  'sendStickerPack',
  'sendDocument',
  'downloadMedia',
  'downloadProfilePicture',
  'deleteMessage',
  'markMessageRead',
  'editMessage',
  'pinMessage',
  'unpinMessage',
  'getCurrentBotWid',
  'setAccountDisplayName',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'getChatHistoryForArchive',
  'getPendingObjectStateUpdates',
  'acknowledgeObjectStateUpdates',
  'getQuotedMessageChain',
  'getContactAliases',
  'getKnownGroups',
  'getKnownChats',
  'getCommunityLinkedGroups',
  'getKnownContacts',
  'getUserProfileNames',
  'isKnownContact',
  'saveContactToAddressBook',
  'setFavoriteStickers', 'listFavoriteStickers', 'getFavoriteSticker',
  'getAppStateStatus',
  'createGroup',
  'createCommunity',
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupParticipantSnapshot',
  'getGroupCapabilities',
  'addParticipant',
  'claimRequiredGroupCreatorAdd',
  'addRequiredGroupCreatorOnce',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'approveMembershipRequest',
  'rejectMembershipRequest',
  'setGroupMessagesAdminsOnly',
  'setGroupInfoAdminsOnly',
  'setGroupAddMembersAdminsOnly',
  'setGroupInviteLinkAdminsOnly',
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'reconcileGroupSettings',
  'setGroupSubject',
  'setGroupDescription',
  'setGroupPicture',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'leaveGroup',
  'deactivateCommunity',
  'setGroupMemberTag',
  'setGroupHistoryShareMode',
  'setGroupReportToAdminMode',
  'setCommunityMemberAddEveryoneAllowed',
  'setCommunityGroupCreateEveryoneAllowed',
] as const satisfies readonly TransportMethodName[];

export const WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES = [
  ...WHATSMEOW_SETTINGS_METHODS,
  'voteInPoll',
  'deleteChat',
  'getGroupMembershipRequests', 'joinGroupByInvite',
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'sendText',
  'sendPoll',
  'getPollSendReceipt',
  'releasePollSendReceipt',
  'releasePollSendReceiptsByOwner',
  'reactivatePollSendHistoryOwner',
  'getPollVotes',
  'deleteArchiveShadows',
  'pruneArchiveShadows',
  'sendMedia',
  'sendStickerPack',
  'sendDocument',
  'downloadMedia',
  'downloadProfilePicture',
  'deleteMessage',
  'markMessageRead',
  'editMessage',
  'pinMessage',
  'unpinMessage',
  'getCurrentBotWid',
  'setAccountDisplayName',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'getChatHistoryForArchive',
  'getPendingObjectStateUpdates',
  'acknowledgeObjectStateUpdates',
  'getQuotedMessageChain',
  'getContactAliases',
  'getKnownGroups',
  'getKnownChats',
  'getCommunityLinkedGroups',
  'getKnownContacts',
  'getUserProfileNames',
  'isKnownContact',
  'saveContactToAddressBook',
  'setFavoriteStickers', 'listFavoriteStickers', 'getFavoriteSticker',
  'getAppStateStatus',
  'createGroup',
  'createCommunity',
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupParticipantSnapshot',
  'getGroupCapabilities',
  'addParticipant',
  'claimRequiredGroupCreatorAdd',
  'addRequiredGroupCreatorOnce',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'approveMembershipRequest',
  'rejectMembershipRequest',
  'setGroupMessagesAdminsOnly',
  'setGroupInfoAdminsOnly',
  'setGroupAddMembersAdminsOnly',
  'setGroupInviteLinkAdminsOnly',
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'reconcileGroupSettings',
  'setGroupSubject',
  'setGroupDescription',
  'setGroupPicture',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'leaveGroup',
  'deactivateCommunity',
  'setGroupMemberTag',
  'setGroupHistoryShareMode',
  'setGroupReportToAdminMode',
  'setCommunityMemberAddEveryoneAllowed',
  'setCommunityGroupCreateEveryoneAllowed',
] as const satisfies readonly TransportMethodName[];

export const WHATSMEOW_TARGET_TRANSPORT_METHOD_NAMES = [
  ...WHATSMEOW_SETTINGS_METHODS,
  'voteInPoll',
  'deleteChat',
  'getGroupMembershipRequests', 'joinGroupByInvite',
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'sendText',
  'sendPoll',
  'getPollSendReceipt',
  'releasePollSendReceipt',
  'releasePollSendReceiptsByOwner',
  'reactivatePollSendHistoryOwner',
  'getPollVotes',
  'deleteArchiveShadows',
  'pruneArchiveShadows',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'getChatHistoryForArchive',
  'getPendingObjectStateUpdates',
  'acknowledgeObjectStateUpdates',
  'getQuotedMessageChain',
  'sendMedia',
  'sendStickerPack',
  'sendDocument',
  'downloadMedia',
  'downloadProfilePicture',
  'deleteMessage',
  'markMessageRead',
  'editMessage',
  'pinMessage',
  'unpinMessage',
  'getCurrentBotWid',
  'setAccountDisplayName',
  'getContactAliases',
  'getKnownGroups',
  'getKnownChats',
  'getCommunityLinkedGroups',
  'getKnownContacts',
  'getUserProfileNames',
  'isKnownContact',
  'saveContactToAddressBook',
  'setFavoriteStickers', 'listFavoriteStickers', 'getFavoriteSticker',
  'getAppStateStatus',
  'createGroup',
  'createCommunity',
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupParticipantSnapshot',
  'getGroupCapabilities',
  'addParticipant',
  'claimRequiredGroupCreatorAdd',
  'addRequiredGroupCreatorOnce',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'approveMembershipRequest',
  'rejectMembershipRequest',
  'setGroupMessagesAdminsOnly',
  'setGroupInfoAdminsOnly',
  'setGroupAddMembersAdminsOnly',
  'setGroupInviteLinkAdminsOnly',
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'reconcileGroupSettings',
  'setGroupSubject',
  'setGroupDescription',
  'setGroupPicture',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'leaveGroup',
  'deactivateCommunity',
  'setGroupMemberTag',
  'setGroupHistoryShareMode',
  'setGroupReportToAdminMode',
  'setCommunityMemberAddEveryoneAllowed',
  'setCommunityGroupCreateEveryoneAllowed',
] as const satisfies readonly TransportMethodName[];

export const TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(TRANSPORT_METHOD_NAMES);
export const OPTIONAL_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(OPTIONAL_TRANSPORT_METHOD_NAMES);
export const TRANSPORT_LIFECYCLE_METHOD_NAME_SET = new Set<TransportMethodName>(TRANSPORT_LIFECYCLE_METHOD_NAMES);
export const WEB_FEATURE_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WEB_FEATURE_TRANSPORT_METHOD_NAMES);
export const BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_BOOTSTRAP_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WHATSMEOW_BOOTSTRAP_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_TARGET_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WHATSMEOW_TARGET_TRANSPORT_METHOD_NAMES);

export const BAILEYS_OWNED_TRANSPORT_METHOD_NAMES = [
  'getBusinessCatalog',
  'operateCommunitySuggestions',
  'listCommunityGroupSuggestions',
  'rejectCommunityGroupSuggestion',
  'createCommunitySubgroupCandidate',
  'probeCommunitySubgroupLink',
  'rearmNeverAttemptedCommunitySubgroupLink',
  'clearCommunityPendingInviteV4Participants',
  'linkCommunityGroup',
  'unlinkCommunityGroup'
] as const satisfies readonly TransportMethodName[];

export const BAILEYS_OWNED_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(
  BAILEYS_OWNED_TRANSPORT_METHOD_NAMES
);

export const WHATSMEOW_OWNED_TRANSPORT_METHOD_NAMES = [
  ...WHATSMEOW_SETTINGS_METHODS,
  'voteInPoll',
  'deleteChat',
  'getGroupMembershipRequests', 'joinGroupByInvite',
  'getCommunityLinkedGroups',
  'getUserProfileNames',
  'getGroupMetadataSnapshot',
  'markMessageRead',
  'editMessage',
  'pinMessage',
  'unpinMessage',
  'setGroupMessagesAdminsOnly',
  'setGroupInfoAdminsOnly',
  'setGroupAddMembersAdminsOnly',
  'setGroupInviteLinkAdminsOnly',
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'reconcileGroupSettings',
  'setGroupDescription',
  'claimRequiredGroupCreatorAdd',
  'addRequiredGroupCreatorOnce'
] as const satisfies readonly TransportMethodName[];

export const WHATSMEOW_OWNED_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(
  WHATSMEOW_OWNED_TRANSPORT_METHOD_NAMES
);

export function transportMethodOwnerProviderId(methodName: TransportMethodName): TransportProviderId | undefined {
  if (WHATSMEOW_OWNED_TRANSPORT_METHOD_NAME_SET.has(methodName)) {
    return 'whatsmeow';
  }
  return BAILEYS_OWNED_TRANSPORT_METHOD_NAME_SET.has(methodName) ? 'baileys' : undefined;
}

export function transportMethodPolicyConfigurable(methodName: TransportMethodName): boolean {
  return transportMethodOwnerProviderId(methodName) === undefined;
}

export function fixedTransportMethodOwnership(): Array<{
  methodName: TransportMethodName;
  ownerProviderId: TransportProviderId;
}> {
  return TRANSPORT_METHOD_NAMES.flatMap((methodName) => {
    const ownerProviderId = transportMethodOwnerProviderId(methodName);
    return ownerProviderId ? [{ methodName, ownerProviderId }] : [];
  });
}

export function transportCapabilitySet(methods: readonly TransportMethodName[]): ReadonlySet<TransportMethodName> {
  return new Set(methods);
}

export function sortedTransportMethodNames(methods: Iterable<TransportMethodName>): TransportMethodName[] {
  const methodSet = new Set(methods);
  return TRANSPORT_METHOD_NAMES.filter((methodName) => methodSet.has(methodName));
}

export function transportFeatureMethodNames(methods: Iterable<TransportMethodName>): TransportMethodName[] {
  return sortedTransportMethodNames(methods)
    .filter((methodName) => !TRANSPORT_LIFECYCLE_METHOD_NAME_SET.has(methodName));
}

export function transportCapabilityGap(
  methods: Iterable<TransportMethodName>,
  coveredMethods: Iterable<TransportMethodName>
): TransportMethodName[] {
  const coveredSet = new Set(coveredMethods);
  return transportFeatureMethodNames(methods)
    .filter((methodName) => !coveredSet.has(methodName));
}
