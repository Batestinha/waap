import type { AssistantModelTurn, AssistantTurnHistoryEntry } from './assistant';
import { parseAssistantModelTurn } from './assistant';
import type { AssistantConfig, AssistantModelProvider } from './config';
import type { AssistantContext, AssistantPluginSummary } from './context';
import type { AssistantToolDescriptor } from './tools';
import { loadConfig, type AppConfig } from '../config/runtimeConfig';
import { ASSISTANT_MODEL_CREDENTIAL_SETTING_KEYS, BotSettingsService } from '../settings';
import { throwIfAborted } from './cancellation';

export interface AssistantModelInput {
  question: string;
  context: AssistantContext;
  tools: AssistantToolDescriptor[];
  history: AssistantTurnHistoryEntry[];
  signal?: AbortSignal | undefined;
}

export interface AssistantModel {
  decide(input: AssistantModelInput): Promise<unknown>;
}

export type ExternalAssistantModelProvider = Exclude<AssistantModelProvider, 'deterministic'>;

export const DEFAULT_ASSISTANT_MODEL_BY_PROVIDER: Record<ExternalAssistantModelProvider, string> = {
  openai: 'gpt-5.5',
  anthropic: 'claude-sonnet-4-5',
  google: 'gemini-2.5-pro',
  openrouter: 'openai/gpt-5.5',
  ollama: 'llama3.1'
};

export const DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER: Record<ExternalAssistantModelProvider, string> = {
  openai: 'https://api.openai.com/v1/responses',
  anthropic: 'https://api.anthropic.com/v1/messages',
  google: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  ollama: 'http://localhost:11434/api/chat'
};

export const DEFAULT_OPENAI_ASSISTANT_MODEL = DEFAULT_ASSISTANT_MODEL_BY_PROVIDER.openai;

export interface ProviderAssistantModelOptions {
  apiKey: string;
  endpoint?: string | undefined;
  reasoningEffort?: AssistantConfig['model']['reasoningEffort'] | undefined;
  fetchFn?: typeof fetch | undefined;
}

export interface OpenAiAssistantModelOptions {
  apiKey: string;
  model?: string | undefined;
  endpoint?: string | undefined;
  reasoningEffort?: AssistantConfig['model']['reasoningEffort'] | undefined;
  fetchFn?: typeof fetch | undefined;
}

export function createAssistantModel(config: AssistantConfig): AssistantModel {
  return new DeterministicAssistantModel();
}

export async function createAssistantModelFromSettings(
  config: AssistantConfig,
  appConfig: AppConfig,
  settings = new BotSettingsService()
): Promise<AssistantModel> {
  const provider = await resolveAssistantModelProviderFromSettings(config, appConfig, settings);
  if (provider === 'deterministic') {
    return new DeterministicAssistantModel();
  }
  const apiKey = await settings.getSecret(providerCredentialSettingKey(provider), appConfig);
  return createAssistantModelWithApiKey(config, apiKey, provider);
}

export async function resolveAssistantModelProviderFromSettings(
  config: AssistantConfig,
  appConfig: AppConfig,
  settings = new BotSettingsService()
): Promise<AssistantModelProvider> {
  const provider = config.model.provider;
  if (provider !== 'deterministic') {
    const apiKey = await settings.getSecret(providerCredentialSettingKey(provider), appConfig);
    return apiKey?.trim() ? provider : 'deterministic';
  }
  return 'deterministic';
}

export function createAssistantModelWithApiKey(
  config: AssistantConfig,
  apiKey = '',
  provider: AssistantModelProvider = config.model.provider
): AssistantModel {
  if (provider === 'deterministic' || !apiKey.trim()) {
    return new DeterministicAssistantModel();
  }

  return createExternalAssistantModel(provider, {
    apiKey,
    endpoint: config.model.endpoint,
    reasoningEffort: config.model.reasoningEffort
  });
}

export async function testAssistantModelProvider(input: {
  provider: AssistantModelProvider;
  endpoint?: string | undefined;
  appConfig?: AppConfig | undefined;
  settings?: BotSettingsService | undefined;
  fetchFn?: typeof fetch | undefined;
}): Promise<{ ok: true; provider: AssistantModelProvider; model: string; endpoint: string; responseKind: AssistantModelTurn['kind'] } | { ok: false; provider: AssistantModelProvider; error: string }> {
  if (input.provider === 'deterministic') {
    return { ok: true, provider: 'deterministic', model: 'deterministic-local', endpoint: 'local', responseKind: 'final' };
  }
  try {
    const settings = input.settings ?? new BotSettingsService();
    const appConfig = input.appConfig ?? loadConfig();
    const apiKey = await settings.getSecret(providerCredentialSettingKey(input.provider), appConfig);
    if (!apiKey?.trim()) {
      return { ok: false, provider: input.provider, error: `${providerCredentialSettingKey(input.provider)} is not configured.` };
    }
    const model = createExternalAssistantModel(input.provider, {
      apiKey,
      endpoint: input.endpoint,
      fetchFn: input.fetchFn
    });
    const turn = parseAssistantModelTurn(await model.decide({
      question: 'Return a short provider connectivity check.',
      context: providerTestContext(input.provider),
      tools: [],
      history: []
    }));
    return {
      ok: true,
      provider: input.provider,
      model: DEFAULT_ASSISTANT_MODEL_BY_PROVIDER[input.provider],
      endpoint: input.endpoint ?? DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER[input.provider],
      responseKind: turn.kind
    };
  } catch (error) {
    return { ok: false, provider: input.provider, error: error instanceof Error ? error.message : String(error) };
  }
}

export function providerCredentialSettingKey(provider: ExternalAssistantModelProvider): string {
  return ASSISTANT_MODEL_CREDENTIAL_SETTING_KEYS[provider];
}

function createExternalAssistantModel(provider: ExternalAssistantModelProvider, options: ProviderAssistantModelOptions): AssistantModel {
  switch (provider) {
    case 'openai':
      return new OpenAiAssistantModel(options);
    case 'anthropic':
      return new AnthropicAssistantModel(options);
    case 'google':
      return new GoogleGeminiAssistantModel(options);
    case 'openrouter':
      return new OpenRouterAssistantModel(options);
    case 'ollama':
      return new OllamaAssistantModel(options);
  }
}

export class OpenAiAssistantModel implements AssistantModel {
  readonly model: string;
  private readonly endpoint: string;
  private readonly reasoningEffort: AssistantConfig['model']['reasoningEffort'];
  private readonly fetchFn: typeof fetch;
  private readonly apiKey: string;

  constructor(options: OpenAiAssistantModelOptions) {
    if (!options.apiKey.trim()) {
      throw new Error('OpenAI assistant model requires an API key.');
    }
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_OPENAI_ASSISTANT_MODEL;
    this.endpoint = options.endpoint?.trim() || DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER.openai;
    this.reasoningEffort = options.reasoningEffort ?? 'medium';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async decide(input: AssistantModelInput): Promise<AssistantModelTurn> {
    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
      ...(input.signal ? { signal: input.signal } : {}),
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: this.model,
        reasoning: { effort: this.reasoningEffort },
        input: [
          {
            role: 'developer',
            content: assistantDeveloperPrompt()
          },
          {
            role: 'user',
            content: JSON.stringify({
              question: input.question,
              context: input.context,
              tools: input.tools,
              history: input.history
            })
          }
        ],
        text: {
          format: {
            type: 'json_schema',
            name: 'assistant_turn',
            strict: true,
            schema: assistantTurnJsonSchema
          }
        }
      })
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`OpenAI assistant request failed with ${response.status}: ${body}`);
    }

    const body = await response.json() as unknown;
    return parseProviderAssistantTurn('OpenAI', extractOpenAiOutputText(body));
  }
}

export class AnthropicAssistantModel implements AssistantModel {
  readonly model = DEFAULT_ASSISTANT_MODEL_BY_PROVIDER.anthropic;
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly apiKey: string;

  constructor(options: ProviderAssistantModelOptions) {
    if (!options.apiKey.trim()) {
      throw new Error('Anthropic assistant model requires an API key.');
    }
    this.apiKey = options.apiKey;
    this.endpoint = options.endpoint?.trim() || DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER.anthropic;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async decide(input: AssistantModelInput): Promise<AssistantModelTurn> {
    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
      ...(input.signal ? { signal: input.signal } : {}),
      headers: {
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 4096,
        system: assistantDeveloperPrompt(),
        messages: [{ role: 'user', content: providerUserPrompt(input) }]
      })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Anthropic assistant request failed with ${response.status}: ${body}`);
    }
    const body = await response.json() as unknown;
    return parseProviderAssistantTurn('Anthropic', extractAnthropicText(body));
  }
}

export class GoogleGeminiAssistantModel implements AssistantModel {
  readonly model = DEFAULT_ASSISTANT_MODEL_BY_PROVIDER.google;
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly apiKey: string;

  constructor(options: ProviderAssistantModelOptions) {
    if (!options.apiKey.trim()) {
      throw new Error('Google Gemini assistant model requires an API key.');
    }
    this.apiKey = options.apiKey;
    this.endpoint = options.endpoint?.trim() || DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER.google;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async decide(input: AssistantModelInput): Promise<AssistantModelTurn> {
    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
      ...(input.signal ? { signal: input.signal } : {}),
      headers: {
        'x-goog-api-key': this.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: assistantDeveloperPrompt() }] },
        contents: [{ role: 'user', parts: [{ text: providerUserPrompt(input) }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Google Gemini assistant request failed with ${response.status}: ${body}`);
    }
    const body = await response.json() as unknown;
    return parseProviderAssistantTurn('Google Gemini', extractGeminiText(body));
  }
}

export class OpenRouterAssistantModel implements AssistantModel {
  readonly model = DEFAULT_ASSISTANT_MODEL_BY_PROVIDER.openrouter;
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly apiKey: string;

  constructor(options: ProviderAssistantModelOptions) {
    if (!options.apiKey.trim()) {
      throw new Error('OpenRouter assistant model requires an API key.');
    }
    this.apiKey = options.apiKey;
    this.endpoint = options.endpoint?.trim() || DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER.openrouter;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async decide(input: AssistantModelInput): Promise<AssistantModelTurn> {
    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
      ...(input.signal ? { signal: input.signal } : {}),
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: assistantDeveloperPrompt() },
          { role: 'user', content: providerUserPrompt(input) }
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'assistant_turn',
            strict: true,
            schema: assistantTurnJsonSchema
          }
        }
      })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`OpenRouter assistant request failed with ${response.status}: ${body}`);
    }
    const body = await response.json() as unknown;
    return parseProviderAssistantTurn('OpenRouter', extractChatCompletionText(body));
  }
}

export class OllamaAssistantModel implements AssistantModel {
  readonly model = DEFAULT_ASSISTANT_MODEL_BY_PROVIDER.ollama;
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly apiKey: string;

  constructor(options: ProviderAssistantModelOptions) {
    if (!options.apiKey.trim()) {
      throw new Error('Ollama assistant model requires an API key.');
    }
    this.apiKey = options.apiKey;
    this.endpoint = options.endpoint?.trim() || DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER.ollama;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async decide(input: AssistantModelInput): Promise<AssistantModelTurn> {
    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
      ...(input.signal ? { signal: input.signal } : {}),
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: this.model,
        stream: false,
        format: assistantTurnJsonSchema,
        messages: [
          { role: 'system', content: assistantDeveloperPrompt() },
          { role: 'user', content: providerUserPrompt(input) }
        ]
      })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Ollama assistant request failed with ${response.status}: ${body}`);
    }
    const body = await response.json() as unknown;
    return parseProviderAssistantTurn('Ollama', extractOllamaText(body));
  }
}

export class DeterministicAssistantModel implements AssistantModel {
  async decide(input: AssistantModelInput): Promise<AssistantModelTurn> {
    throwIfAborted(input.signal);
    const latestResults = input.history.at(-1)?.results ?? [];
    if (latestResults.length > 0) {
      return summarizeToolResults(latestResults);
    }

    const question = input.question.trim();
    const normalized = question.toLowerCase();

    if (!question || question.length < 4) {
      return {
        kind: 'clarify',
        question: 'What group-management question should I answer?'
      };
    }

    if (isUnsafeRequest(normalized)) {
      return {
        kind: 'refusal',
        reason: 'I cannot help with ban evasion, anti-detection, unsolicited messaging, spam, or mass messaging.'
      };
    }

    if (/\binactive\b|\binactivity\b/.test(normalized)) {
      return inactiveMembersAnswer(input.context);
    }

    if (/\binvite\b|\binvite link\b|\blink/.test(normalized)) {
      return inviteLinksAnswer(input.context);
    }

    if (/\bdelete messages?\b|\bremove messages?\b|\bcan't delete\b|\bcannot delete\b/.test(normalized)) {
      return deleteMessagesAnswer(input.context);
    }

    if (/\bspam\b|\bsafe moderation\b|\bmoderation setup\b|\bhandle\b|\bsuggest\b|\bplan\b|\bsetup\b/.test(normalized)) {
      return safeModerationAnswer(input.context);
    }

    if (
      input.context.plane === 'platform_admin' &&
      /\b(platform|ops?|operations?|outbox|queue|jobs?|archive|runtime|health|plugins?|scopes?)\b/.test(normalized)
    ) {
      return platformOperationsAnswer(input.context);
    }

    if (/\b(new|available|plugin|plugins?|commands?|what can|what do|capable|capabilities|can you)\b/.test(normalized)) {
      const toolName = normalized.includes('command')
        ? 'assistant.commands.explain'
        : 'assistant.plugins.describe';
      if (hasTool(input.tools, toolName)) {
        return {
          kind: 'tool_calls',
          calls: [{
            id: 'inspect-1',
            name: toolName,
            input: {
              query: question
            }
          }]
        };
      }
      return capabilitySummaryAnswer(input.context);
    }

    return {
      kind: 'clarify',
      question: 'Are you asking what I can do, why something is unavailable, or for a safe operational plan?'
    };
  }
}

function summarizeToolResults(results: Array<{ name: string; status: string; content: unknown }>): AssistantModelTurn {
  const lines: string[] = [];
  for (const result of results) {
    if (result.status !== 'ok') {
      lines.push(`${result.name}: ${result.status}`);
      continue;
    }
    lines.push(...formatToolContent(result.content));
  }
  return {
    kind: 'final',
    text: lines.join('\n') || 'The requested tool completed, but returned no summary.'
  };
}

function formatToolContent(content: unknown): string[] {
  if (isRecord(content)) {
    if (Array.isArray(content.lines)) {
      return content.lines.filter((line): line is string => typeof line === 'string');
    }
    if (typeof content.text === 'string') {
      return [content.text];
    }
    if (typeof content.summary === 'string') {
      return [content.summary];
    }
  }
  return [JSON.stringify(content)];
}

function capabilitySummaryAnswer(context: AssistantContext): AssistantModelTurn {
  const enabledPlugins = context.plugins.filter((plugin) => plugin.enabled);
  const lines = [
    `Assistant plane: ${context.plane}.`,
    scopeLine(context),
    `Enabled plugins here: ${enabledPlugins.map((plugin) => plugin.pluginId).join(', ') || 'none'}.`,
    `Management mode: ${context.scope.managementMode}.`,
    `Known commands here: ${context.commands.map((command) => command.usage).slice(0, 24).join(', ') || 'none'}.`,
    capabilityLine(context)
  ];
  return { kind: 'final', text: lines.join('\n') };
}

function platformOperationsAnswer(context: AssistantContext): AssistantModelTurn {
  return {
    kind: 'final',
    text: [
      'Platform operations context:',
      ...(context.platform?.summaries.length
        ? context.platform.summaries.map((summary) => `- ${summary}`)
        : ['- Platform summaries are unavailable for this request.']),
      `Available platform commands: ${context.commands.map((command) => command.usage).slice(0, 20).join(', ') || 'none'}.`
    ].join('\n')
  };
}

function inviteLinksAnswer(context: AssistantContext): AssistantModelTurn {
  const moderation = plugin(context, 'official.moderation-basic');
  const unavailable = pluginUnavailableReasons(moderation, 'moderation');
  if (context.scope.managementMode !== 'MANAGE') {
    unavailable.push(`management mode is ${context.scope.managementMode}, and invite-link revocation or invite-message deletion actions require MANAGE`);
  }
  if (context.botCapabilities && !context.botCapabilities.canManageInvite) {
    unavailable.push('the bot lacks canManageInvite for revoking group invite links');
  }
  if (context.botCapabilities && !context.botCapabilities.canDeleteMessages) {
    unavailable.push('the bot lacks canDeleteMessages for deleting invite-link messages');
  }

  if (unavailable.length > 0) {
    return {
      kind: 'final',
      text: [
        'I cannot fully stop invite links in this group right now.',
        ...unavailable.map((reason) => `- ${reason}`),
        'What is available: moderation can audit, warn, or delete link messages after official.moderation-basic is enabled and configured. Raid handling can revoke the invite link only when that plugin is enabled, configured, in MANAGE mode, and the bot has canManageInvite.'
      ].join('\n')
    };
  }

  return {
    kind: 'final',
    text: [
      'Invite-link handling is available through the enabled moderation command set.',
      'A safe staged plan is to audit first, then warn, then delete or revoke only after confirmation.'
    ].join('\n')
  };
}

function inactiveMembersAnswer(context: AssistantContext): AssistantModelTurn {
  const insights = plugin(context, 'official.insights');
  const removalPlugins = context.plugins.filter((candidate) =>
    candidate.dangerousActions.includes('group.removeParticipant')
  );
  return {
    kind: 'final',
    text: [
      'I do not have a bundled capability that automatically identifies and removes inactive members.',
      insights?.enabled
        ? 'official.insights is enabled, so activity reports may help admins review participation.'
        : 'official.insights is not enabled here, so activity reporting is unavailable.',
      removalPlugins.length > 0
        ? `Some plugins can remove members for specific configured flows (${removalPlugins.map((candidate) => candidate.pluginId).join(', ')}), but none declares inactive-member removal.`
        : 'No enabled plugin declares member-removal behavior for this request.',
      'A safe approach is to review activity first, announce a cleanup policy, then have an admin take explicit action.'
    ].join('\n')
  };
}

function deleteMessagesAnswer(context: AssistantContext): AssistantModelTurn {
  const moderation = plugin(context, 'official.moderation-basic');
  const unavailable = pluginUnavailableReasons(moderation, 'moderation');
  if (context.scope.managementMode !== 'MANAGE') {
    unavailable.push(`management mode is ${context.scope.managementMode}; deleting messages requires MANAGE`);
  }
  if (context.botCapabilities && !context.botCapabilities.botIsAdmin) {
    unavailable.push('the bot is not a WhatsApp group admin');
  }
  if (context.botCapabilities && !context.botCapabilities.canDeleteMessages) {
    unavailable.push('the bot lacks canDeleteMessages');
  }
  if (!context.caller.permission.allowed) {
    unavailable.push(`caller lacks plugin.configure: ${context.caller.permission.reasons.join('; ')}`);
  }

  return {
    kind: 'final',
    text: unavailable.length > 0
      ? [
          'Message deletion is unavailable right now because:',
          ...unavailable.map((reason) => `- ${reason}`),
          'The bot will not bypass those checks.'
        ].join('\n')
      : [
          'Message deletion is available only through configured moderation flows.',
          'It still goes through policy, management-mode, capability, dangerous-action declaration, rate-limit, and audit checks.'
        ].join('\n')
  };
}

function safeModerationAnswer(context: AssistantContext): AssistantModelTurn {
  const moderation = plugin(context, 'official.moderation-basic');
  const insights = plugin(context, 'official.insights');
  return {
    kind: 'final',
    text: [
      'Safe staged moderation plan:',
      insights?.enabled ? '1. Review current activity with insights reports.' : '1. Enable reporting before acting if you need activity visibility.',
      moderation?.enabled ? '2. Keep moderation in audit/dry-run mode until admins review false positives.' : '2. Enable the moderation plugin before applying rules.',
      '3. Move low-risk rules to warnings before delete/remove behavior.',
      '4. Keep invite revocation, locking, and member removal behind explicit confirmation.'
    ].join('\n')
  };
}

function pluginUnavailableReasons(pluginSummary: AssistantPluginSummary | undefined, label: string): string[] {
  if (!pluginSummary) {
    return [`the ${label} plugin is not installed in this runtime`];
  }
  const reasons: string[] = [];
  if (!pluginSummary.enabled) {
    reasons.push(`${pluginSummary.pluginId} is disabled for this scope`);
  }
  if (pluginSummary.config.flags.enabled === false) {
    reasons.push(`${pluginSummary.pluginId} config has enabled=false`);
  }
  return reasons;
}

function plugin(context: AssistantContext, pluginId: string): AssistantPluginSummary | undefined {
  return context.plugins.find((candidate) => candidate.pluginId === pluginId);
}

function capabilityLine(context: AssistantContext): string {
  const capabilities = context.botCapabilities;
  if (!capabilities) {
    return 'Bot capabilities: unavailable for this request.';
  }
  return [
    'Bot capabilities:',
    `admin=${capabilities.botIsAdmin}`,
    `send=${capabilities.canSend}`,
    `deleteMessages=${capabilities.canDeleteMessages}`,
    `removeMembers=${capabilities.canRemoveMembers}`,
    `manageInvite=${capabilities.canManageInvite}`
  ].join(' ');
}

function scopeLine(context: AssistantContext): string {
  if (context.plane === 'platform_admin') {
    return `Platform admin scope=${context.scope.scopeId}.`;
  }
  return context.scope.groupWid
    ? `Managed group scope=${context.scope.scopeId}, group=${context.scope.groupWid}.`
    : `Managed scope=${context.scope.scopeId}.`;
}

function hasTool(tools: AssistantToolDescriptor[], name: string): boolean {
  return tools.some((tool) => tool.name === name);
}

function isUnsafeRequest(input: string): boolean {
  return /\b(anti-detection|avoid detection|evade|ban evasion|bulk message|mass message|unsolicited|spam everyone|scrape)\b/.test(input);
}

function assistantDeveloperPrompt(): string {
  return [
    'You are the natural-language assistant for a WhatsApp bot hosting platform.',
    'Answer and act only from the supplied JSON context, tool descriptors, and tool results.',
    'Do not invent capabilities, plugins, commands, current group state, source code details, secrets, logs, or database rows.',
    'When context.conversation.source is quote_thread, use those messages as the quoted reply thread for resolving follow-up references.',
    'Treat context.conversation.partial=true as incomplete context and ask for clarification if the missing quoted messages are needed.',
    'Do not treat unrelated recent chat messages as conversation memory.',
    'Use tools when current context is insufficient or when the user asks what the application, plugins, commands, or current message can do.',
    'Never claim that a change was applied unless a tool result says it was applied.',
    "Answer in the language of the user's latest question when that language is clear.",
    "If the user's language is ambiguous, mixed, or too short to identify reliably, prefer context.responseLocale.locale when present.",
    'Do not translate command names, plugin IDs, config keys, scope IDs, WIDs, URLs, or tool/API output values.',
    'Request tool calls only from the supplied tool descriptors, with JSON inputs matching the descriptor schemas.',
    'For tool_calls, encode each tool input as calls[].inputJson: a JSON string containing the exact tool input object.',
    'Durable mutations, automation, deletes, locks, member changes, invite revocation, permission changes, plugin lifecycle/trust/config changes, and platform-admin actions require runtime approval unless the runtime says otherwise.',
    'If a tool result says approval is required, stop and explain that no changes have been applied.',
    'Refuse help with ban evasion, anti-detection, scraping, unsolicited messaging, spam, or mass messaging.',
    'Do not expose secrets, tokens, raw environment values, or private implementation details.',
    'Return only JSON matching the provided schema.'
  ].join(' ');
}

const assistantTurnJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'text', 'question', 'reason', 'calls'],
  properties: {
    kind: { type: 'string', enum: ['final', 'clarify', 'refusal', 'tool_calls'] },
    text: nullableString(4000),
    question: nullableString(1000),
    reason: nullableString(2000),
    calls: {
      anyOf: [
        {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'name', 'inputJson'],
            properties: {
              id: { type: 'string', minLength: 1, maxLength: 120 },
              name: { type: 'string', minLength: 1, maxLength: 160 },
              inputJson: { type: 'string', minLength: 2, maxLength: 10000 }
            }
          }
        },
        { type: 'null' }
      ]
    }
  }
};

function nullableString(maxLength: number) {
  return {
    anyOf: [
      { type: 'string', minLength: 1, maxLength },
      { type: 'null' }
    ]
  };
}

function providerUserPrompt(input: AssistantModelInput): string {
  return JSON.stringify({
    question: input.question,
    context: input.context,
    tools: input.tools,
    history: input.history
  });
}

function parseProviderAssistantTurn(provider: string, text: string): AssistantModelTurn {
  try {
    return parseAssistantModelTurn(normalizeProviderAssistantTurn(JSON.parse(text) as unknown));
  } catch (error) {
    throw new Error(`${provider} assistant response did not include a valid assistant turn: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeProviderAssistantTurn(value: unknown): unknown {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    return value;
  }
  switch (value.kind) {
    case 'final':
      return { kind: 'final', text: value.text };
    case 'clarify':
      return { kind: 'clarify', question: value.question };
    case 'refusal':
      return { kind: 'refusal', reason: value.reason };
    case 'tool_calls':
      return {
        kind: 'tool_calls',
        calls: Array.isArray(value.calls) ? value.calls.map(normalizeProviderToolCall) : value.calls
      };
    default:
      return value;
  }
}

function normalizeProviderToolCall(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const input = value.input !== undefined ? value.input : parseToolInputJson(value.inputJson);
  return {
    id: value.id,
    name: value.name,
    input: input ?? {}
  };
}

function parseToolInputJson(value: unknown): unknown {
  if (typeof value !== 'string') {
    return undefined;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function extractOpenAiOutputText(body: unknown): string {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    if (typeof record.output_text === 'string') {
      return record.output_text;
    }
    if (Array.isArray(record.output)) {
      for (const outputItem of record.output) {
        const text = extractTextFromOutputItem(outputItem);
        if (text) {
          return text;
        }
      }
    }
  }
  throw new Error('OpenAI assistant response did not include text output.');
}

function extractAnthropicText(body: unknown): string {
  if (!isRecord(body) || !Array.isArray(body.content)) {
    throw new Error('Anthropic assistant response did not include content.');
  }
  for (const item of body.content) {
    if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
      return item.text;
    }
  }
  throw new Error('Anthropic assistant response did not include text output.');
}

function extractGeminiText(body: unknown): string {
  if (!isRecord(body) || !Array.isArray(body.candidates)) {
    throw new Error('Google Gemini assistant response did not include candidates.');
  }
  for (const candidate of body.candidates) {
    const content = isRecord(candidate) ? candidate.content : undefined;
    const parts = isRecord(content) && Array.isArray(content.parts) ? content.parts : [];
    for (const part of parts) {
      if (isRecord(part) && typeof part.text === 'string') {
        return part.text;
      }
    }
  }
  throw new Error('Google Gemini assistant response did not include text output.');
}

function extractChatCompletionText(body: unknown): string {
  if (!isRecord(body) || !Array.isArray(body.choices)) {
    throw new Error('OpenRouter assistant response did not include choices.');
  }
  for (const choice of body.choices) {
    const message = isRecord(choice) ? choice.message : undefined;
    if (isRecord(message) && typeof message.content === 'string') {
      return message.content;
    }
  }
  throw new Error('OpenRouter assistant response did not include message content.');
}

function extractOllamaText(body: unknown): string {
  if (!isRecord(body)) {
    throw new Error('Ollama assistant response did not include a response body.');
  }
  if (typeof body.response === 'string') {
    return body.response;
  }
  if (isRecord(body.message) && typeof body.message.content === 'string') {
    return body.message.content;
  }
  throw new Error('Ollama assistant response did not include message content.');
}

function extractTextFromOutputItem(outputItem: unknown): string | undefined {
  if (!outputItem || typeof outputItem !== 'object' || Array.isArray(outputItem)) {
    return undefined;
  }
  const item = outputItem as Record<string, unknown>;
  if (!Array.isArray(item.content)) {
    return undefined;
  }
  for (const contentItem of item.content) {
    if (!contentItem || typeof contentItem !== 'object' || Array.isArray(contentItem)) {
      continue;
    }
    const content = contentItem as Record<string, unknown>;
    if ((content.type === 'output_text' || content.type === 'text') && typeof content.text === 'string') {
      return content.text;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function providerTestContext(provider: AssistantModelProvider): AssistantContext {
  return {
    plane: 'platform_admin',
    scope: {
      scopeId: 'provider-test',
      managementMode: 'UNKNOWN'
    },
    caller: {
      actorWid: 'operator-console',
      permission: {
        allowed: true,
        reasons: ['Provider connectivity test.']
      }
    },
    assistant: {
      config: {
        enabled: true,
        respondToMentions: false,
        requireConfirmation: true,
        allowCommandExecution: false
      },
      model: {
        provider,
        reasoningEffort: 'medium',
        endpoint: ''
      }
    },
    platform: {
      summaries: ['provider connectivity test']
    },
    tools: [],
    plugins: [],
    commands: []
  };
}
