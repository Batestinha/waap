import { z } from 'zod';
import { validateFeatureManifest, type FeatureManifest } from './featureManifest';

export const FEATURE_MANIFESTS: FeatureManifest[] = [
  validateFeatureManifest({
    featureId: 'groups.core',
    version: '0.1.0',
    description: 'Logical scope and group enrollment management.',
    commands: ['/gm discover', '/gm add-group', '/gm new-scope', '/gm attach', '/gm detach', '/gm mode', '/gm health', '/gm leave'],
    requiredPermissions: ['group.scope.manage'],
    requiredBotCapabilities: [],
    configSchema: z.object({}),
    dangerousActions: ['/gm leave'],
    backgroundJobs: ['group.capabilityCheck']
  }),
  validateFeatureManifest({
    featureId: 'features.core',
    version: '0.1.0',
    description: 'Feature enablement and configuration per scope.',
    commands: ['/fm list', '/fm enable', '/fm disable', '/fm config', '/fm status', '/fm test', '/fm explain'],
    requiredPermissions: ['feature.enable', 'feature.configure'],
    requiredBotCapabilities: [],
    configSchema: z.object({}),
    dangerousActions: ['/fm disable'],
    backgroundJobs: []
  }),
  validateFeatureManifest({
    featureId: 'permissions.core',
    version: '0.1.0',
    description: 'Scoped RBAC roles, permissions, overrides, and explanations.',
    commands: ['/pm roles', '/pm grant', '/pm revoke', '/pm matrix', '/pm who-can', '/pm why', '/pm simulate'],
    requiredPermissions: ['permission.grant', 'permission.revoke', 'permission.inspect'],
    requiredBotCapabilities: [],
    configSchema: z.object({}),
    dangerousActions: ['/pm grant', '/pm revoke'],
    backgroundJobs: []
  }),
  validateFeatureManifest({
    featureId: 'access.core',
    version: '0.1.0',
    description: 'Known account classification, access-plane inspection, and access sync.',
    commands: [
      '/whoami',
      '/am me',
      '/am inspect',
      '/am sources',
      '/am explain',
      '/am list',
      '/am refresh',
      '/am refresh-contacts'
    ],
    requiredPermissions: ['permission.inspect'],
    requiredBotCapabilities: ['isKnownContact', 'getKnownContacts', 'getGroupParticipants'],
    configSchema: z.object({}),
    dangerousActions: [],
    backgroundJobs: []
  }),
  validateFeatureManifest({
    featureId: 'polls.core',
    version: '0.1.0',
    description: 'Poll creation, closing, result capture, and finalization jobs.',
    commands: ['/poll create', '/poll close', '/poll results', '/poll cancel'],
    requiredPermissions: ['poll.create', 'poll.close', 'poll.read_results', 'poll.cancel'],
    requiredBotCapabilities: ['sendPoll'],
    configSchema: z.object({
      defaultCloseMinutes: z.number().int().positive().default(60)
    }),
    dangerousActions: ['/poll close', '/poll cancel'],
    backgroundJobs: ['poll.finalize']
  }),
  validateFeatureManifest({
    featureId: 'events.core',
    version: '0.1.0',
    description: 'Event planning, poll-to-event workflows, and local ICS feeds.',
    commands: ['/event plan', '/event create', '/event list', '/event cancel', '/event calendar', '/event export-ics'],
    requiredPermissions: ['event.create', 'event.edit', 'event.cancel', 'event.export_ics'],
    requiredBotCapabilities: [],
    configSchema: z.object({
      winnerPolicy: z.enum(['plurality', 'top_n', 'quorum', 'creator_tiebreak', 'manual_finalize']).default('plurality')
    }),
    dangerousActions: ['/event cancel'],
    backgroundJobs: ['calendar.regenerate']
  }),
  validateFeatureManifest({
    featureId: 'gallery.piwigo',
    version: '0.1.0',
    description: 'WhatsApp document staging and upload to a scoped Piwigo gallery.',
    commands: ['/gallery link', '/gallery unlink', '/gallery status', '/gallery upload', '/gallery albums', '/gallery approve'],
    requiredPermissions: ['gallery.link_account', 'gallery.upload', 'gallery.approve', 'gallery.manage_album'],
    requiredBotCapabilities: ['downloadMedia', 'sendDocument'],
    configSchema: z.object({
      baseUrl: z.string().url().optional(),
      authMode: z.enum(['api_key', 'session_login']).default('api_key')
    }),
    dangerousActions: ['/gallery unlink', '/gallery approve'],
    backgroundJobs: ['piwigo.upload']
  }),
  validateFeatureManifest({
    featureId: 'moderation.core',
    version: '0.1.0',
    description: 'Bot-mediated sudo-style moderation with confirmations and audit logs.',
    commands: [
      '/mod warn',
      '/mod remove',
      '/mod revoke-invite',
      '/mod lock',
      '/mod unlock',
      '/mod info-lock',
      '/mod approve-join',
      '/mod reject-join'
    ],
    requiredPermissions: ['mod.warn', 'mod.remove_member', 'mod.revoke_invite', 'mod.lock_group', 'mod.unlock_group'],
    requiredBotCapabilities: ['canRemoveMembers', 'canChangeInfo'],
    configSchema: z.object({
      confirmationText: z.literal('CONFIRM').default('CONFIRM')
    }),
    dangerousActions: ['/mod remove', '/mod revoke-invite', '/mod lock', '/mod unlock'],
    backgroundJobs: []
  }),
  validateFeatureManifest({
    featureId: 'tags.core',
    version: '0.1.0',
    description: 'Bot-owned scoped metadata tags for identities.',
    commands: ['/tag list', '/tag assign', '/tag revoke', '/tag search'],
    requiredPermissions: ['tag.assign', 'tag.revoke'],
    requiredBotCapabilities: [],
    configSchema: z.object({}),
    dangerousActions: ['/tag revoke'],
    backgroundJobs: []
  })
];

export function getFeatureManifest(featureId: string): FeatureManifest | undefined {
  return FEATURE_MANIFESTS.find((manifest) => manifest.featureId === featureId);
}
