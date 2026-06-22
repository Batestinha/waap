import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { assistantConfigSchema } from '../../../platform/nlAssistant';
import { assistantMessages } from './messages';

export const assistantManifest: PluginManifest = {
  pluginId: 'official.nl-assistant',
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.nl-assistant',
  descriptionKey: 'official.nl-assistant.description',
  defaultMessages: assistantMessages,
  commands: [
    '/assistant status',
    '/assistant on',
    '/assistant off',
    '/assistant config',
    '/assistant quota',
    '/assistant ask',
    '/assistant platform'
  ],
  eventSubscriptions: ['message'],
  requiredPermissions: ['plugin.configure'],
  requiredBotCapabilities: [],
  configSchema: assistantConfigSchema,
  dangerousActions: [],
  backgroundJobs: []
};
