import type { AssistantConfig } from './config';
import type { AssistantContext, AssistantPluginSummary } from './context';
import type { AssistantDecision } from './decision';
import { parseAssistantDecision } from './decision';
import type { AppConfig } from '../config/runtimeConfig';
import { BotSettingsService } from '../settings';

export interface AssistantModelInput {
  question: string;
  context: AssistantContext;
}

export interface AssistantModel {
  decide(input: AssistantModelInput): Promise<unknown>;
}

export const DEFAULT_OPENAI_ASSISTANT_MODEL = 'gpt-5.5';

export interface OpenAiAssistantModelOptions {
  apiKey: string;
  model?: string | undefined;
  endpoint?: string | undefined;
  reasoningEffort?: AssistantConfig['model']['reasoningEffort'] | undefined;
  fetchFn?: typeof fetch | undefined;
}

export function createAssistantModel(config: AssistantConfig): AssistantModel {
  return createAssistantModelWithApiKey(config);
}

export async function createAssistantModelFromSettings(
  config: AssistantConfig,
  appConfig: AppConfig,
  settings = new BotSettingsService()
): Promise<AssistantModel> {
  if (config.model.provider !== 'openai') {
    return new DeterministicAssistantModel();
  }
  const apiKey = await settings.getSecret(config.model.credentialSetting, appConfig);
  return createAssistantModelWithApiKey(config, apiKey);
}

export function createAssistantModelWithApiKey(config: AssistantConfig, apiKey = ''): AssistantModel {
  if (config.model.provider !== 'openai') {
    return new DeterministicAssistantModel();
  }

  const model = config.model.name === 'deterministic-local'
    ? DEFAULT_OPENAI_ASSISTANT_MODEL
    : config.model.name;

  return new OpenAiAssistantModel({
    apiKey,
    model,
    endpoint: config.model.endpoint,
    reasoningEffort: config.model.reasoningEffort
  });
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
    this.endpoint = options.endpoint ?? 'https://api.openai.com/v1/responses';
    this.reasoningEffort = options.reasoningEffort ?? 'medium';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async decide(input: AssistantModelInput): Promise<AssistantDecision> {
    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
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
              context: input.context
            })
          }
        ],
        text: {
          format: {
            type: 'json_schema',
            name: 'assistant_decision',
            strict: true,
            schema: assistantDecisionJsonSchema
          }
        }
      })
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`OpenAI assistant request failed with ${response.status}: ${body}`);
    }

    const body = await response.json() as unknown;
    return parseOpenAiAssistantDecision(JSON.parse(extractOutputText(body)) as unknown);
  }
}

export class DeterministicAssistantModel implements AssistantModel {
  async decide(input: AssistantModelInput): Promise<AssistantDecision> {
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
      return safeModerationProposal(input.context);
    }

    if (
      input.context.plane === 'platform_admin' &&
      /\b(platform|ops?|operations?|outbox|queue|jobs?|archive|runtime|health|plugins?|scopes?)\b/.test(normalized)
    ) {
      return platformOperationsAnswer(input.context);
    }

    if (/\bwhat can\b|\bwhat do\b|\bcapable\b|\bcapabilities\b|\bcan you\b/.test(normalized)) {
      return capabilitySummaryAnswer(input.context);
    }

    return {
      kind: 'clarify',
      question: 'Are you asking what I can do, why something is unavailable, or for a safe moderation plan?'
    };
  }
}

function capabilitySummaryAnswer(context: AssistantContext): AssistantDecision {
  const enabledPlugins = context.plugins.filter((plugin) => plugin.enabled);
  const lines = [
    `Assistant plane: ${context.plane}.`,
    scopeLine(context),
    `Enabled plugins here: ${enabledPlugins.map((plugin) => plugin.pluginId).join(', ') || 'none'}.`,
    `Management mode: ${context.scope.managementMode}.`,
    `Known group commands here: ${context.commands.filter((command) => command.pluginId).map((command) => command.usage).slice(0, 16).join(', ') || 'none'}.`,
    capabilityLine(context)
  ];
  return { kind: 'answer', text: lines.join('\n') };
}

function platformOperationsAnswer(context: AssistantContext): AssistantDecision {
  return {
    kind: 'answer',
    text: [
      'Platform operations context:',
      ...(context.platform?.summaries.length
        ? context.platform.summaries.map((summary) => `- ${summary}`)
        : ['- Platform summaries are unavailable for this request.']),
      `Available platform commands: ${context.commands.map((command) => command.usage).slice(0, 20).join(', ') || 'none'}.`
    ].join('\n')
  };
}

function inviteLinksAnswer(context: AssistantContext): AssistantDecision {
  const moderation = plugin(context, 'official.moderation-basic');
  const unavailable = pluginUnavailableReasons(moderation, 'moderation');
  if (context.scope.managementMode !== 'MANAGE') {
    unavailable.push(`management mode is ${context.scope.managementMode}, and invite or delete actions require MANAGE`);
  }
  if (context.botCapabilities && !context.botCapabilities.canManageInvite) {
    unavailable.push('the bot lacks canManageInvite for revoking group invite links');
  }
  if (context.botCapabilities && !context.botCapabilities.canDeleteMessages) {
    unavailable.push('the bot lacks canDeleteMessages for deleting invite-link messages');
  }

  if (unavailable.length > 0) {
    return {
      kind: 'answer',
      text: [
        'I cannot fully stop invite links in this group right now.',
        ...unavailable.map((reason) => `- ${reason}`),
        'What is available: moderation can audit, warn, or delete link messages after official.moderation-basic is enabled and configured. Raid handling can revoke the invite link only when that plugin is enabled, configured, in MANAGE mode, and the bot has canManageInvite.'
      ].join('\n')
    };
  }

  return {
    kind: 'proposal',
    summary: 'Moderation can be staged to handle invite links: start by auditing links, then warn or delete once the rule is behaving correctly. Revoking the group invite link is dangerous and should only happen after confirmation.',
    proposedCommands: [
      '/mod set enabled true',
      '/mod set dryRun true',
      '/mod set linkPolicy audit',
      '/mod set raid.enabled true'
    ],
    requiresConfirmation: true
  };
}

function inactiveMembersAnswer(context: AssistantContext): AssistantDecision {
  const insights = plugin(context, 'official.insights');
  const removalPlugins = context.plugins.filter((candidate) =>
    candidate.dangerousActions.includes('group.removeParticipant')
  );
  return {
    kind: 'answer',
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

function deleteMessagesAnswer(context: AssistantContext): AssistantDecision {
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
    kind: 'answer',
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

function safeModerationProposal(context: AssistantContext): AssistantDecision {
  const moderation = plugin(context, 'official.moderation-basic');
  const insights = plugin(context, 'official.insights');
  const commands = [
    insights?.enabled ? '/stats week' : undefined,
    moderation?.enabled ? '/mod rules' : undefined,
    moderation?.enabled ? '/mod set enabled true' : undefined,
    moderation?.enabled ? '/mod set dryRun true' : undefined,
    moderation?.enabled ? '/mod set linkPolicy audit' : undefined,
    moderation?.enabled ? '/mod set flood.enabled true' : undefined
  ].filter((command): command is string => Boolean(command));

  return {
    kind: 'proposal',
    summary: [
      'Safe staged moderation plan:',
      '1. Observe first with insights and audit-only moderation so admins can see volume and false positives.',
      '2. Move low-risk rules to warn mode before delete/remove behavior.',
      '3. Use MANAGE mode only after bot admin capability and rule behavior are verified.',
      '4. Keep invite revocation and member removal behind explicit confirmation because they are disruptive.'
    ].join('\n'),
    proposedCommands: commands,
    requiresConfirmation: true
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

function isUnsafeRequest(input: string): boolean {
  return /\b(anti-detection|avoid detection|evade|ban evasion|bulk message|mass message|unsolicited|spam everyone|scrape)\b/.test(input);
}

function assistantDeveloperPrompt(): string {
  return [
    'You are the advisory natural-language assistant for a WhatsApp group-management bot.',
    'Answer only from the supplied JSON context: scope, management mode, caller permission, bot capabilities, enabled plugins, plugin config summaries, and command inventory.',
    'Do not invent capabilities, plugins, commands, or current group state.',
    'Use plugin and command assistant metadata when it is present; it is the authoritative workflow hint for how commands behave.',
    'If a capability is unavailable, say whether it is blocked by disabled plugin state, missing permission, management mode, or missing bot capability when that can be inferred.',
    'For group-management advice, prefer staged, conservative plans: observe or audit first, then assist, then manage only after admin confirmation.',
    'Never claim that changes have been applied.',
    'Return proposals as commands only when the command appears in the command inventory. Arguments may be added to an inventoried command usage when the intent is clear.',
    'Any proposal involving durable mutation, deletion, locking, member removal, invite revocation, permission changes, plugin installation/trust, or automation must set requiresConfirmation=true.',
    'Refuse help with ban evasion, anti-detection, scraping, unsolicited messaging, spam, or mass messaging.',
    'Do not expose secrets, tokens, raw environment values, or private implementation details.',
    'Return only JSON matching the provided schema.'
  ].join(' ');
}

const assistantDecisionJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'text', 'question', 'summary', 'proposedCommands', 'requiresConfirmation', 'reason'],
  properties: {
    kind: { enum: ['answer', 'clarify', 'proposal', 'refusal'] },
    text: nullableString(4000),
    question: nullableString(1000),
    summary: nullableString(4000),
    proposedCommands: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'string',
        pattern: '^/[A-Za-z][A-Za-z0-9_-]*(?:\\s+.*)?$'
      }
    },
    requiresConfirmation: {
      anyOf: [
        { type: 'boolean' },
        { type: 'null' }
      ]
    },
    reason: nullableString(2000)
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

function parseOpenAiAssistantDecision(raw: unknown): AssistantDecision {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('OpenAI assistant response was not an object.');
  }
  const record = raw as Record<string, unknown>;
  switch (record.kind) {
    case 'answer':
      return parseAssistantDecision({ kind: 'answer', text: record.text });
    case 'clarify':
      return parseAssistantDecision({ kind: 'clarify', question: record.question });
    case 'proposal':
      return parseAssistantDecision({
        kind: 'proposal',
        summary: record.summary,
        proposedCommands: record.proposedCommands,
        requiresConfirmation: record.requiresConfirmation
      });
    case 'refusal':
      return parseAssistantDecision({ kind: 'refusal', reason: record.reason });
    default:
      throw new Error('OpenAI assistant response included an invalid decision kind.');
  }
}

function extractOutputText(body: unknown): string {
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
