import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { schedulerConfigSchema } from './config';
import { schedulerMessages } from './messages';

export const schedulerManifest: PluginManifest = {
  pluginId: 'official.scheduler-announcements',
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.scheduler-announcements',
  descriptionKey: 'official.scheduler-announcements.description',
  defaultMessages: schedulerMessages,
  commands: [
    '/schedule add',
    '/schedule list',
    '/schedule remove',
    '/schedule pause',
    '/schedule resume',
    '/announce now',
    '/announce at',
    '/quiet-hours status',
    '/quiet-hours set',
    '/quiet-hours on',
    '/quiet-hours off',
    '/group-lock at',
    '/group-lock list',
    '/group-lock remove'
  ],
  eventSubscriptions: ['plugin.job'],
  requiredPermissions: ['plugin.configure'],
  requiredBotCapabilities: [],
  configSchema: schedulerConfigSchema,
  dangerousActions: [
    'group.lockMessages',
    'group.unlockMessages'
  ],
  backgroundJobs: [
    'announcement.send',
    'announcement.reschedule',
    'group-lock.lock',
    'group-lock.unlock',
    'quiet-hours.lock',
    'quiet-hours.unlock'
  ]
};
