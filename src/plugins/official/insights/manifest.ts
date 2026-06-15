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
  backgroundJobs: ['weekly.report']
};
