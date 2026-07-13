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
  ],
  cancellation: { workflows: [] },
  assistant: {
    summary: 'Scheduled announcements, immediate announcements, quiet hours, and scheduled group locks for a managed group.',
    useCases: [
      'Schedule or inspect announcements for the current scope.',
      'Configure quiet hours that suppress announcements or lock the group.',
      'Schedule one-time group locks and unlocks.'
    ],
    prerequisites: [
      'The plugin must be enabled in the target scope.',
      'Group locking requires the bot to be able to lock and unlock group messaging.'
    ],
    workflows: [
      {
        intent: 'schedule_announcement',
        description: 'Create, list, pause, resume, or remove scheduled announcements.',
        commands: ['/schedule add', '/schedule list', '/schedule pause', '/schedule resume', '/schedule remove']
      },
      {
        intent: 'announce',
        description: 'Send an announcement now or schedule one at a specific time.',
        commands: ['/announce now', '/announce at']
      },
      {
        intent: 'quiet_hours',
        description: 'Inspect, configure, enable, or disable quiet-hours behavior.',
        commands: ['/quiet-hours status', '/quiet-hours set', '/quiet-hours on', '/quiet-hours off']
      },
      {
        intent: 'group_lock_schedule',
        description: 'Schedule, list, or remove planned group locks.',
        commands: ['/group-lock at', '/group-lock list', '/group-lock remove']
      }
    ]
  }
};
