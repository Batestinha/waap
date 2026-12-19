import type { TransportAdapter } from './transportTypes';

export type TransportProviderId = string;

export type TransportMethodName = {
  [K in keyof TransportAdapter]-?: NonNullable<TransportAdapter[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof TransportAdapter] & string;

/** Native operations of the whatsmeow daemon (it once shared some with the retired WhatsApp Web provider). */
const WHATSMEOW_NATIVE_METHODS = [
  'sendNativeAlbumPart', 'sendNativePrompt', 'operateNativeAccount', 'operateNativeContact', 'operateNativeChatSettings',
  'operateNativeGroupSettings', 'canRenderNativeCarousel', 'sendNativeWebMessage', 'operateContact', 'operateChat', 'subscribeChatPresence'
] as const;

export const TRANSPORT_METHOD_NAMES = [
  'getBusinessCatalog',
  'operateCommunitySuggestions',
  ...WHATSMEOW_NATIVE_METHODS,
  'voteInPoll',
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
  'getPrivateProbeStatuses',
  'getPollVotes',
  'deleteArchiveShadows',
  'pruneArchiveShadows',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'getArchiveRecoveryMessages',
  'getChatHistoryForArchive',
  'getPendingObjectStateUpdates',
  'acknowledgeObjectStateUpdates',
  'getQuotedMessageChain',
  'sendMedia',
  'sendStickerPack',
  'sendContacts',
  'sendDocument',
  'downloadMedia',
  'downloadProfilePicture',
  'readProfilePicture',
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
  'listQuickReplies',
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
 * TransportAdapter utilities the router does not route: its own status, and adapter-only methods. Keeping this list
 * explicit makes additions to TransportAdapter fail type-checking until their routing and group-control ownership
 * are deliberately classified.
 */
export const NON_ROUTED_TRANSPORT_METHOD_NAMES = [
  'getTransportStatus',
  'prepareLink',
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
  'getBusinessCatalog',
  'operateCommunitySuggestions',
  ...WHATSMEOW_NATIVE_METHODS,
  'voteInPoll',
  'getGroupMembershipRequests', 'joinGroupByInvite',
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
  'getArchiveRecoveryMessages',
  'pruneArchiveShadows',
  'sendStickerPack',
  'sendContacts',
  'setFavoriteStickers', 'listFavoriteStickers', 'getFavoriteSticker',
  'getAppStateStatus', 'listQuickReplies'
] as const satisfies readonly TransportMethodName[];

export const TRANSPORT_LIFECYCLE_METHOD_NAMES = [
  'start',
  'stop'
] as const satisfies readonly TransportMethodName[];

/**
 * Routed methods no transport serves: the private probes of the retired WhatsApp Web provider. The whatsmeow
 * daemon answers them as unsupported, so the router leaves them absent.
 */
export const UNSERVED_TRANSPORT_METHOD_NAMES = [
  'getPrivateProbeStatuses'
] as const satisfies readonly RoutedTransportMethodName[];

type UnservedTransportMethodName = (typeof UNSERVED_TRANSPORT_METHOD_NAMES)[number];
const UNSERVED_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(UNSERVED_TRANSPORT_METHOD_NAMES);

/**
 * Every routed method whatsmeow serves: all of them but the unserved ones. WABP runs on whatsmeow only
 * (tests/wa/whatsmeowCoverage.test.ts keeps the proof).
 */
export const WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES: readonly Exclude<RoutedTransportMethodName, UnservedTransportMethodName>[] =
  TRANSPORT_METHOD_NAMES.filter((methodName): methodName is Exclude<RoutedTransportMethodName, UnservedTransportMethodName> =>
    !UNSERVED_TRANSPORT_METHOD_NAME_SET.has(methodName));

/** The same list under the name the image's dependency checks read from dist (ops/dependencies/*.test.mjs). */
export const WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES = WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES;

export const TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(TRANSPORT_METHOD_NAMES);
export const OPTIONAL_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(OPTIONAL_TRANSPORT_METHOD_NAMES);
export const TRANSPORT_LIFECYCLE_METHOD_NAME_SET = new Set<TransportMethodName>(TRANSPORT_LIFECYCLE_METHOD_NAMES);
export const WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET: ReadonlySet<TransportMethodName> =
  new Set<TransportMethodName>(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET = WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET;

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
