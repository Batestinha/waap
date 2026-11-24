import { ASSISTANT_MESSAGE_TEMPLATE_DEFINITION } from '../../../platform/nlAssistant/config';
import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';
import {
  ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES,
  ASSISTANT_MODEL_PROVIDERS,
  ASSISTANT_WEB_SEARCH_API_KEY_SETTING
} from '../../../platform/nlAssistant';

function optionValues(values: readonly string[]) {
  return values.map((value) => ({ value, label: value.replace(/-/g, ' ') }));
}

function control(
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
    section: 'AI Assistant',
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

const assistantMessageTemplateVariables = [
  { token: 'senderDisplayName', label: 'Sender display name', sampleValue: 'Diogo' }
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
  control('enabled', 'Enabled', 'Enable the assistant in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('respondToMentions', 'Group mention replies', 'Respond in group chat when the bot is mentioned. A plain mention starts a new assistant thread; a mention plus a reply to a bot assistant message continues from the quoted point.', 20, { type: 'boolean' }, { widget: 'toggle' }),
  control('requireConfirmation', 'Legacy tool confirmation', 'Compatibility setting for older pending tool requests. New tasks always require the requester to confirm a complete proposal before execution.', 30, { type: 'boolean' }, { widget: 'toggle' }),
  control('maxWorkflowTurns', 'Task turn limit', 'Maximum model turns before an unfinished task is saved and paused.', 115, { type: 'number', unit: 'items', min: 1, max: 128 }, { widget: 'number' }),
  control('allowCommandExecution', 'Allow command tool', 'Allow the assistant to execute known slash commands through the normal parser, guard, access-plane checks, rate limits, response dispatch, and audit path. Unavailable or blocked command families are rejected.', 40, { type: 'boolean' }, { widget: 'toggle' }),
  control('access.allowScopeMemberMentions', 'Assistant access', 'Manage who may invoke the assistant in this scope.', 45, { type: 'boolean' }, {
    widget: 'builder',
    builderId: 'official.nl-assistant.access.v1'
  }),
  control('acknowledgement.enabled', 'Send acknowledgement', 'Send a short quoted message when an assistant request is accepted.', 50, { type: 'boolean' }, { widget: 'toggle' }),
  control('acknowledgement.delaySeconds', 'Acknowledgement delay', 'Seconds to wait before telling the requester the assistant is still thinking.', 55, { type: 'number', min: 0, max: 120 }, { widget: 'number' }),
  control('model.provider', 'Assistant accounts', 'Use the shared assistant accounts in this scope, or stay on local deterministic answers.', 60, { type: 'enum', enum: optionValues(ASSISTANT_MODEL_PROVIDERS) }, {
    widget: 'builder',
    builderId: 'official.nl-assistant.accounts.v1',
  }),
  control('acknowledgement.text', 'First acknowledgement text', 'The first acknowledgement variant. The assistant shuffles this with any additional texts after the delay while a request is still unfinished. Leave all texts blank for the localized default.', 70, { type: 'string', max: 500 }, {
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
  control('acknowledgement.texts', 'Additional acknowledgement texts', 'Add up to 19 more acknowledgement variants. The assistant plays each configured text once in a shuffled cycle before repeating, and avoids repeating the same text at the cycle boundary.', 75, { type: 'array', max: 19, items: { type: 'string', max: 500 } }, {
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
  control('model.reasoningEffort', 'Reasoning effort', 'Used by accounts set to follow this scope. Each account can set its own in Assistant accounts.', 80, { type: 'enum', enum: optionValues(['minimal', 'low', 'medium', 'high']) }, { widget: 'select' }),
  control('model.turnTimeoutSeconds', 'Model turn timeout', 'Maximum seconds for one model turn before the durable worker retries it.', 90, { type: 'number', min: 1, max: 180 }, { widget: 'number' }),
  control('maxQuestionLength', 'Max question length', 'Maximum accepted question length.', 110, { type: 'number', unit: 'items', min: 1, max: 4000 }, { widget: 'number' }),
  control('ambientContext.enabled', 'Ambient context', 'Include the latest group messages as optional candidate context when the assistant is prompted.', 120, { type: 'boolean' }, { widget: 'toggle' }),
  control('ambientContext.maxMessages', 'Ambient messages', 'Maximum group messages supplied as optional assistant context. Messages are selected by count; their age is a relevance signal, not an exclusion rule.', 130, { type: 'number', unit: 'items', min: 0, max: ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES }, { widget: 'number' }),
  control('ambientContext.maxMessageCharacters', 'Ambient message length', 'Maximum characters retained from each ambient group message.', 140, { type: 'number', unit: 'items', min: 1, max: 1000 }, { widget: 'number' }),
  control('web.enabled', 'Web search', 'Let the assistant look up current public pages when the chat does not already contain the answer. Results are titles, links, and snippets. Off by default.', 145, { type: 'boolean' }, { widget: 'toggle' }),
  control('web.maxResults', 'Web search results', 'Maximum public pages returned by one search.', 146, { type: 'number', unit: 'items', min: 1, max: 8 }, { widget: 'number' }),
  control('web.maxSearchesPerRun', 'Web searches per reply', 'Maximum searches the assistant may run while answering one message.', 147, { type: 'number', unit: 'items', min: 1, max: 4 }, { widget: 'number' }),
  defineControl({
    id: 'plugin.official.nl-assistant.web.apiKey',
    label: 'Web search key',
    description: 'Brave Search API token used when a scope allows web search. Stored encrypted for the whole bot, not in the group settings. The field stays blank; enter a new token to replace the stored one.',
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'AI Assistant',
    order: 148,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'bot-setting', key: ASSISTANT_WEB_SEARCH_API_KEY_SETTING },
    schema: { type: 'secret', min: 1 },
    ui: {
      widget: 'secret',
      helpText: 'Brave Search API token. Stored encrypted for the whole bot. Leave the field blank to keep the current token.'
    },
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: { sensitive: true, redact: 'configured-state' },
    auditAction: 'operator_console.bot_setting.update',
    relatedCommandIds: ['/assistant config'],
    relatedActionIds: []
  }),
  control('quota.enabled', 'Quota enabled', 'Enable assistant quota enforcement and usage metering for external model providers.', 160, { type: 'boolean' }, { widget: 'toggle' }),
  control('quota.mode', 'Quota mode', 'Choose whether external-provider quota breaches block requests or only write audit records.', 170, { type: 'enum', enum: optionValues(['enforce', 'audit']) }, { widget: 'segmented' }),
  control('quota.accountDailyLimit', 'Account daily limit', 'Daily external-provider assistant requests per account.', 180, { type: 'number', unit: 'items', min: 0, max: 1000000 }, { widget: 'number' }),
  control('quota.accountMonthlyLimit', 'Account monthly limit', 'Monthly external-provider assistant requests per account.', 190, { type: 'number', unit: 'items', min: 0, max: 10000000 }, { widget: 'number' }),
  control('quota.scopeDailyLimit', 'Scope daily limit', 'Daily external-provider assistant requests per scope. Empty disables the shared scope cap.', 200, { type: 'number', unit: 'items', min: 0, max: 1000000 }, { widget: 'number' }),
  control('audit.storeQuestionText', 'Store question text', 'Store assistant question text for audit. This has privacy impact.', 210, { type: 'boolean' }, { widget: 'toggle' }),
  control('failure.text', 'Failure text', 'Message sent when the assistant provider or runtime call fails. Leave blank for the localized default.', 220, { type: 'string', max: 1000 }, {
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
