import { conversationTask, humourTask } from '../../../platform/nlAssistant/modelTiers';
import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { WABP_OFFICIAL_AUTHOR } from '../author';
import { assistantConfigSchema } from '../../../platform/nlAssistant';
import { personalityReflectionJob } from '../../../platform/nlAssistant/personality';
import { assistantMessages } from './messages';

export const assistantManifest: PluginManifest = {
  pluginId: 'official.nl-assistant',
  name: 'AI Assistant',
  hostContracts: [{ contract: 'host.workflow-caller.assistant.v1' }],
  author: WABP_OFFICIAL_AUTHOR,
  kind: 'managed_group',
  version: '0.6.1',
  aiTasks: [conversationTask, humourTask],
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.nl-assistant',
  descriptionKey: 'official.nl-assistant.description',
  defaultMessages: assistantMessages,
  dependencies: [],
  integrations: [
    { pluginId: 'official.admin-assistant', versionRange: '^1.0.0', description: 'Offers eligible group administrative actions.' },
    { pluginId: 'official.event-manager', versionRange: '*', description: 'Offers workflows for editing and cancelling events.' },
    { pluginId: 'official.poll-assistant', versionRange: '*', description: 'Lets members create polls through the assistant.' },
    { pluginId: 'official.weather', versionRange: '*', description: 'Answers questions about current conditions and forecasts.' }
  ],
  commands: [
    '/assistant status',
    '/assistant on',
    '/assistant off',
    '/assistant config',
    '/assistant personality',
    '/assistant quota'
  ],
  help: {
    featureId: 'assistant',
    titleKey: 'official.nl-assistant.help.feature.title',
    summaryKey: 'official.nl-assistant.help.feature.summary',
    order: 10,
    aliases: ['Assistente de linguagem natural', 'Assistente', 'Natural Language Assistant', 'ai', 'chat', 'questions'],
    topics: [
      {
        topicId: 'ask-assistant',
        titleKey: 'official.nl-assistant.help.ask.title',
        summaryKey: 'official.nl-assistant.help.ask.summary',
        order: 10,
        instructionKeys: [
          'official.nl-assistant.help.ask.private',
          'official.nl-assistant.help.ask.privateContinue',
          'official.nl-assistant.help.ask.groupStart',
          'official.nl-assistant.help.ask.groupContinue',
          'official.nl-assistant.help.ask.confirmation',
          'official.nl-assistant.help.ask.cancel',
          'official.nl-assistant.help.ask.help'
        ],
        exampleKeys: [
          'official.nl-assistant.help.ask.example.group',
          'official.nl-assistant.help.ask.example.private'
        ],
        keywords: ['ask', 'mention', 'reply', 'private', 'conversation'],
        availability: {
          invocation: 'either',
          requiredAccessPlane: 'group_member',
          permission: 'assistant.allowed',
          requiresCurrentManagedGroupMembership: true,
          currentManagedGroupMembershipMode: 'effective_scope',
          allowCurrentManagedGroupMemberConfigPath: 'access.allowScopeMemberMentions',
          requiredConfigBooleanPath: 'enabled'
        },
        configBooleanInstructions: [{
          configPath: 'allowCommandExecution',
          trueKey: 'official.nl-assistant.help.ask.executionEnabled',
          falseKey: 'official.nl-assistant.help.ask.executionDisabled'
        }]
      },
      {
        topicId: 'manage-assistant',
        titleKey: 'official.nl-assistant.help.manage.title',
        summaryKey: 'official.nl-assistant.help.manage.summary',
        order: 20,
        commands: [
          '/assistant status',
          '/assistant on',
          '/assistant off',
          '/assistant config',
          '/assistant personality',
          '/assistant quota'
        ],
        instructionKeys: ['official.nl-assistant.help.manage.instruction'],
        exampleKeys: ['official.nl-assistant.help.manage.example'],
        keywords: ['status', 'enable', 'disable', 'configuration', 'quota'],
        availability: {
          invocation: 'group_only',
          permission: 'plugin.configure'
        }
      }
    ]
  },
  memberSubscriptions: [],
  operationCatalogVersion: 1,
  operationPermissions: [{
    id: 'official.nl-assistant.ask', action: 'assistant.allowed',
    title: 'Ask the assistant', description: 'Start and continue a conversation with the assistant.',
    titleKey: 'official.nl-assistant.help.ask.title', descriptionKey: 'official.nl-assistant.help.ask.summary',
    defaultAccess: 'explicit', requiresScopeMembership: true,
    allowScopeMembersConfigPath: 'access.allowScopeMemberMentions'
  }],
  eventSubscriptions: ['message', 'plugin.job'],
  // 12-14: a mention of any crew bot in the group asks the crew's assistant; one crew bot answers.
  crewMentions: true,
  requiredPermissions: ['plugin.configure', 'assistant.allowed'],
  requiredBotCapabilities: [],
  configSchema: assistantConfigSchema,
  dangerousActions: [],
  backgroundJobs: [personalityReflectionJob],
  cancellation: {
    workflows: [
      {
        id: 'assistant-run',
        description: 'In-flight assistant model runs and pending assistant tool approvals.',
        mode: 'core-owned',
        scope: 'actor-chat',
        commands: [],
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
      'Call safe read-only tools and request confirmation for elevated runtime tools.',
      'Look up current public pages and files when web search is enabled for the scope.'
    ],
    prerequisites: [
      'enabled=true in the target scope.',
      'External natural-language behavior uses the ordered assistant account list: API accounts for OpenAI, Anthropic, Google Gemini, OpenRouter, and Ollama, and subscription accounts for OpenAI and Anthropic.',
      'Elevated tool execution still goes through confirmation, permissions, capability checks, and audit.'
    ],
    limitations: [
      'The assistant should only use supplied runtime context and tool results and must not claim changes were applied before tool execution.',
      'Web search is off until the scope enables it and the bot has the chosen service configured. Keyed services need their own key. SearXNG needs its own address. It returns links and snippets and does not download files.',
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
        intent: 'assistant_quota',
        description: 'Inspect or override assistant request quotas for a user.',
        commands: ['/assistant quota']
      }
    ]
  }
};
