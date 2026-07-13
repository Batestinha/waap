import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { insightsConfigSchema } from './config';
import { insightsMessages } from './messages';

export const insightsManifest: PluginManifest = {
  pluginId: 'official.insights',
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.insights',
  descriptionKey: 'official.insights.description',
  defaultMessages: insightsMessages,
  commands: [
    '/stats today',
    '/stats week',
    '/stats members',
    '/stats activity',
    '/stats links',
    '/stats media',
    '/stats moderation',
    '/report weekly',
    '/report send-now'
  ],
  eventSubscriptions: ['message', 'participant.change', 'plugin.job'],
  requiredPermissions: ['plugin.configure'],
  requiredBotCapabilities: [],
  configSchema: insightsConfigSchema,
  dangerousActions: [],
  backgroundJobs: ['weekly.report'],
  cancellation: { workflows: [] },
  assistant: {
    summary: 'Group insights and reports for message activity, member activity, links, media, and moderation events.',
    useCases: [
      'Answer what activity reporting is available in the current scope.',
      'Run daily, weekly, member, activity, link, media, or moderation reports.',
      'Trigger a weekly report immediately when reports are configured.'
    ],
    prerequisites: [
      'The plugin must be enabled in the target scope.',
      'Collection settings determine which insight reports have useful data.'
    ],
    workflows: [
      {
        intent: 'inspect_activity',
        description: 'Show scoped activity reports for recent messages, members, links, media, or moderation.',
        commands: ['/stats today', '/stats week', '/stats members', '/stats activity', '/stats links', '/stats media', '/stats moderation']
      },
      {
        intent: 'weekly_report',
        description: 'Inspect or send the configured weekly report.',
        commands: ['/report weekly', '/report send-now']
      }
    ]
  }
};
