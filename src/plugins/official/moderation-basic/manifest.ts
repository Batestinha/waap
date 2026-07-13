import { moderationConfigSchema } from './config';
import { moderationMessages } from './messages';
import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';

export const moderationManifest: PluginManifest = {
  pluginId: 'official.moderation-basic',
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.moderation-basic',
  descriptionKey: 'official.moderation-basic.description',
  defaultMessages: moderationMessages,
  commands: [
    '/mod status',
    '/mod rules',
    '/mod set',
    '/mod allow-domain',
    '/mod block-domain',
    '/mod banned',
    '/mod warn',
    '/mod pardon',
    '/mod warnings',
    '/mod lock',
    '/mod unlock',
    '/mod test'
  ],
  eventSubscriptions: ['message', 'participant.change', 'plugin.job'],
  requiredPermissions: ['plugin.configure'],
  requiredBotCapabilities: [],
  configSchema: moderationConfigSchema,
  dangerousActions: [
    'message.delete',
    'group.removeParticipant',
    'group.lockMessages',
    'group.unlockMessages',
    'group.revokeInvite'
  ],
  backgroundJobs: ['warning.expire', 'raid.unlock', 'temporary.lock.expire'],
  cancellation: { workflows: [] },
  assistant: {
    summary: 'Basic group moderation policies for links, banned phrases, flooding, media, warnings, locks, and raid response.',
    useCases: [
      'Explain whether moderation is enabled, dry-run, or enforcing actions.',
      'Suggest conservative moderation setup before delete, lock, remove, or invite revocation behavior.',
      'Test moderation rules against sample text before enabling disruptive actions.'
    ],
    prerequisites: [
      'The plugin must be enabled in the target scope.',
      'Delete, remove, lock, and invite revocation actions also require the matching bot group capability and management mode.'
    ],
    workflows: [
      {
        intent: 'moderation_status',
        description: 'Inspect moderation configuration and currently configured rules.',
        commands: ['/mod status', '/mod rules']
      },
      {
        intent: 'moderation_configure',
        description: 'Change moderation policies and rule lists.',
        commands: ['/mod set', '/mod allow-domain', '/mod block-domain', '/mod banned']
      },
      {
        intent: 'moderation_warn',
        description: 'Manually warn, pardon, or inspect warning history for a member.',
        commands: ['/mod warn', '/mod pardon', '/mod warnings']
      },
      {
        intent: 'moderation_lock',
        description: 'Lock or unlock group messaging through audited moderation commands.',
        commands: ['/mod lock', '/mod unlock']
      }
    ]
  }
};
