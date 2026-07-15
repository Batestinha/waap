import type { TransportAdapter } from './transportTypes';

export type TransportProviderId = 'mock' | 'web' | 'whatsmeow';

export type TransportMethodName = {
  [K in keyof TransportAdapter]-?: NonNullable<TransportAdapter[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof TransportAdapter] & string;

export const TRANSPORT_METHOD_NAMES = [
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'sendText',
  'sendPoll',
  'validatePollContent',
  'getPrivateProbeStatuses',
  'getPollVotes',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'getQuotedMessageChain',
  'sendMedia',
  'sendDocument',
  'downloadMedia',
  'deleteMessage',
  'pinMessage',
  'unpinMessage',
  'getCurrentBotWid',
  'getContactAliases',
  'getKnownGroups',
  'getCommunityLinkedGroups',
  'getKnownContacts',
  'isKnownContact',
  'createGroup',
  'createCommunity',
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupCapabilities',
  'canSendGroupHistoryBundle',
  'addParticipant',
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
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'setGroupReportToAdminMode',
  'setCommunityGroupAddEveryoneAllowed',
  'setGroupSubject',
  'setGroupDescription',
  'setGroupPicture',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'linkCommunityGroup',
  'unlinkCommunityGroup',
  'leaveGroup',
  'deleteChat',
  'sendScheduledEvent'
] as const satisfies readonly TransportMethodName[];

export const OPTIONAL_TRANSPORT_METHOD_NAMES = [
  'requestPairingCode',
  'unpair',
  'getPrivateProbeStatuses',
  'syncChatHistory',
  'getQuotedMessageChain'
] as const satisfies readonly TransportMethodName[];

export const WEB_FEATURE_TRANSPORT_METHOD_NAMES = [
  'start',
  'stop',
  'getPrivateProbeStatuses',
  'canSendGroupHistoryBundle',
  'addParticipantsWithHistory',
  'setGroupMemberTag',
  'pinMessage',
  'unpinMessage',
  'setGroupReportToAdminMode',
  'setCommunityGroupAddEveryoneAllowed',
  'deleteChat',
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
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'sendText',
  'sendMedia',
  'sendDocument',
  'getCurrentBotWid',
  'getContactAliases',
  'getKnownGroups',
  'getCommunityLinkedGroups',
  'getKnownContacts',
  'isKnownContact',
  'createGroup',
  'createCommunity',
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupCapabilities',
  'addParticipant',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'approveMembershipRequest',
  'rejectMembershipRequest',
  'setGroupMessagesAdminsOnly',
  'setGroupInfoAdminsOnly',
  'setGroupAddMembersAdminsOnly',
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'setGroupSubject',
  'setGroupDescription',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'linkCommunityGroup',
  'unlinkCommunityGroup',
  'leaveGroup'
] as const satisfies readonly TransportMethodName[];

export const WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES = [
  'start',
  'stop',
  'getContactAliases',
  'getKnownGroups',
  'getCommunityLinkedGroups',
  'getKnownContacts',
  'isKnownContact',
  'createGroup',
  'createCommunity',
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupCapabilities',
  'addParticipant',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'approveMembershipRequest',
  'rejectMembershipRequest',
  'setGroupMessagesAdminsOnly',
  'setGroupInfoAdminsOnly',
  'setGroupAddMembersAdminsOnly',
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'setGroupSubject',
  'setGroupDescription',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'linkCommunityGroup',
  'unlinkCommunityGroup',
  'leaveGroup'
] as const satisfies readonly TransportMethodName[];

export const WHATSMEOW_TARGET_TRANSPORT_METHOD_NAMES = [
  'start',
  'stop',
  'requestPairingCode',
  'unpair',
  'sendText',
  'sendPoll',
  'validatePollContent',
  'getPollVotes',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'getQuotedMessageChain',
  'sendMedia',
  'sendDocument',
  'downloadMedia',
  'deleteMessage',
  'getCurrentBotWid',
  'getContactAliases',
  'getKnownGroups',
  'getCommunityLinkedGroups',
  'getKnownContacts',
  'isKnownContact',
  'createGroup',
  'createCommunity',
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupCapabilities',
  'addParticipant',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'approveMembershipRequest',
  'rejectMembershipRequest',
  'setGroupMessagesAdminsOnly',
  'setGroupInfoAdminsOnly',
  'setGroupAddMembersAdminsOnly',
  'setGroupMembershipApprovalMode',
  'setGroupDisappearingMessages',
  'setGroupSubject',
  'setGroupDescription',
  'setGroupPicture',
  'deleteGroupPicture',
  'getGroupInviteCode',
  'revokeGroupInvite',
  'linkCommunityGroup',
  'unlinkCommunityGroup',
  'leaveGroup'
] as const satisfies readonly TransportMethodName[];

export const TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(TRANSPORT_METHOD_NAMES);
export const OPTIONAL_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(OPTIONAL_TRANSPORT_METHOD_NAMES);
export const WEB_FEATURE_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WEB_FEATURE_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_BOOTSTRAP_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WHATSMEOW_BOOTSTRAP_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES);
export const WHATSMEOW_TARGET_TRANSPORT_METHOD_NAME_SET = new Set<TransportMethodName>(WHATSMEOW_TARGET_TRANSPORT_METHOD_NAMES);

export function transportCapabilitySet(methods: readonly TransportMethodName[]): ReadonlySet<TransportMethodName> {
  return new Set(methods);
}
