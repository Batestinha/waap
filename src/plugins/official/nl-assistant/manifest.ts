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
  cancellation: {
    workflows: [
      {
        id: 'assistant-run',
        description: 'In-flight assistant model runs and pending assistant tool approvals.',
        mode: 'core-owned',
        scope: 'actor-chat',
        commands: ['/assistant ask', '/assistant platform'],
        cancellableStates: ['running', 'pending-approval'],
        terminalStates: ['completed', 'cancelled', 'failed'],
        effects: ['abort-run', 'clear-pending-tool-approval']
      }
    ]
  },
  assistant: {
    summary: 'Natural-language assistant that answers scoped operations questions and can call audited runtime tools from supplied context.',
    useCases: [
      'Answer what the bot can do in the current group or platform scope.',
      'Explain why a plugin capability is unavailable.',
      'Call safe read-only tools and request confirmation for elevated runtime tools.'
    ],
    prerequisites: [
      'enabled=true in the target scope.',
      'External natural-language behavior supports OpenAI, Anthropic, Google Gemini, OpenRouter, and Ollama through provider-specific encrypted modelCredentials.*.apiKey settings.',
      'Elevated tool execution still goes through confirmation, permissions, capability checks, and audit.'
    ],
    limitations: [
      'The assistant should only use supplied runtime context and tool results and must not claim changes were applied before tool execution.',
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
        description: 'Ask scoped group or platform operations questions and let the assistant use available tools.',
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
