import { z } from 'zod';
import type { ControlSchemaMetadata, ControlUiHint } from '../operatorConsole/controlCatalog/types';
import type {
  GroupCapabilities,
  GroupMetadataSnapshot,
  GroupParticipant,
  JsonValue,
  KnownContact,
  TransportProviderRuntimeId,
  TransportPrivateProbeStatus
} from '../transport/transportTypes';
import type {
  PersistedStableIdentityMatch,
  StableIdentityAddressResolution
} from '../identity/identityAddressService';

export type NativeControlTargetKind =
  | 'group'
  | 'community'
  | 'community_child'
  | 'announcement'
  | 'general_chat';

export type NativeControlRequiredRole =
  | 'member'
  | 'group_admin'
  | 'group_super_admin'
  | 'community_admin'
  | 'community_owner';

export type NativeControlImplementation = 'implemented' | 'experimental' | 'planned';

export type NativeControlMutationKind =
  | 'text'
  | 'long_text'
  | 'toggle'
  | 'enum'
  | 'members'
  | 'image'
  | 'message'
  | 'action'
  | 'destructive';

export type NativeControlMemberOptionEligibility =
  | 'known-non-participants'
  | 'participants'
  | 'non-admin-participants'
  | 'admin-participants';

export interface NativeControlMemberOptionRule {
  path: string;
  eligibility: NativeControlMemberOptionEligibility;
  value?: 'wid' | 'identity_id' | undefined;
  when?: { path: string; equals: string } | undefined;
}

export interface NativeControlDescriptor {
  id: string;
  area: string;
  label: string;
  description: string;
  section: string;
  order: number;
  targetKinds: NativeControlTargetKind[];
  requiredRole: NativeControlRequiredRole;
  requiredCapabilities: Array<keyof GroupCapabilities>;
  mutationKind: NativeControlMutationKind;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  implementation: NativeControlImplementation;
  bulkSupported: boolean;
  dangerous: boolean;
  runtimeActionId?: string | undefined;
  privateProbeId?: string | undefined;
  currentValuePaths?: string[] | undefined;
  memberOptionRules?: NativeControlMemberOptionRule[] | undefined;
  unsupportedReason?: string | undefined;
}

export interface NativeControlAvailability {
  visible: boolean;
  enabled: boolean;
  reason?: string | undefined;
  targetKind: NativeControlTargetKind;
  requiredRole: NativeControlRequiredRole;
  implementation: NativeControlImplementation;
  privateProbe?: Pick<TransportPrivateProbeStatus, 'id' | 'status' | 'detail'> | undefined;
}

export interface NativeControlRoleSnapshot {
  botIdentityId?: string | undefined;
  botIsMember: boolean;
  botGroupRole: 'none' | 'member' | 'admin' | 'super_admin';
  botCommunityRole: 'none' | 'member' | 'admin' | 'owner';
  evidence: string[];
}

export interface NativeControlStableParticipant extends GroupParticipant {
  identityId: string;
  isBot: boolean;
}

export interface NativeControlStableContact extends KnownContact {
  identityId: string;
}

export interface NativeControlIdentitySnapshot {
  botIdentityId?: string | undefined;
  participants: NativeControlStableParticipant[];
  contacts: NativeControlStableContact[];
  ownerIdentityIds: string[];
  resolutionErrors: string[];
}

export interface NativeControlIdentityResolver {
  resolveStableIdentity(wid: string): Promise<StableIdentityAddressResolution>;
  resolvePersistedStableIdentities?(
    wids: string[],
    providerId?: TransportProviderRuntimeId
  ): Promise<PersistedStableIdentityMatch[]>;
}

export interface NativeControlTargetFeatures {
  groupHistoryBundleSend?: boolean | undefined;
  groupMemberInviteLink?: boolean | undefined;
  socketGroupWorkflow?: boolean | undefined;
  groupAllowsAdminReports?: boolean | undefined;
}

export interface NativeControlState {
  descriptor: NativeControlDescriptor;
  availability: NativeControlAvailability;
  currentValue?: unknown;
}

type NativeControlInput = Omit<NativeControlDescriptor, 'requiredCapabilities' | 'bulkSupported' | 'dangerous' | 'implementation'> & {
  requiredCapabilities?: Array<keyof GroupCapabilities> | undefined;
  bulkSupported?: boolean | undefined;
  dangerous?: boolean | undefined;
  implementation?: NativeControlImplementation | undefined;
};

const STRING_SCHEMA: ControlSchemaMetadata = { type: 'string' };
const TEXTAREA_UI: ControlUiHint = { widget: 'text' };
const BOOLEAN_SCHEMA: ControlSchemaMetadata = { type: 'boolean' };
const TOGGLE_UI: ControlUiHint = { widget: 'toggle' };
const WID_ARRAY_SCHEMA: ControlSchemaMetadata = {
  type: 'array',
  items: { type: 'string' }
};
const WID_TAGS_UI: ControlUiHint = {
  widget: 'tags',
  label: 'WhatsApp IDs'
};
const ICON_SCHEMA: ControlSchemaMetadata = {
  type: 'object',
  properties: {
    photo: { type: 'string' },
    remove: { type: 'boolean' }
  }
};
const ICON_UI: ControlUiHint = { widget: 'builder' };
const ADD_WITH_HISTORY_SCHEMA: ControlSchemaMetadata = {
  type: 'object',
  properties: {
    participantWids: WID_ARRAY_SCHEMA,
    selectedMessageCount: enumSchema([
      ['25', '25 messages'],
      ['50', '50 messages'],
      ['100', '100 messages']
    ]),
    autoSendInviteV4: { type: 'boolean' }
  }
};
const ADMIN_OPERATION_SCHEMA: ControlSchemaMetadata = {
  type: 'object',
  properties: {
    participantWids: WID_ARRAY_SCHEMA,
    operation: enumSchema([
      ['promote', 'Promote'],
      ['dismiss', 'Dismiss']
    ])
  }
};

function memberOptionRules(eligibility: NativeControlMemberOptionEligibility, path = ''): NativeControlMemberOptionRule[] {
  return [{ path, eligibility }];
}

function adminOperationMemberOptionRules(path: string): NativeControlMemberOptionRule[] {
  return [
    { path, eligibility: 'non-admin-participants' },
    { path, eligibility: 'non-admin-participants', when: { path: 'operation', equals: 'promote' } },
    { path, eligibility: 'admin-participants', when: { path: 'operation', equals: 'dismiss' } }
  ];
}

const CONTROL_INPUTS: NativeControlInput[] = [
  control('community.name', 'Community identity', 'Community name', 'Set or edit the community name.', 'Community Identity', 10, ['community'], 'community_admin', 'text', STRING_SCHEMA, TEXTAREA_UI, {
    runtimeActionId: 'native.community.name.set',
    currentValuePaths: ['displayName']
  }),
  control('community.description', 'Community identity', 'Community description', 'Set or edit the community description.', 'Community Identity', 20, ['community'], 'community_admin', 'long_text', STRING_SCHEMA, TEXTAREA_UI, {
    runtimeActionId: 'native.community.description.set',
    currentValuePaths: ['raw.description', 'raw.desc']
  }),
  control('community.icon', 'Community identity', 'Community icon/photo', 'Set or remove the community icon/photo.', 'Community Identity', 30, ['community'], 'community_admin', 'image', ICON_SCHEMA, ICON_UI, {
    runtimeActionId: 'native.community.icon.set',
    requiredCapabilities: ['canChangeInfo']
  }),
  control('community.childGroups.create', 'Community structure', 'Create child group', 'Create a new group inside this community.', 'Community Structure', 40, ['community'], 'community_admin', 'members', {
    type: 'object',
    properties: {
      title: { type: 'string', required: true },
      visibility: enumSchema([['visible', 'Visible'], ['hidden', 'Hidden']]),
      creatorParticipantIdentityId: { type: 'string', required: true },
      participantWids: WID_ARRAY_SCHEMA
    }
  }, { widget: 'builder' }, {
    runtimeActionId: 'native.community.childGroup.create',
    memberOptionRules: [
      { path: 'creatorParticipantIdentityId', eligibility: 'participants', value: 'identity_id' },
      ...memberOptionRules('participants', 'participantWids')
    ],
    bulkSupported: false
  }),
  control('community.groups.attachExisting', 'Community structure', 'Add existing group', 'Link an existing WhatsApp group into this community.', 'Community Structure', 50, ['community'], 'community_admin', 'members', {
    type: 'object',
    properties: {
      childChatId: { type: 'string', required: true },
      visibility: enumSchema([['visible', 'Visible'], ['hidden', 'Hidden']])
    }
  }, { widget: 'builder' }, {
    runtimeActionId: 'native.community.group.attach',
    bulkSupported: false,
    dangerous: true
  }),
  control('community.groups.unlink', 'Community structure', 'Remove/unlink group', 'Detach a child group from its parent community.', 'Community Structure', 60, ['community_child'], 'community_admin', 'action', {
    type: 'object',
    properties: {
      parentCommunityChatId: { type: 'string', required: true }
    }
  }, { widget: 'builder' }, {
    runtimeActionId: 'native.community.group.unlink',
    dangerous: true
  }),
  control('community.groupCreatePermission', 'Group creation in community', 'Who can create groups', 'Choose who can create groups in this community.', 'Community Admission', 70, ['community'], 'community_admin', 'enum', enumSchema([
    ['everyone', 'Everyone'],
    ['community_admins', 'Only community admins']
  ]), selectUi([
    ['everyone', 'Everyone'],
    ['community_admins', 'Only community admins']
  ]), {
    runtimeActionId: 'native.community.groupCreatePermission.set',
    currentValuePaths: ['raw.allowNonAdminSubGroupCreation']
  }),
  control('community.groupVisibility', 'Group visibility', 'Group visibility', 'Visibility is chosen when a group is created or added to the community.', 'Community Admission', 80, ['community_child'], 'community_admin', 'enum', enumSchema([
    ['visible', 'Visible'],
    ['hidden', 'Hidden']
  ]), selectUi([
    ['visible', 'Visible'],
    ['hidden', 'Hidden']
  ]), {
    implementation: 'experimental',
    currentValuePaths: ['isHidden', 'raw.hiddenSubgroup'],
    unsupportedReason: 'This setting is read-only for a linked group.'
  }),
  control('community.members.add', 'Member growth', 'Invite/add members', 'Invite or add members to this community.', 'Community Members', 90, ['community'], 'community_admin', 'members', WID_ARRAY_SCHEMA, WID_TAGS_UI, {
    runtimeActionId: 'native.community.members.add',
    dangerous: true,
    requiredCapabilities: ['canAddMembers'],
    memberOptionRules: memberOptionRules('known-non-participants'),
    unsupportedReason: 'Community-level member add uses the same verified participant transport as group add.'
  }),
  control('community.inviteLink.view', 'Invites', 'Community invite link', 'View and share the current invite link.', 'Community Members', 95, ['community'], 'community_admin', 'action', { type: 'object', properties: {} }, { widget: 'action' }, {
    runtimeActionId: 'native.community.inviteLink.view',
    requiredCapabilities: ['canManageInvite'],
    bulkSupported: false
  }),
  control('community.inviteLink.reset', 'Member growth', 'Reset community invite link', 'Revoke/reset the current community invite link.', 'Community Members', 100, ['community'], 'community_admin', 'action', { type: 'object', properties: {} }, { widget: 'action' }, {
    runtimeActionId: 'native.community.inviteLink.reset',
    requiredCapabilities: ['canManageInvite'],
    dangerous: true
  }),
  control('community.memberAddPermission', 'Member admission', 'Who can add new members', 'Choose who can add new members to this community.', 'Community Members', 110, ['community'], 'community_admin', 'enum', enumSchema([
    ['everyone', 'Everyone'],
    ['community_admins', 'Only community admins']
  ]), selectUi([
    ['everyone', 'Everyone'],
    ['community_admins', 'Only community admins']
  ]), {
    runtimeActionId: 'native.community.memberAddPermission.set',
    implementation: 'experimental',
    unsupportedReason: 'WhatsApp currently rejects member-add permission changes for communities. Group member permissions remain available.',
    requiredCapabilities: ['canAddMembers'],
    currentValuePaths: ['raw.memberAddMode']
  }),
  control('community.members.remove', 'Member management', 'Remove community members', 'Remove one or more members from this community.', 'Community Members', 120, ['community'], 'community_admin', 'members', WID_ARRAY_SCHEMA, WID_TAGS_UI, {
    runtimeActionId: 'native.community.members.remove',
    requiredCapabilities: ['canRemoveMembers'],
    memberOptionRules: memberOptionRules('participants'),
    dangerous: true,
    unsupportedReason: 'Community-level member removal uses the same verified participant transport as group removal.'
  }),
  control('community.admins.promote', 'Admin management', 'Promote community admins', 'Promote members to community admin.', 'Community Admins', 130, ['community'], 'community_admin', 'members', WID_ARRAY_SCHEMA, WID_TAGS_UI, {
    runtimeActionId: 'native.group.admins.promote',
    requiredCapabilities: ['canPromoteDemote'],
    memberOptionRules: memberOptionRules('non-admin-participants'),
    dangerous: true
  }),
  control('community.admins.dismiss', 'Admin management', 'Dismiss community admins', 'Dismiss community admins back to members.', 'Community Admins', 140, ['community'], 'community_admin', 'members', WID_ARRAY_SCHEMA, WID_TAGS_UI, {
    runtimeActionId: 'native.group.admins.demote',
    requiredCapabilities: ['canPromoteDemote'],
    memberOptionRules: memberOptionRules('admin-participants'),
    dangerous: true
  }),
  control('community.owner.transfer', 'Ownership', 'Transfer community ownership', 'Assign another community admin as owner.', 'Community Admins', 150, ['community'], 'community_owner', 'members', {
    type: 'object',
    properties: {
      ownerWid: { type: 'string', required: true }
    }
  }, { widget: 'builder' }, {
    runtimeActionId: 'native.community.transferOwner',
    memberOptionRules: memberOptionRules('admin-participants', 'ownerWid'),
    dangerous: true,
    bulkSupported: false
  }),
  control('community.deactivate', 'Community lifecycle', 'Deactivate community', 'Deactivate the community and detach its groups. This action is permanent.', 'Danger Zone', 155, ['community'], 'community_owner', 'destructive', { type: 'object', properties: {} }, { widget: 'action' }, {
    runtimeActionId: 'native.community.deactivate',
    bulkSupported: false,
    dangerous: true
  }),
  control('community.dismantle', 'Owner-only destructive action', 'Dismantle community', 'Require community ownership and child-group admin rights, dismantle all child groups, deactivate the community, then dismantle the leftover CommunityRootGroup.', 'Danger Zone', 160, ['community'], 'community_owner', 'destructive', { type: 'object', properties: {} }, { widget: 'action' }, {
    runtimeActionId: 'native.community.dismantle',
    dangerous: true,
    bulkSupported: false
  }),
  control('community.announcements.send', 'Announcements', 'Send announcement', 'Send an announcement to the announcements group.', 'Announcements', 170, ['announcement'], 'community_admin', 'message', STRING_SCHEMA, TEXTAREA_UI, {
    runtimeActionId: 'native.message.send',
    bulkSupported: true
  }),
  control('community.announcementReply.delete', 'Announcement replies', 'Delete announcement replies', 'Delete member replies to announcements.', 'Announcements', 180, ['announcement'], 'community_admin', 'action', {
    type: 'object',
    properties: {
      messageId: { type: 'string', required: true }
    }
  }, { widget: 'builder' }, {
    runtimeActionId: 'native.message.delete',
    requiredCapabilities: ['canDeleteMessages'],
    dangerous: true
  }),
  control('community.generalChat.admins', 'General chat', 'Manage general-chat admins', 'Promote or dismiss admins in a community general chat.', 'General Chat', 190, ['general_chat'], 'community_admin', 'members', ADMIN_OPERATION_SCHEMA, { widget: 'builder' }, {
    runtimeActionId: 'native.community.generalChat.admins.set',
    requiredCapabilities: ['canPromoteDemote'],
    memberOptionRules: adminOperationMemberOptionRules('participantWids'),
    dangerous: true,
    unsupportedReason: 'General-chat admin changes use the verified group admin transport.'
  }),
  control('community.generalChat.joinApproval', 'General chat', 'General-chat join approval', 'Turn general-chat approval for new members on or off.', 'General Chat', 200, ['general_chat'], 'community_admin', 'toggle', BOOLEAN_SCHEMA, TOGGLE_UI, {
    runtimeActionId: 'native.group.joinApproval.set',
    requiredCapabilities: ['canApproveMembers'],
    currentValuePaths: ['raw.joinApprovalRequired', 'raw.membershipApprovalMode']
  }),

  control('group.subject', 'Group identity', 'Group name/subject', 'Set or edit the group visible name.', 'Group Identity', 300, ['group', 'community_child', 'announcement', 'general_chat'], 'member', 'text', STRING_SCHEMA, TEXTAREA_UI, {
    runtimeActionId: 'native.group.subject.set',
    requiredCapabilities: ['canSetSubject'],
    currentValuePaths: ['displayName']
  }),
  control('group.icon', 'Group identity', 'Group icon/photo', 'Set or remove the group icon/photo.', 'Group Identity', 310, ['group', 'community_child', 'announcement', 'general_chat'], 'member', 'image', ICON_SCHEMA, ICON_UI, {
    runtimeActionId: 'native.group.icon.set',
    requiredCapabilities: ['canChangeInfo']
  }),
  control('group.description', 'Group identity', 'Group description', 'Set or edit the group description.', 'Group Identity', 320, ['group', 'community_child', 'announcement', 'general_chat'], 'member', 'long_text', STRING_SCHEMA, TEXTAREA_UI, {
    runtimeActionId: 'native.group.description.set',
    requiredCapabilities: ['canSetDescription'],
    currentValuePaths: ['raw.description', 'raw.desc']
  }),
  control('group.members.add', 'Group membership', 'Add members', 'Add contacts, phone numbers, or WIDs to the group.', 'Group Members', 330, ['group', 'community_child', 'announcement', 'general_chat'], 'member', 'members', WID_ARRAY_SCHEMA, WID_TAGS_UI, {
    runtimeActionId: 'native.group.members.add',
    dangerous: true,
    requiredCapabilities: ['canAddMembers'],
    memberOptionRules: memberOptionRules('known-non-participants')
  }),
  control('group.members.remove', 'Group membership', 'Remove members', 'Remove one or more participants from the group.', 'Group Members', 340, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'members', WID_ARRAY_SCHEMA, WID_TAGS_UI, {
    runtimeActionId: 'native.group.members.remove',
    requiredCapabilities: ['canRemoveMembers'],
    memberOptionRules: memberOptionRules('participants'),
    dangerous: true
  }),
  control('group.inviteLink.view', 'Invites', 'Invite link / QR code', 'Read or share the group invite link.', 'Invites', 350, ['group', 'community_child', 'announcement', 'general_chat'], 'member', 'action', { type: 'object', properties: {} }, { widget: 'action' }, {
    runtimeActionId: 'native.group.inviteLink.view'
  }),
  control('group.inviteLink.reset', 'Invites', 'Reset/revoke invite link', 'Invalidate the previous invite link and create a new one.', 'Invites', 360, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'action', { type: 'object', properties: {} }, { widget: 'action' }, {
    runtimeActionId: 'native.group.inviteLink.reset',
    requiredCapabilities: ['canManageInvite'],
    dangerous: true
  }),
  control('group.joinApproval', 'Join control', 'Approve new members', 'Require admins to approve people requesting to join.', 'Join Control', 370, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'toggle', BOOLEAN_SCHEMA, TOGGLE_UI, {
    runtimeActionId: 'native.group.joinApproval.set',
    requiredCapabilities: ['canApproveMembers'],
    currentValuePaths: ['raw.joinApprovalRequired', 'raw.membershipApprovalMode']
  }),
  control('group.messageHistoryOnAdd', 'Join control', 'Add members with history', 'Add members and send recent message history to newly added participants.', 'Join Control', 380, ['group', 'community_child', 'general_chat'], 'member', 'members', ADD_WITH_HISTORY_SCHEMA, { widget: 'builder' }, {
    runtimeActionId: 'native.group.members.addWithHistory',
    dangerous: true,
    privateProbeId: 'group.historyBundle.check',
    requiredCapabilities: ['canAddMembers'],
    memberOptionRules: memberOptionRules('known-non-participants', 'participantWids'),
    unsupportedReason: 'Requires group-history eligibility and a linked native history sender.'
  }),
  control('group.infoEditPermission', 'Permissions', 'Edit group info', 'Choose who can edit group name, icon, description, and related settings.', 'Permissions', 390, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'enum', enumSchema([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), selectUi([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), {
    runtimeActionId: 'native.group.infoEditPermission.set',
    requiredCapabilities: ['canChangeInfo'],
    currentValuePaths: ['raw.isLocked', 'raw.restrict']
  }),
  control('group.sendMessagesPermission', 'Permissions', 'Send messages', 'Choose whether all members or only admins can send messages.', 'Permissions', 400, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'enum', enumSchema([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), selectUi([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), {
    runtimeActionId: 'native.group.sendMessagesPermission.set',
    currentValuePaths: ['raw.isAnnounce', 'raw.announce']
  }),
  control('group.memberAddPermission', 'Permissions', 'Add other members', 'Choose whether members can add people to this group.', 'Permissions', 410, ['group', 'community_child', 'general_chat'], 'group_admin', 'enum', enumSchema([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), selectUi([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), {
    runtimeActionId: 'native.group.memberAddPermission.set',
    requiredCapabilities: ['canAddMembers'],
    currentValuePaths: ['raw.memberAddMode']
  }),
  control('group.inviteLinkPermission', 'Permissions', 'Invite via link or QR code', 'Choose who can see and share the group’s invite link. WhatsApp may reset the link when this changes.', 'Permissions', 415, ['group', 'community_child', 'general_chat'], 'group_admin', 'enum', enumSchema([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), selectUi([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), {
    runtimeActionId: 'native.group.inviteLinkPermission.set',
    requiredCapabilities: ['canManageInvite'],
    currentValuePaths: ['raw.memberLinkMode']
  }),
  control('group.admins.promote', 'Admin roles', 'Promote group admins', 'Promote members to group admin.', 'Group Admins', 420, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'members', WID_ARRAY_SCHEMA, WID_TAGS_UI, {
    runtimeActionId: 'native.group.admins.promote',
    requiredCapabilities: ['canPromoteDemote'],
    memberOptionRules: memberOptionRules('non-admin-participants'),
    dangerous: true
  }),
  control('group.admins.dismiss', 'Admin roles', 'Dismiss group admins', 'Dismiss group admins back to members.', 'Group Admins', 430, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'members', WID_ARRAY_SCHEMA, WID_TAGS_UI, {
    runtimeActionId: 'native.group.admins.demote',
    requiredCapabilities: ['canPromoteDemote'],
    memberOptionRules: memberOptionRules('admin-participants'),
    dangerous: true
  }),
  control('group.disappearingMessages', 'Message retention', 'Disappearing messages', 'Set the disappearing-message timer.', 'Retention & Privacy', 440, ['group', 'community_child', 'announcement', 'general_chat'], 'member', 'enum', enumSchema([
    ['off', 'Off'],
    ['24h', '24 hours'],
    ['7d', '7 days'],
    ['90d', '90 days']
  ]), selectUi([
    ['off', 'Off'],
    ['24h', '24 hours'],
    ['7d', '7 days'],
    ['90d', '90 days']
  ]), {
    runtimeActionId: 'native.group.disappearingMessages.set',
    requiredCapabilities: ['canChangeInfo'],
    currentValuePaths: ['raw.disappearingTimer', 'raw.ephemeralDuration']
  }),
  control('group.historySharePermission', 'Message history', 'Who can share recent history', 'Choose who can share recent history with new members.', 'Group Permissions', 445, ['group', 'community_child', 'general_chat'], 'group_admin', 'enum', enumSchema([
    ['admin_share', 'Only admins'],
    ['all_member_share', 'All members']
  ]), selectUi([
    ['admin_share', 'Only admins'],
    ['all_member_share', 'All members']
  ]), {
    runtimeActionId: 'native.group.historyShareMode.set',
    currentValuePaths: ['raw.memberShareGroupHistoryMode']
  }),
  control('group.shareRecentHistory', 'Message history', 'Share recent history', 'Send eligible messages to people who recently joined.', 'Retention & Privacy', 446, ['group', 'community_child', 'general_chat'], 'member', 'members', {
    type: 'object',
    properties: {
      participantWids: WID_ARRAY_SCHEMA,
      selectedMessageCount: enumSchema([['25', '25 messages'], ['50', '50 messages'], ['100', '100 messages']])
    }
  }, { widget: 'builder' }, {
    runtimeActionId: 'native.group.historyBundle.send',
    dangerous: true,
    bulkSupported: false,
    memberOptionRules: memberOptionRules('participants', 'participantWids')
  }),
  control('group.memberTag', 'Group members', 'Your member tag', 'Edit the tag shown beside your own name in this group.', 'Group Members', 447, ['group', 'community_child', 'general_chat'], 'member', 'text', STRING_SCHEMA, TEXTAREA_UI, {
    runtimeActionId: 'native.group.memberTag.set',
    bulkSupported: false
  }),
  control('group.keepMessagesPermission', 'Message retention', 'Keep messages permission', 'Choose who can keep messages in disappearing-message chats.', 'Retention & Privacy', 450, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'enum', enumSchema([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), selectUi([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), {
    implementation: 'experimental',
    unsupportedReason: 'Kept-message permission mutation is not implemented yet.'
  }),
  control('group.pinPermission', 'Pinning', 'Who can pin messages', 'Choose who can pin messages in the group.', 'Moderation', 460, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'enum', enumSchema([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), selectUi([
    ['all_members', 'All members'],
    ['admins_only', 'Only admins']
  ]), {
    implementation: 'experimental',
    unsupportedReason: 'Pin permission mutation is not implemented yet.'
  }),
  control('group.sendForAdminReview', 'Moderation', 'Send for admin review', 'Allow members to send messages to admins for review.', 'Moderation', 470, ['group', 'community_child', 'general_chat'], 'group_admin', 'toggle', BOOLEAN_SCHEMA, TOGGLE_UI, {
    runtimeActionId: 'native.group.sendForAdminReview.set',
    currentValuePaths: ['raw.reportToAdminMode']
  }),
  control('group.adminReports.list', 'Moderation', 'Reported messages', 'Read the messages reported to admins of this group.', 'Moderation', 472, ['group', 'community_child', 'general_chat'], 'group_admin', 'action', { type: 'object', properties: {} }, { widget: 'action' }, {
    runtimeActionId: 'native.group.adminReports.list',
    bulkSupported: false
  }),
  control('group.adminReports.submit', 'Moderation', 'Report message to group admins', 'Ask this group’s admins to review a message.', 'Moderation', 474, ['group', 'community_child', 'general_chat'], 'member', 'action', {
    type: 'object', properties: { messageId: { type: 'string', required: true } }
  }, { widget: 'builder' }, {
    runtimeActionId: 'native.group.adminReports.submit',
    dangerous: true,
    bulkSupported: false
  }),
  control('group.message.deleteForEveryone', 'Moderation', 'Delete messages for everyone', 'Delete a message for everyone as a group admin.', 'Moderation', 480, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'action', {
    type: 'object',
    properties: {
      messageId: { type: 'string', required: true }
    }
  }, { widget: 'builder' }, {
    runtimeActionId: 'native.message.delete',
    requiredCapabilities: ['canDeleteMessages'],
    dangerous: true
  }),
  control('group.advancedChatPrivacy', 'Privacy', 'Advanced Chat Privacy', 'Turn Advanced Chat Privacy on or off for this chat.', 'Retention & Privacy', 490, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'toggle', BOOLEAN_SCHEMA, TOGGLE_UI, {
    runtimeActionId: 'native.group.advancedChatPrivacy.set',
    currentValuePaths: ['raw.advancedChatPrivacy']
  }),
  control('group.metaAi.remove', 'AI-related', 'Remove Meta AI', 'Remove Meta AI from this group when present.', 'Moderation', 500, ['group', 'community_child', 'general_chat'], 'group_admin', 'action', { type: 'object', properties: {} }, { widget: 'action' }, {
    implementation: 'experimental',
    dangerous: true,
    unsupportedReason: 'Meta AI participant detection/removal is not implemented yet.'
  }),
  control('group.dismantle', 'Lifecycle', 'Dismantle group', 'Require bot group admin rights, archive recent history, remove members when permitted, unlink from any parent community, leave, mark LEFT, and delete the local chat when supported.', 'Danger Zone', 510, ['group', 'community_child', 'announcement', 'general_chat'], 'group_admin', 'destructive', { type: 'object', properties: {} }, { widget: 'action' }, {
    runtimeActionId: 'native.group.dismantle',
    dangerous: true,
    bulkSupported: true
  })
];

export const NATIVE_CONTROL_CATALOG: NativeControlDescriptor[] = CONTROL_INPUTS.map((entry) => ({
  ...entry,
  requiredCapabilities: entry.requiredCapabilities ?? [],
  implementation: entry.implementation ?? (entry.runtimeActionId ? 'implemented' : 'planned'),
  bulkSupported: entry.bulkSupported ?? true,
  dangerous: entry.dangerous ?? false
}));

export function nativeControlById(id: string): NativeControlDescriptor | undefined {
  return NATIVE_CONTROL_CATALOG.find((controlEntry) => controlEntry.id === id);
}

export function nativeControlByRuntimeActionId(runtimeActionId: string): NativeControlDescriptor | undefined {
  return NATIVE_CONTROL_CATALOG.find((controlEntry) => controlEntry.runtimeActionId === runtimeActionId);
}

export function implementedNativeControlIds(): string[] {
  return NATIVE_CONTROL_CATALOG
    .filter((controlEntry) => controlEntry.implementation === 'implemented' && Boolean(controlEntry.runtimeActionId))
    .map((controlEntry) => controlEntry.id);
}

export function nativeControlTargetKind(metadata: GroupMetadataSnapshot | undefined, fallback: NativeControlTargetKind = 'group'): NativeControlTargetKind {
  if (metadata?.isCommunity) {
    return 'community';
  }
  if (metadata?.isGeneralSubgroup) {
    return 'general_chat';
  }
  if (metadata?.isCommunityAnnounce) {
    return 'announcement';
  }
  const raw = metadata?.raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && ((raw as Record<string, unknown>).isGeneralSubgroup === true || (raw as Record<string, unknown>).generalSubgroup === true)) {
    return 'general_chat';
  }
  if (metadata?.linkedParent) {
    return 'community_child';
  }
  return fallback;
}

export function nativeControlStates(input: {
  targetKind: NativeControlTargetKind;
  metadata?: GroupMetadataSnapshot | undefined;
  identity: NativeControlIdentitySnapshot;
  capabilities?: GroupCapabilities | undefined;
  parentRole?: NativeControlRoleSnapshot['botCommunityRole'] | undefined;
  privateProbeStatuses?: TransportPrivateProbeStatus[] | undefined;
  targetFeatures?: NativeControlTargetFeatures | undefined;
}): { targetKind: NativeControlTargetKind; role: NativeControlRoleSnapshot; controls: NativeControlState[] } {
  const role = nativeControlRoleSnapshot(input);
  if (input.parentRole !== undefined) {
    role.botCommunityRole = input.parentRole;
    role.evidence.push('live-parent-identity');
  }
  return {
    targetKind: input.targetKind,
    role,
    controls: NATIVE_CONTROL_CATALOG
      .map((descriptor) => {
        const availability = nativeControlAvailability(descriptor, {
          targetKind: input.targetKind,
          role,
          capabilities: input.capabilities,
          privateProbeStatuses: input.privateProbeStatuses,
          targetFeatures: {
            ...input.targetFeatures,
            groupMemberInviteLink: valueAtPath(input.metadata, 'raw.memberLinkMode') === 'all_member_link',
            groupAllowsAdminReports: valueAtPath(input.metadata, 'raw.reportToAdminMode') === true
          }
        });
        return {
          descriptor,
          availability,
          ...currentValueField(descriptor, input.metadata)
        };
      })
      .filter((state) => state.availability.visible)
  };
}

export function nativeControlRoleSnapshot(input: {
  targetKind: NativeControlTargetKind;
  identity: NativeControlIdentitySnapshot;
  capabilities?: GroupCapabilities | undefined;
}): NativeControlRoleSnapshot {
  const botIdentityId = input.identity.botIdentityId;
  const botParticipant = botIdentityId
    ? input.identity.participants.find((participant) => participant.identityId === botIdentityId && participant.isBot)
    : undefined;
  const botIsMember = Boolean(botParticipant);
  const botIsSuperAdmin = botParticipant?.isSuperAdmin === true;
  const botIsAdmin = botIsSuperAdmin || botParticipant?.isAdmin === true;
  const evidence = [
    botParticipant ? 'stable-identity-participant-list' : undefined,
    botIsSuperAdmin ? 'participant.isSuperAdmin' : undefined,
    botIdentityId && input.identity.ownerIdentityIds.includes(botIdentityId) ? 'stable-identity-metadata-owner' : undefined
  ].filter((value): value is string => Boolean(value));

  const communityOwner = input.targetKind === 'community' && (
    botIsSuperAdmin || Boolean(botIdentityId && input.identity.ownerIdentityIds.includes(botIdentityId))
  );
  return {
    ...(botIdentityId ? { botIdentityId } : {}),
    botIsMember,
    botGroupRole: botIsSuperAdmin ? 'super_admin' : botIsAdmin ? 'admin' : botIsMember ? 'member' : 'none',
    botCommunityRole: communityOwner
      ? 'owner'
      : input.targetKind === 'community' && botIsAdmin
        ? 'admin'
        : input.targetKind === 'community' && botIsMember
          ? 'member'
          : 'none',
    evidence
  };
}

export async function resolveNativeControlIdentitySnapshot(input: {
  metadata?: GroupMetadataSnapshot | undefined;
  participants?: GroupParticipant[] | undefined;
  contacts?: KnownContact[] | undefined;
  botWid?: string | undefined;
  identities: NativeControlIdentityResolver;
}): Promise<NativeControlIdentitySnapshot> {
  const resolutionErrors: string[] = [];
  const botResolution = input.botWid
    ? await resolveStableControlIdentity(input.identities, input.botWid, 'bot', resolutionErrors)
    : undefined;
  const botIdentityId = botResolution?.identityId;
  const participants = (await Promise.all((input.participants ?? []).map(async (participant) => {
    const resolution = await resolveStableControlIdentity(
      input.identities,
      participant.wid,
      `participant ${participant.wid}`,
      resolutionErrors
    );
    return resolution
      ? {
          ...participant,
          identityId: resolution.identityId,
          isBot: resolution.identityId === botIdentityId
        }
      : undefined;
  }))).filter((participant): participant is NativeControlStableParticipant => Boolean(participant));
  const resolvedContacts = (await Promise.all((input.contacts ?? []).map(async (
    contact
  ): Promise<NativeControlStableContact | undefined> => {
    const resolution = await resolveStableControlIdentity(
      input.identities,
      contact.wid,
      `contact ${contact.wid}`,
      resolutionErrors
    );
    return resolution
      ? {
          wid: resolution.deliveryChatId,
          identityId: resolution.identityId,
          ...(contact.displayName ? { displayName: contact.displayName } : {})
        }
      : undefined;
  }))).filter((contact): contact is NativeControlStableContact => Boolean(contact));
  const contacts = [...new Map(resolvedContacts.map((contact) => [contact.identityId, contact])).values()];
  const ownerResolutions = await Promise.all(metadataOwnerWids(input.metadata?.raw).map((ownerWid) => (
    resolveStableControlIdentity(input.identities, ownerWid, `metadata owner ${ownerWid}`, resolutionErrors)
  )));
  return {
    ...(botIdentityId ? { botIdentityId } : {}),
    participants,
    contacts,
    ownerIdentityIds: [...new Set(ownerResolutions
      .map((resolution) => resolution?.identityId)
      .filter((identityId): identityId is string => Boolean(identityId)))],
    resolutionErrors
  };
}

export async function assertNativeControlTargetsExcludeBot(input: {
  targetWids: string[];
  botIdentityId: string | undefined;
  identities: NativeControlIdentityResolver;
}): Promise<void> {
  if (input.targetWids.length === 0) {
    return;
  }
  if (!input.botIdentityId) {
    throw new Error('Authoritative bot identity is unavailable; refusing a participant mutation.');
  }
  for (const targetWid of input.targetWids) {
    const target = await input.identities.resolveStableIdentity(targetWid);
    if (target.identityId === input.botIdentityId) {
      throw new Error(`Refusing to target the bot account through WhatsApp address ${targetWid}.`);
    }
  }
}

export function nativeControlAvailability(descriptor: NativeControlDescriptor, input: {
  targetKind: NativeControlTargetKind;
  role: NativeControlRoleSnapshot;
  capabilities?: GroupCapabilities | undefined;
  privateProbeStatuses?: TransportPrivateProbeStatus[] | undefined;
  targetFeatures?: NativeControlTargetFeatures | undefined;
}): NativeControlAvailability {
  if (!descriptor.targetKinds.includes(input.targetKind)) {
    return {
      visible: false,
      enabled: false,
      reason: `Control does not apply to ${input.targetKind}.`,
      targetKind: input.targetKind,
      requiredRole: descriptor.requiredRole,
      implementation: descriptor.implementation
    };
  }
  const roleReason = missingRoleReason(descriptor.requiredRole, input.role);
  if (roleReason) {
    return disabled(descriptor, input.targetKind, roleReason);
  }
  for (const capability of descriptor.requiredCapabilities) {
    if (!input.capabilities) {
      return disabled(descriptor, input.targetKind, 'Live capability snapshot is unavailable.');
    }
    if (input.capabilities[capability] !== true) {
      return disabled(descriptor, input.targetKind, `Bot capability missing: ${capability}.`);
    }
  }
  if (['community.owner.transfer', 'group.advancedChatPrivacy', 'group.adminReports.list', 'group.adminReports.submit'].includes(descriptor.id) &&
      input.targetFeatures?.socketGroupWorkflow !== true) {
    return disabled(descriptor, input.targetKind, 'This account has no socket route for this action.');
  }
  if (descriptor.id === 'group.adminReports.submit' && input.targetFeatures?.groupAllowsAdminReports !== true) {
    return disabled(descriptor, input.targetKind, 'This group has not enabled reports to admins.');
  }
  if (descriptor.id === 'group.inviteLink.view' && !input.capabilities?.canManageInvite &&
      input.targetFeatures?.groupMemberInviteLink !== true) {
    return disabled(descriptor, input.targetKind, 'WhatsApp has not granted this member access to the invite link.');
  }
  if ((descriptor.id === 'group.messageHistoryOnAdd' || descriptor.id === 'group.shareRecentHistory') &&
      input.targetFeatures?.groupHistoryBundleSend !== true) {
    return disabled(
      descriptor,
      input.targetKind,
      input.targetFeatures?.groupHistoryBundleSend === false
        ? 'WhatsApp group-history sender is not enabled for this chat.'
        : 'WhatsApp group-history sender availability is unavailable for this chat.'
    );
  }
  if (descriptor.implementation !== 'implemented' || !descriptor.runtimeActionId) {
    return disabled(descriptor, input.targetKind, descriptor.unsupportedReason ?? 'Runtime mutation is not implemented yet.');
  }
  if (descriptor.privateProbeId) {
    const probe = input.privateProbeStatuses?.find((entry) => entry.id === descriptor.privateProbeId);
    if (!probe) {
      return disabled(descriptor, input.targetKind, `Private WhatsApp Web probe status is unavailable: ${descriptor.privateProbeId}.`);
    }
    if (probe.status !== 'available') {
      return disabled(
        descriptor,
        input.targetKind,
        `Private WhatsApp Web probe ${descriptor.privateProbeId} is ${probe.status}${probe.detail ? `: ${probe.detail}` : '.'}`,
        probe
      );
    }
  }
  return {
    visible: true,
    enabled: true,
    targetKind: input.targetKind,
    requiredRole: descriptor.requiredRole,
    implementation: descriptor.implementation
  };
}

export function parseNativeControlValue(descriptor: NativeControlDescriptor, value: unknown): unknown {
  return schemaForControl(descriptor.schema).parse(value ?? defaultForSchema(descriptor.schema));
}

function control(
  id: string,
  area: string,
  label: string,
  description: string,
  section: string,
  order: number,
  targetKinds: NativeControlTargetKind[],
  requiredRole: NativeControlRequiredRole,
  mutationKind: NativeControlMutationKind,
  schema: ControlSchemaMetadata,
  ui: ControlUiHint,
  extra: Partial<NativeControlInput> = {}
): NativeControlInput {
  return {
    id,
    area,
    label,
    description,
    section,
    order,
    targetKinds,
    requiredRole,
    mutationKind,
    schema,
    ui,
    ...extra
  };
}

function enumSchema(options: Array<[string, string]>): ControlSchemaMetadata {
  return {
    type: 'enum',
    enum: options.map(([value, label]) => ({ value, label }))
  };
}

function selectUi(options: Array<[string, string]>): ControlUiHint {
  return {
    widget: 'select',
    options: options.map(([value, label]) => ({ value, label }))
  };
}

function disabled(
  descriptor: NativeControlDescriptor,
  targetKind: NativeControlTargetKind,
  reason: string,
  privateProbe?: TransportPrivateProbeStatus | undefined
): NativeControlAvailability {
  return {
    visible: true,
    enabled: false,
    reason,
    targetKind,
    requiredRole: descriptor.requiredRole,
    implementation: descriptor.implementation,
    ...(privateProbe ? { privateProbe: { id: privateProbe.id, status: privateProbe.status, ...(privateProbe.detail ? { detail: privateProbe.detail } : {}) } } : {})
  };
}

function missingRoleReason(requiredRole: NativeControlRequiredRole, role: NativeControlRoleSnapshot): string | undefined {
  switch (requiredRole) {
    case 'member':
      return role.botIsMember ? undefined : 'Bot is not a member of this chat.';
    case 'group_admin':
      return role.botGroupRole === 'admin' || role.botGroupRole === 'super_admin'
        ? undefined
        : 'Bot is not a group admin.';
    case 'group_super_admin':
      return role.botGroupRole === 'super_admin'
        ? undefined
        : 'Bot is not the group super admin/creator.';
    case 'community_admin':
      return role.botCommunityRole === 'admin' || role.botCommunityRole === 'owner'
        ? undefined
        : 'Bot is not a community admin.';
    case 'community_owner':
      return role.botCommunityRole === 'owner'
        ? undefined
        : 'Bot is not the community owner.';
  }
}

function currentValueField(
  descriptor: NativeControlDescriptor,
  metadata: GroupMetadataSnapshot | undefined
): { currentValue?: unknown } {
  const rawValue = descriptor.currentValuePaths
    ?.map((path) => valueAtPath({ ...metadata, raw: metadata?.raw }, path))
    .find((candidate) => candidate !== undefined);
  const value = normalizeCurrentValue(descriptor.id, rawValue);
  return value === undefined ? {} : { currentValue: value };
}

function normalizeCurrentValue(controlId: string, value: unknown): unknown {
  switch (controlId) {
    case 'community.groupCreatePermission':
      return typeof value === 'boolean'
        ? value ? 'everyone' : 'community_admins'
        : undefined;
    case 'community.groupVisibility':
      return typeof value === 'boolean'
        ? value ? 'hidden' : 'visible'
        : undefined;
    case 'community.memberAddPermission':
      return memberAddModeValue(value, 'community_admins', 'everyone');
    case 'community.generalChat.joinApproval':
    case 'group.joinApproval':
    case 'group.sendForAdminReview':
      return typeof value === 'boolean' ? value : undefined;
    case 'group.infoEditPermission':
      return typeof value === 'boolean'
        ? value ? 'admins_only' : 'all_members'
        : undefined;
    case 'group.sendMessagesPermission':
      return typeof value === 'boolean'
        ? value ? 'admins_only' : 'all_members'
        : undefined;
    case 'group.memberAddPermission':
    case 'group.inviteLinkPermission':
      return memberAddModeValue(value, 'admins_only', 'all_members');
    case 'group.disappearingMessages':
      return disappearingMessagesValue(value);
    default:
      return value;
  }
}

function memberAddModeValue(value: unknown, adminValue: 'admins_only' | 'community_admins', allValue: 'all_members' | 'everyone'): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  if (value.startsWith('all_member')) {
    return allValue;
  }
  if (value.startsWith('admin')) {
    return adminValue;
  }
  return undefined;
}

function disappearingMessagesValue(value: unknown): string | undefined {
  const seconds = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : NaN;
  switch (seconds) {
    case 0:
      return 'off';
    case 86400:
      return '24h';
    case 604800:
      return '7d';
    case 7776000:
      return '90d';
    default:
      return undefined;
  }
}

function valueAtPath(source: unknown, path: string): unknown {
  let cursor: unknown = source;
  for (const segment of path.split('.')) {
    if (!isRecord(cursor)) {
      return undefined;
    }
    cursor = cursor[segment];
  }
  return cursor;
}

function schemaForControl(schema: ControlSchemaMetadata): z.ZodTypeAny {
  switch (schema.type) {
    case 'string':
    case 'secret':
      return z.string();
    case 'number':
      return z.coerce.number();
    case 'boolean':
      return z.boolean();
    case 'enum':
      return z.enum(enumValues(schema));
    case 'array':
      return z.array(schemaForControl(schema.items ?? { type: 'string' }));
    case 'object':
      return z.object(Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, childSchema]) => [
        key,
        childSchema.required ? schemaForControl(childSchema) : schemaForControl(childSchema).optional()
      ]))).passthrough();
  }
}

function enumValues(schema: ControlSchemaMetadata): [string, ...string[]] {
  const values = (schema.enum ?? []).map((option) => option.value);
  return values.length ? values as [string, ...string[]] : [''] as [string, ...string[]];
}

function defaultForSchema(schema: ControlSchemaMetadata): unknown {
  switch (schema.type) {
    case 'array':
      return [];
    case 'boolean':
      return false;
    case 'number':
      return 0;
    case 'object':
      return {};
    case 'enum':
      return schema.enum?.[0]?.value ?? '';
    default:
      return '';
  }
}

async function resolveStableControlIdentity(
  identities: NativeControlIdentityResolver,
  wid: string,
  label: string,
  resolutionErrors: string[]
): Promise<StableIdentityAddressResolution | undefined> {
  try {
    return await identities.resolveStableIdentity(wid);
  } catch (error) {
    resolutionErrors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function metadataOwnerWids(raw: JsonValue | undefined): string[] {
  if (!raw || !isRecord(raw)) {
    return [];
  }
  const candidates = [
    raw.owner,
    raw.ownerWid,
    raw.communityOwner,
    raw.creator,
    raw.createdBy,
    raw.superadmin,
    raw.superAdmin
  ];
  return [...new Set(candidates
    .map((candidate) => serializedWid(candidate))
    .filter((candidate): candidate is string => Boolean(candidate)))];
}

function serializedWid(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const serialized = value._serialized;
  if (typeof serialized === 'string') {
    return serialized;
  }
  const user = value.user;
  const server = value.server;
  if (typeof user === 'string' && typeof server === 'string') {
    return `${user}@${server}`;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
