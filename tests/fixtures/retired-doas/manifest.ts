import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import { WABP_OFFICIAL_AUTHOR } from '../../../src/plugins/official/author';
import { doasConfigSchema } from './config';
import { doasMessages } from './messages';
import {
  DOAS_PRIVATE_POLL_PUBLISH_METHOD,
  DOAS_PRIVATE_POLL_PUBLISH_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_RECONCILE_METHOD,
  DOAS_PRIVATE_POLL_RECONCILE_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_RELEASE_METHOD,
  DOAS_PRIVATE_POLL_RELEASE_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_SERVICE_ID,
  DOAS_POLL_PUBLISH_METHOD,
  DOAS_POLL_PUBLISH_TIMEOUT_MS,
  DOAS_POLL_RECONCILE_METHOD,
  DOAS_POLL_RECONCILE_TIMEOUT_MS,
  DOAS_POLL_SERVICE_ID
} from './serviceApi';

export const DOAS_PLUGIN_ID = 'official.doas';

export const DOAS_PERMISSIONS = {
  inspect: 'doas.inspect',
  moderate: 'doas.moderate',
  membership: 'doas.membership',
  profile: 'doas.profile',
  messagePin: 'doas.message-pin',
  retention: 'doas.retention',
  privacy: 'doas.privacy',
  mediaProfile: 'doas.media-profile',
  messageSend: 'doas.message-send',
  inviteRead: 'doas.invite-read',
  groupCreate: 'doas.group-create',
  communityCreate: 'doas.community-create',
  communitySettings: 'doas.community-settings',
  chatDelete: 'doas.chat-delete',
  admin: 'doas.admin',
  communityFanout: 'doas.community-fanout',
  configure: 'doas.configure'
} as const;

export const doasManifest: PluginManifest = {
  pluginId: DOAS_PLUGIN_ID,
  name: 'Do As',
  author: WABP_OFFICIAL_AUTHOR,
  kind: 'managed_group',
  version: '0.4.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.doas',
  descriptionKey: 'official.doas.description',
  defaultMessages: doasMessages,
  commands: [
    '/doas status',
    '/doas lock',
    '/doas unlock',
    '/doas delete',
    '/doas pin',
    '/doas unpin',
    '/doas send',
    '/doas send-media',
    '/doas send-document',
    '/doas approve',
    '/doas reject',
    '/doas add',
    '/doas add-history',
    '/doas remove',
    '/doas promote',
    '/doas demote',
    '/doas subject',
    '/doas description',
    '/doas picture',
    '/doas picture-clear',
    '/doas info-lock',
    '/doas info-unlock',
    '/doas member-add',
    '/doas join-approval',
    '/doas disappearing',
    '/doas report-to-admin',
    '/doas invite-link',
    '/doas revoke-invite',
    '/doas unlink-community',
    '/doas leave',
    '/doas create-group',
    '/doas delete-chat',
    '/doas create-community',
    '/doas create-child-group',
    '/doas community-group-create',
    '/doas dismantle-group',
    '/doas dismantle-community'
  ],
  help: {
    featureId: 'doas',
    titleKey: 'official.doas.help.feature.title',
    summaryKey: 'official.doas.help.feature.summary',
    order: 60,
    aliases: ['do as', 'administration', 'moderation'],
    topics: [
      {
        topicId: 'messages',
        titleKey: 'official.doas.help.topic.messages.title',
        summaryKey: 'official.doas.help.topic.messages.summary',
        order: 10,
        commands: ['/doas lock', '/doas unlock', '/doas delete', '/doas pin', '/doas unpin', '/doas send', '/doas send-media', '/doas send-document'],
        instructionKeys: ['official.doas.help.topic.messages.instruction'],
        keywords: ['message', 'send', 'delete', 'pin', 'lock']
      },
      {
        topicId: 'members',
        titleKey: 'official.doas.help.topic.members.title',
        summaryKey: 'official.doas.help.topic.members.summary',
        order: 20,
        commands: ['/doas approve', '/doas reject', '/doas add', '/doas add-history', '/doas remove', '/doas promote', '/doas demote', '/doas member-add', '/doas join-approval'],
        instructionKeys: ['official.doas.help.topic.members.instruction'],
        keywords: ['member', 'participant', 'approve', 'remove', 'admin']
      },
      {
        topicId: 'settings',
        titleKey: 'official.doas.help.topic.settings.title',
        summaryKey: 'official.doas.help.topic.settings.summary',
        order: 30,
        commands: ['/doas status', '/doas subject', '/doas description', '/doas picture', '/doas picture-clear', '/doas info-lock', '/doas info-unlock', '/doas disappearing', '/doas report-to-admin'],
        instructionKeys: ['official.doas.help.topic.settings.instruction'],
        keywords: ['settings', 'profile', 'subject', 'description', 'privacy']
      },
      {
        topicId: 'invites',
        titleKey: 'official.doas.help.topic.invites.title',
        summaryKey: 'official.doas.help.topic.invites.summary',
        order: 40,
        commands: ['/doas invite-link', '/doas revoke-invite'],
        instructionKeys: ['official.doas.help.topic.invites.instruction'],
        keywords: ['invite', 'link', 'revoke']
      },
      {
        topicId: 'communities',
        titleKey: 'official.doas.help.topic.communities.title',
        summaryKey: 'official.doas.help.topic.communities.summary',
        order: 50,
        commands: ['/doas unlink-community', '/doas create-community', '/doas create-child-group', '/doas community-group-create', '/doas dismantle-community'],
        instructionKeys: ['official.doas.help.topic.communities.instruction'],
        keywords: ['community', 'child group', 'unlink', 'create']
      },
      {
        topicId: 'lifecycle',
        titleKey: 'official.doas.help.topic.lifecycle.title',
        summaryKey: 'official.doas.help.topic.lifecycle.summary',
        order: 60,
        commands: ['/doas leave', '/doas create-group', '/doas delete-chat', '/doas dismantle-group'],
        instructionKeys: ['official.doas.help.topic.lifecycle.instruction'],
        keywords: ['group', 'create', 'leave', 'delete', 'dismantle']
      }
    ]
  },
  requiredPermissions: [
    DOAS_PERMISSIONS.inspect,
    DOAS_PERMISSIONS.moderate,
    DOAS_PERMISSIONS.membership,
    DOAS_PERMISSIONS.profile,
    DOAS_PERMISSIONS.messagePin,
    DOAS_PERMISSIONS.retention,
    DOAS_PERMISSIONS.privacy,
    DOAS_PERMISSIONS.mediaProfile,
    DOAS_PERMISSIONS.messageSend,
    DOAS_PERMISSIONS.inviteRead,
    DOAS_PERMISSIONS.groupCreate,
    DOAS_PERMISSIONS.communityCreate,
    DOAS_PERMISSIONS.communitySettings,
    DOAS_PERMISSIONS.chatDelete,
    DOAS_PERMISSIONS.admin,
    DOAS_PERMISSIONS.communityFanout,
    DOAS_PERMISSIONS.configure
  ],
  requiredBotCapabilities: [],
  configSchema: doasConfigSchema,
  dangerousActions: [
    'message.delete',
    'message.pin',
    'message.unpin',
    'group.addParticipant',
    'group.addParticipantsWithHistory',
    'group.removeParticipant',
    'group.promoteParticipant',
    'group.demoteParticipant',
    'group.lockMessages',
    'group.unlockMessages',
    'group.lockInfo',
    'group.unlockInfo',
    'group.revokeInvite',
    'group.setSubject',
    'group.setDescription',
    'group.setAddMembersAdminsOnly',
    'group.setMembershipApprovalMode',
    'group.setDisappearingMessages',
    'group.setReportToAdminMode',
    'group.setPicture',
    'group.deletePicture',
    'group.approveMembershipRequest',
    'group.rejectMembershipRequest',
    'community.unlinkGroup',
    'group.leave',
    'group.create',
    'community.create',
    'community.createChildGroup',
    'community.setGroupCreateEveryoneAllowed',
    'group.dismantle',
    'community.dismantle',
    'chat.delete'
  ],
  backgroundJobs: [],
  cancellation: { workflows: [] },
  services: [{
    serviceId: DOAS_POLL_SERVICE_ID,
    description: 'Audited bot-mediated WhatsApp poll publishing for scoped plugin workflows.',
    methods: [{
      name: DOAS_POLL_PUBLISH_METHOD,
      access: 'mutation',
      timeoutMs: DOAS_POLL_PUBLISH_TIMEOUT_MS,
      description: 'Publish a WhatsApp poll after doas configuration, capability, and content-limit checks.'
    }, {
      name: DOAS_POLL_RECONCILE_METHOD,
      access: 'read',
      availability: 'installed',
      timeoutMs: DOAS_POLL_RECONCILE_TIMEOUT_MS,
      description: 'Read the authoritative whatsmeow receipt for an idempotent poll publication.'
    }]
  }, {
    serviceId: DOAS_PRIVATE_POLL_SERVICE_ID,
    description: 'Membership-bound private WhatsApp poll publishing for scoped plugin workflows.',
    methods: [{
      name: DOAS_PRIVATE_POLL_PUBLISH_METHOD,
      access: 'mutation',
      timeoutMs: DOAS_PRIVATE_POLL_PUBLISH_TIMEOUT_MS,
      description: 'Publish an idempotent private poll to a current member of the originating managed group.'
    }, {
      name: DOAS_PRIVATE_POLL_RECONCILE_METHOD,
      access: 'read',
      availability: 'installed',
      timeoutMs: DOAS_PRIVATE_POLL_RECONCILE_TIMEOUT_MS,
      description: 'Read the authoritative whatsmeow receipt for a private poll publication.'
    }, {
      name: DOAS_PRIVATE_POLL_RELEASE_METHOD,
      access: 'mutation',
      timeoutMs: DOAS_PRIVATE_POLL_RELEASE_TIMEOUT_MS,
      description: 'Release the caller-owned whatsmeow history hold for one private poll publication.'
    }]
  }],
  assistant: {
    summary: 'Delegated, scoped WhatsApp group and community administration actions performed by the bot after permission, mode, capability, preview, and confirmation checks.',
    useCases: [
      'Let scoped delegates lock or unlock group messaging without giving them broad platform administration.',
      'Let trusted delegates approve, reject, add, remove, promote, or demote members through audited bot actions.',
      'Preview exact participant targets by listing members, filtering admins or normal members, and excluding the bot, requester, protected owners, or super-admins before execution.',
      'Apply selected admin actions across enrolled community child groups when fan-out is explicitly enabled.'
    ],
    prerequisites: [
      'The plugin must be enabled in the target scope and config.enabled must be true for mutations.',
      'The caller needs the permission tier for the requested action.',
      'The bot must be a group admin with the WhatsApp capability required for each emitted action.'
    ],
    limitations: [
      'Private chat targets must match an enrolled managed group or community by exact display name or chat ID.',
      'Community fan-out is disabled by default and requires the doas.community-fanout permission.',
      'Destructive participant actions are explicitly refused when the target is the WhatsApp session.'
    ],
    workflows: [
      {
        intent: 'doas_status',
        description: 'Inspect do-as configuration and current target capability state.',
        commands: ['/doas status']
      },
      {
        intent: 'doas_moderate',
        description: 'Lock or unlock messaging, delete a replied-to message, or revoke the invite link.',
        commands: ['/doas lock', '/doas unlock', '/doas delete', '/doas pin', '/doas unpin', '/doas send', '/doas send-media', '/doas send-document', '/doas revoke-invite', '/doas unlink-community', '/doas leave', '/doas delete-chat', '/doas dismantle-group', '/doas dismantle-community']
      },
      {
        intent: 'doas_membership',
        description: 'Approve, reject, add, or remove members through bot-mediated admin actions.',
        commands: ['/doas approve', '/doas reject', '/doas add', '/doas add-history', '/doas remove', '/doas member-add', '/doas join-approval']
      },
      {
        intent: 'doas_profile',
        description: 'Change group subject, description, or info edit lock state.',
        commands: ['/doas subject', '/doas description', '/doas picture', '/doas picture-clear', '/doas info-lock', '/doas info-unlock', '/doas disappearing', '/doas report-to-admin', '/doas invite-link']
      },
      {
        intent: 'doas_admin',
        description: 'Promote or demote group admins with explicit confirmation.',
        commands: ['/doas promote', '/doas demote', '/doas create-group', '/doas create-community', '/doas create-child-group', '/doas community-group-create']
      }
    ]
  }
};
