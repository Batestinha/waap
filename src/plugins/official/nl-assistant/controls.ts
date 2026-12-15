import { assistantReplyStyleFields } from '../../../platform/nlAssistant/replyStyle';
import { ASSISTANT_MESSAGE_TEMPLATE_DEFINITION } from '../../../platform/nlAssistant/config';
import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';
import {
  ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES,
  ASSISTANT_MODEL_PROVIDERS,
  ASSISTANT_SCOPE_REASONING_MODES,
  ASSISTANT_WEB_SEARCH_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_DIFFBOT_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_ENDPOINT_SETTING,
  ASSISTANT_WEB_SEARCH_EXA_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_KEENABLE_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_LINKUP_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_NIMBLE_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_PARALLEL_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_PROVIDER_SETTING,
  ASSISTANT_WEB_SEARCH_PROVIDERS,
  ASSISTANT_WEB_SEARCH_SERPER_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_TAVILY_API_KEY_SETTING,
  type AssistantWebSearchProvider
} from '../../../platform/nlAssistant';

function optionValues(values: readonly string[]) {
  return values.map((value) => ({ value, label: value.replace(/-/g, ' ') }));
}

function control(
  section: string,
  path: string,
  label: string,
  description: string,
  order: number,
  schema: ControlSchemaMetadata,
  ui: ControlUiHint,
  sensitive = false,
  configurable = true
): ControlDescriptor {
  return defineControl({
    id: `plugin.official.nl-assistant.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section,
    order,
    visibility: 'bot_admin',
    configurable,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.nl-assistant', path },
    schema,
    ui: { helpText: description, ...ui },
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: sensitive ? { sensitive: true, redact: 'configured-state' } : { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/assistant config', '/assistant quota'],
    relatedActionIds: []
  });
}

function assistantBotSetting(input: {
  id: string;
  key: string;
  label: string;
  description: string;
  order: number;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  defaultValue?: unknown;
  sensitive?: boolean;
}): ControlDescriptor {
  return defineControl({
    id: input.id,
    label: input.label,
    description: input.description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Web search',
    order: input.order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'bot-setting', key: input.key },
    schema: input.schema,
    ui: input.ui,
    ...(input.defaultValue !== undefined ? { defaultValue: input.defaultValue } : {}),
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: input.sensitive
      ? { sensitive: true, redact: 'configured-state' }
      : { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.bot_setting.update',
    relatedCommandIds: ['/assistant config'],
    relatedActionIds: []
  });
}

const webSearchServiceLabels = {
  brave: 'Brave',
  searxng: 'SearXNG',
  keenable: 'Keenable',
  diffbot: 'Diffbot',
  parallel: 'Parallel',
  nimble: 'Nimble',
  linkup: 'Linkup',
  exa: 'Exa',
  tavily: 'Tavily',
  serper: 'Serper'
} as const satisfies Record<AssistantWebSearchProvider, string>;

const webSearchKeyControls: Array<{ provider: string; label: string; key: string; order: number; service: string }> = [
  { provider: 'keenable', label: 'Keenable search key', key: ASSISTANT_WEB_SEARCH_KEENABLE_API_KEY_SETTING, order: 151, service: 'Keenable' },
  { provider: 'diffbot', label: 'Diffbot search key', key: ASSISTANT_WEB_SEARCH_DIFFBOT_API_KEY_SETTING, order: 152, service: 'Diffbot' },
  { provider: 'parallel', label: 'Parallel search key', key: ASSISTANT_WEB_SEARCH_PARALLEL_API_KEY_SETTING, order: 153, service: 'Parallel' },
  { provider: 'nimble', label: 'Nimble search key', key: ASSISTANT_WEB_SEARCH_NIMBLE_API_KEY_SETTING, order: 154, service: 'Nimble' },
  { provider: 'linkup', label: 'Linkup search key', key: ASSISTANT_WEB_SEARCH_LINKUP_API_KEY_SETTING, order: 155, service: 'Linkup' },
  { provider: 'exa', label: 'Exa search key', key: ASSISTANT_WEB_SEARCH_EXA_API_KEY_SETTING, order: 156, service: 'Exa' },
  { provider: 'tavily', label: 'Tavily search key', key: ASSISTANT_WEB_SEARCH_TAVILY_API_KEY_SETTING, order: 157, service: 'Tavily' },
  { provider: 'serper', label: 'Serper search key', key: ASSISTANT_WEB_SEARCH_SERPER_API_KEY_SETTING, order: 158, service: 'Serper' }
];

const assistantMessageTemplateVariables = [
  { token: 'senderDisplayName', label: 'Sender display name', sampleValue: 'Bruno' }
];

const assistantMessageConditionVariables = [
  ...assistantMessageTemplateVariables,
  { token: 'isGroup', label: 'Group chat', sampleValue: 'true', valueType: 'boolean' as const, conditionSampleValue: true },
  { token: 'isPrivate', label: 'Private chat', sampleValue: 'true', valueType: 'boolean' as const, conditionSampleValue: true },
  { token: 'isMention', label: 'Mention request', sampleValue: 'true', valueType: 'boolean' as const, conditionSampleValue: true },
  { token: 'isDirect', label: 'Direct request', sampleValue: 'true', valueType: 'boolean' as const, conditionSampleValue: true },
  { token: 'isQuote', label: 'Quoted continuation', sampleValue: 'true', valueType: 'boolean' as const, conditionSampleValue: true }
];

export const nlAssistantControls: ControlDescriptor[] = [
  control('General', 'enabled', 'Enabled', 'Enable the assistant in this Bot Profile.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('General', 'personalMessages', 'Personal conversations', 'Answer in self-chat and private-only profiles without group access or administrative tools.', 15, { type: 'boolean' }, { widget: 'toggle' }),
  control('General', 'respondToMentions', 'Group mention replies', 'Respond in group chat when the bot is mentioned. A plain mention starts a new assistant thread; a mention plus a reply to a bot assistant message continues from the quoted point.', 20, { type: 'boolean' }, { widget: 'toggle' }),
  defineControl({
    id: 'plugin.official.nl-assistant.personality',
    label: 'Shared personality',
    description: 'Manage one personality for the groups covered by this Bot Profile and their members’ private chats.',
    plane: 'plugin-scope-config', domain: 'official-plugin-settings', section: 'Personality', order: 46,
    visibility: 'bot_admin', configurable: false,
    storage: { kind: 'domain', entity: 'AssistantScopePersonality' },
    schema: { type: 'enum', enum: [
      { value: 'REVIEW', label: 'Review · collect feedback for inspection' },
      { value: 'ACTIVE', label: 'Active · learn in covered groups and apply habits in groups and members’ private chats' },
      { value: 'PAUSED', label: 'Paused · suspend learning and use while keeping evidence' }
    ] },
    ui: { widget: 'builder', builderId: 'official.nl-assistant.personality.v1',
      builderEndpoints: { state: '/api/v1/plugins/official.nl-assistant/:scopeId/personality' } },
    restartRequirement: 'NO_RESTART', dangerous: false, sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.assistant.personality', relatedCommandIds: ['/assistant personality'], relatedActionIds: []
  }),
  ...Object.entries(assistantReplyStyleFields).map(([field, definition], index) =>
    control('Personality', 'replyStyle.' + field, definition.label, definition.description, 47 + index,
      { type: 'enum', enum: definition.options.map(([value, label]) => ({ value, label })) }, { widget: 'select' })),
  control('Model', 'maxWorkflowTurns', 'Task turn limit', 'Maximum model turns before an unfinished task is saved and paused.', 115, { type: 'number', unit: 'items', min: 1, max: 128 }, { widget: 'number' }),
  control('General', 'allowCommandExecution', 'Allow command tool', 'Allow the assistant to execute known slash commands through the normal parser, guard, access-plane checks, rate limits, response dispatch, and audit path. Unavailable or blocked command families are rejected.', 40, { type: 'boolean' }, { widget: 'toggle' }),
  control('General', 'access.allowScopeMemberMentions', 'Every member may use the assistant', 'Let current members of the groups covered by this Bot Profile use the assistant.', 45, { type: 'boolean' }, { widget: 'toggle' }),
  control('Replies', 'acknowledgement.enabled', 'Send acknowledgement', 'Send a short quoted message when an assistant request is accepted.', 50, { type: 'boolean' }, { widget: 'toggle' }),
  control('Replies', 'acknowledgement.delaySeconds', 'Acknowledgement delay', 'Seconds to wait before telling the requester the assistant is still thinking.', 55, { type: 'number', min: 0, max: 120 }, { widget: 'number' }),
  control('Model', 'model.provider', 'Reply mode', 'Choose how the assistant answers in this Bot Profile.', 60, { type: 'enum', enum: optionValues(ASSISTANT_MODEL_PROVIDERS) }, {
    widget: 'builder',
    builderId: 'official.nl-assistant.reply-mode.v1',
  }),
  control('Replies', 'acknowledgement.text', 'First acknowledgement text', 'The first acknowledgement variant. The assistant shuffles this with any additional texts after the delay while a request is still unfinished. Leave all texts blank for the localized default.', 70, { type: 'string', max: 500 }, {
    widget: 'text',
    placeholder: 'I received your request and started thinking.',
    multiline: true,
    templateDialect: 'conditional-values-v2',
    templateMentions: ASSISTANT_MESSAGE_TEMPLATE_DEFINITION.mentions,
    templateActivation: 'when-used',
    templateVariables: assistantMessageTemplateVariables,
    templateConditionVariables: assistantMessageConditionVariables,
    templateEmptyResult: 'suppress'
  }),
  control('Replies', 'acknowledgement.texts', 'Additional acknowledgement texts', 'Add up to 19 more acknowledgement variants. The assistant plays each configured text once in a shuffled cycle before repeating, and avoids repeating the same text at the cycle boundary.', 75, { type: 'array', max: 19, items: { type: 'string', max: 500 } }, {
    widget: 'text',
    placeholder: 'Another short acknowledgement',
    multiline: true,
    templateDialect: 'conditional-values-v2',
    templateMentions: ASSISTANT_MESSAGE_TEMPLATE_DEFINITION.mentions,
    templateActivation: 'when-used',
    templateVariables: assistantMessageTemplateVariables,
    templateConditionVariables: assistantMessageConditionVariables,
    templateEmptyResult: 'suppress'
  }),
  control('Model', 'model.reasoningEffort', 'Reasoning effort', 'Auto chooses low effort for quick replies, medium for everyday questions and high for analysis or multi-step work. Account overrides take precedence.', 80, { type: 'enum', enum: ASSISTANT_SCOPE_REASONING_MODES.map(value => ({ value, label: value === 'auto' ? 'Auto (by prompt)' : value })) }, { widget: 'select' }),
  control('Model', 'model.turnTimeoutSeconds', 'Model turn timeout', 'Maximum seconds for one model turn before the durable worker retries it.', 90, { type: 'number', min: 1, max: 180 }, { widget: 'number' }),
  control('Model', 'maxQuestionLength', 'Max question length', 'Maximum accepted question length.', 110, { type: 'number', unit: 'items', min: 1, max: 4000 }, { widget: 'number' }),
  control('Context', 'ambientContext.enabled', 'Ambient context', 'Include the latest group messages as optional candidate context when the assistant is prompted in the group. In a private chat the assistant always sees that chat\'s latest messages, photos included.', 120, { type: 'boolean' }, { widget: 'toggle' }),
  control('Context', 'ambientContext.maxMessages', 'Ambient messages', 'Maximum messages of the group, or of a private chat, supplied as optional assistant context. Messages are selected by count; their age is a relevance signal, not an exclusion rule.', 130, { type: 'number', unit: 'items', min: 0, max: ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES }, { widget: 'number' }),
  control('Context', 'ambientContext.maxMessageCharacters', 'Ambient message length', 'Maximum characters retained from each ambient message.', 140, { type: 'number', unit: 'items', min: 1, max: 1000 }, { widget: 'number' }),
  control('Web search', 'web.enabled', 'Web search', 'Let the assistant look up current public pages when the chat does not already contain the answer. Results are titles, links, and snippets. Off by default.', 145, { type: 'boolean' }, { widget: 'toggle' }),
  control('Web search', 'web.maxResults', 'Web search results', 'Maximum public pages returned by one search.', 146, { type: 'number', unit: 'items', min: 1, max: 8 }, { widget: 'number' }),
  control('Web search', 'web.maxSearchesPerRun', 'Web searches per reply', 'Maximum searches the assistant may run while answering one message.', 147, { type: 'number', unit: 'items', min: 1, max: 4 }, { widget: 'number' }),
  assistantBotSetting({
    id: 'plugin.official.nl-assistant.web.provider',
    key: ASSISTANT_WEB_SEARCH_PROVIDER_SETTING,
    label: 'Web search service',
    description: 'Which search service the bot uses wherever a Bot Profile allows web search. Each keyed service uses its own key. SearXNG uses the search address and no key.',
    order: 148,
    schema: { type: 'enum', enum: ASSISTANT_WEB_SEARCH_PROVIDERS.map((value) => ({ value, label: webSearchServiceLabels[value] })) },
    ui: { widget: 'select', helpText: 'Applies to the whole bot. Leave blank to use the installation default.' }
  }),
  assistantBotSetting({
    id: 'plugin.official.nl-assistant.web.endpoint',
    key: ASSISTANT_WEB_SEARCH_ENDPOINT_SETTING,
    label: 'SearXNG address',
    description: 'Origin of a SearXNG instance, used only when the search service is SearXNG. The bot requests /search on that origin. A public address must be HTTPS. HTTP is accepted only for a loopback, private, or single-name host.',
    order: 149,
    schema: { type: 'string', min: 1, max: 200 },
    ui: {
      widget: 'text',
      placeholder: 'http://searxng:8080',
      helpText: 'Example: https://search.example.com or http://searxng:8080. Leave blank to use the installation address.'
    }
  }),
  assistantBotSetting({
    id: 'plugin.official.nl-assistant.web.apiKey',
    key: ASSISTANT_WEB_SEARCH_API_KEY_SETTING,
    label: 'Web search key',
    description: 'Token for a search service that requires one. Brave uses it. SearXNG does not. Stored encrypted for the whole bot, not in the group settings. The field stays blank; enter a new token to replace the stored one.',
    order: 150,
    schema: { type: 'secret', min: 1 },
    ui: {
      widget: 'secret',
      helpText: 'Required for Brave. Leave the field blank to keep the current token.'
    },
    sensitive: true
  }),
  ...webSearchKeyControls.map((item) => assistantBotSetting({
    id: `plugin.official.nl-assistant.web.apiKey.${item.provider}`,
    key: item.key,
    label: item.label,
    description: `${item.service} API token. Stored encrypted for the whole bot, not in the group settings. The field stays blank; enter a new token to replace the stored one. The token is sent only to ${item.service}.`,
    order: item.order,
    schema: { type: 'secret', min: 1 },
    ui: {
      widget: 'secret',
      helpText: `The field stays blank. A new token replaces the stored one. The token is sent only to ${item.service}.`
    },
    sensitive: true
  })),
  control('Quota', 'quota.enabled', 'Quota enabled', 'Enable assistant quota enforcement and usage metering for external model providers.', 160, { type: 'boolean' }, { widget: 'toggle' }),
  control('Quota', 'quota.mode', 'Quota mode', 'Choose whether external-provider quota breaches block requests or only write audit records.', 170, { type: 'enum', enum: optionValues(['enforce', 'audit']) }, { widget: 'segmented' }),
  control('Quota', 'quota.accountDailyLimit', 'Account daily limit', 'Daily external-provider assistant requests per account.', 180, { type: 'number', unit: 'items', min: 0, max: 1000000 }, { widget: 'number' }),
  control('Quota', 'quota.accountMonthlyLimit', 'Account monthly limit', 'Monthly external-provider assistant requests per account.', 190, { type: 'number', unit: 'items', min: 0, max: 10000000 }, { widget: 'number' }),
  control('Quota', 'quota.scopeDailyLimit', 'Bot Profile daily limit', 'Limit daily assistant requests sent to an external provider in this Bot Profile. Leave blank for no limit at this level.', 200, { type: 'number', unit: 'items', min: 0, max: 1000000 }, { widget: 'number' }),
  control('General', 'audit.storeQuestionText', 'Store question text', 'Store assistant question text for audit. This has privacy impact.', 210, { type: 'boolean' }, { widget: 'toggle' }),
  control('Replies', 'failure.text', 'Failure text', 'Message sent when the assistant provider or runtime call fails. Leave blank for the localized default.', 220, { type: 'string', max: 1000 }, {
    widget: 'text',
    placeholder: 'I could not complete that assistant request. Please try again later.',
    multiline: true,
    templateDialect: 'conditional-values-v2',
    templateMentions: ASSISTANT_MESSAGE_TEMPLATE_DEFINITION.mentions,
    templateActivation: 'when-used',
    templateVariables: assistantMessageTemplateVariables,
    templateConditionVariables: assistantMessageConditionVariables,
    templateEmptyResult: 'reject'
  })
];
