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
  backgroundJobs: ['warning.expire', 'raid.unlock', 'temporary.lock.expire']
};
