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
  backgroundJobs: [],
  assistant: {
    summary: 'Advisory natural-language assistant that answers scoped operations questions and can propose eligible commands from runtime context.',
    useCases: [
      'Answer what the bot can do in the current group or platform scope.',
      'Explain why a plugin capability is unavailable.',
      'Propose safe commands from the filtered command inventory, with confirmation before execution.'
    ],
    prerequisites: [
      'enabled=true in the target scope.',
      'OpenAI natural-language behavior requires model.provider=openai and the configured credential setting.',
      'Command execution requires allowCommandExecution=true and still goes through confirmation, permissions, capability checks, and audit.'
    ],
    limitations: [
      'The assistant should only use supplied runtime context and must not claim changes were applied before command execution.',
      'Assistant self-configuration, permission administration, owner/subowner administration, and plugin lifecycle mutations are not assistant-executable.'
    ],
    workflows: [
      {
        intent: 'assistant_status',
        description: 'Inspect whether assistant replies, confirmation, execution, and model provider are enabled.',
        commands: ['/assistant status']
      },
      {
        intent: 'assistant_configure',
        description: 'Enable, disable, or configure assistant behavior for the scope.',
        commands: ['/assistant on', '/assistant off', '/assistant config']
      },
      {
        intent: 'assistant_ask',
        description: 'Ask scoped group or platform operations questions.',
        commands: ['/assistant ask', '/assistant platform']
      },
      {
        intent: 'assistant_quota',
        description: 'Inspect or override assistant request quotas for a user.',
        commands: ['/assistant quota']
      }
    ]
  }
};
