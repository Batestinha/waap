import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { archiveHistoryOnJoinConfigSchema } from './config';
import { archiveHistoryOnJoinMessages } from './messages';

export const archiveHistoryOnJoinManifest: PluginManifest = {
  pluginId: 'official.archive-history-on-join',
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.archive-history-on-join',
  descriptionKey: 'official.archive-history-on-join.description',
  defaultMessages: archiveHistoryOnJoinMessages,
  commands: [],
  eventSubscriptions: ['participant.change'],
  requiredPermissions: ['plugin.configure'],
  requiredBotCapabilities: [],
  configSchema: archiveHistoryOnJoinConfigSchema,
  dangerousActions: [],
  backgroundJobs: [],
  assistant: {
    summary: 'Automatically sends existing non-empty HTML chat archive exports to new members after they join or are approved.',
    useCases: [
      'Explain whether new members will receive archived group history.',
      'Describe which participant arrival events trigger archive delivery.',
      'Summarize archive delivery size limits and duplicate suppression.'
    ],
    prerequisites: [
      'The plugin must be enabled in the target managed scope.',
      'Archive policy should include the target managed scope before members arrive.',
      'Chat archiving must already have captured retained messages for the group.',
      'The runtime must provide the scoped chat archive export helper.'
    ],
    limitations: [
      'The plugin does not replay or backfill archive data on join events.',
      'Membership requests are ignored until WhatsApp reports that the user joined or was approved.'
    ]
  }
};
