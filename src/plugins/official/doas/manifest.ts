import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { doasConfigSchema } from './config';
import { doasMessages } from './messages';

export const DOAS_PLUGIN_ID = 'official.doas';

export const DOAS_PERMISSIONS = {
  inspect: 'doas.inspect',
  moderate: 'doas.moderate',
  membership: 'doas.membership',
  profile: 'doas.profile',
  admin: 'doas.admin',
  communityFanout: 'doas.community-fanout',
  configure: 'doas.configure'
} as const;

export const doasManifest: PluginManifest = {
  pluginId: DOAS_PLUGIN_ID,
  kind: 'managed_group',
  version: '0.2.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.doas',
  descriptionKey: 'official.doas.description',
  defaultMessages: doasMessages,
  commands: [
    '/doas status',
    '/doas lock',
    '/doas unlock',
    '/doas delete',
    '/doas approve',
    '/doas reject',
    '/doas add',
    '/doas remove',
    '/doas promote',
    '/doas demote',
    '/doas subject',
    '/doas description',
    '/doas info-lock',
    '/doas info-unlock',
    '/doas revoke-invite',
    '/doas unlink-community',
    '/doas leave',
    '/doas decommission-group',
    '/doas decommission-community',
    '/doas decommission-community-children'
  ],
  requiredPermissions: [
    DOAS_PERMISSIONS.inspect,
    DOAS_PERMISSIONS.moderate,
    DOAS_PERMISSIONS.membership,
    DOAS_PERMISSIONS.profile,
    DOAS_PERMISSIONS.admin,
    DOAS_PERMISSIONS.communityFanout,
    DOAS_PERMISSIONS.configure
  ],
  requiredBotCapabilities: [],
  configSchema: doasConfigSchema,
  dangerousActions: [
    'message.delete',
    'group.addParticipant',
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
    'group.approveMembershipRequest',
    'group.rejectMembershipRequest',
    'community.unlinkGroup',
    'group.leave',
    'group.decommission',
    'community.decommission',
    'community.decommissionWithChildren'
  ],
  backgroundJobs: [],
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
        commands: ['/doas lock', '/doas unlock', '/doas delete', '/doas revoke-invite', '/doas unlink-community', '/doas leave', '/doas decommission-group', '/doas decommission-community', '/doas decommission-community-children']
      },
      {
        intent: 'doas_membership',
        description: 'Approve, reject, add, or remove members through bot-mediated admin actions.',
        commands: ['/doas approve', '/doas reject', '/doas add', '/doas remove']
      },
      {
        intent: 'doas_profile',
        description: 'Change group subject, description, or info edit lock state.',
        commands: ['/doas subject', '/doas description', '/doas info-lock', '/doas info-unlock']
      },
      {
        intent: 'doas_admin',
        description: 'Promote or demote group admins with explicit confirmation.',
        commands: ['/doas promote', '/doas demote']
      }
    ]
  }
};
