import { defineControl } from './define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from './types';
import {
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
} from '../../nlAssistant/config';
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
    plane: 'plugin-profile-config',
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

export const webSearchAccountControls: ControlDescriptor[] = [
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
      helpText: 'Use your search service URL, such as http://searxng:8080. Leave blank to use the installation address.'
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
];
