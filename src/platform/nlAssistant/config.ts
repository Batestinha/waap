import { z } from 'zod';
import { ASSISTANT_SCOPE_REASONING_MODES } from './reasoningEffort';
import { assistantReplyStyleSchema } from './replyStyle';
import { validateValueTemplate, type ValueTemplateDefinition } from '../templates/conditionalTemplate';
/** Whether a scope may send requests to the shared account list at all. */
export const ASSISTANT_MODEL_PROVIDERS = ['deterministic', 'accounts'] as const;
export type AssistantModelProvider = typeof ASSISTANT_MODEL_PROVIDERS[number];

export const ASSISTANT_MESSAGE_TEMPLATE_TOKENS = [
  'senderDisplayName',
  'isGroup',
  'isPrivate',
  'isMention',
  'isDirect',
  'isQuote'
] as const;

export const ASSISTANT_MESSAGE_TEMPLATE_DEFINITION: ValueTemplateDefinition = {
  variables: ASSISTANT_MESSAGE_TEMPLATE_TOKENS.map(token => ({ token, label: token, ...(token === 'senderDisplayName'
    ? { valueType: 'text' as const, optional: true } : { valueType: 'boolean' as const, conditionSampleValue: true }) })),
  activation: 'when-used',
  mentions: { people: true, groups: true, all: true, targets: [{ id: 'sender', label: 'Sender' }, { id: 'currentGroup', label: 'Current group' }] }
};

function assistantMessageTemplateSchema(maxLength: number) {
  return z.string().max(maxLength).superRefine((template, ctx) => {
    for (const issue of validateValueTemplate(template, ASSISTANT_MESSAGE_TEMPLATE_DEFINITION)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue.message });
    }
  });
}

export const ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES = 200;
export const ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS = 1000;
/** Search backends the host may call. The model cannot choose or name one. */
export const ASSISTANT_WEB_SEARCH_PROVIDERS = [
  'brave',
  'searxng',
  'keenable',
  'diffbot',
  'parallel',
  'nimble',
  'linkup',
  'exa',
  'tavily',
  'serper'
] as const;
export type AssistantWebSearchProvider = typeof ASSISTANT_WEB_SEARCH_PROVIDERS[number];
/** Bot-wide settings. Scope config only stores whether search is allowed. */
export const ASSISTANT_WEB_SEARCH_PROVIDER_SETTING = 'assistant.webSearch.provider';
export const ASSISTANT_WEB_SEARCH_ENDPOINT_SETTING = 'assistant.webSearch.endpoint';
/** Encrypted Brave token. Other keyed services do not read this setting. */
export const ASSISTANT_WEB_SEARCH_API_KEY_SETTING = 'assistant.webSearch.braveApiKey';
export const ASSISTANT_WEB_SEARCH_KEENABLE_API_KEY_SETTING = 'assistant.webSearch.apiKey.keenable';
export const ASSISTANT_WEB_SEARCH_DIFFBOT_API_KEY_SETTING = 'assistant.webSearch.apiKey.diffbot';
export const ASSISTANT_WEB_SEARCH_PARALLEL_API_KEY_SETTING = 'assistant.webSearch.apiKey.parallel';
export const ASSISTANT_WEB_SEARCH_NIMBLE_API_KEY_SETTING = 'assistant.webSearch.apiKey.nimble';
export const ASSISTANT_WEB_SEARCH_LINKUP_API_KEY_SETTING = 'assistant.webSearch.apiKey.linkup';
export const ASSISTANT_WEB_SEARCH_EXA_API_KEY_SETTING = 'assistant.webSearch.apiKey.exa';
export const ASSISTANT_WEB_SEARCH_TAVILY_API_KEY_SETTING = 'assistant.webSearch.apiKey.tavily';
export const ASSISTANT_WEB_SEARCH_SERPER_API_KEY_SETTING = 'assistant.webSearch.apiKey.serper';

export const assistantQuotaConfigSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(['enforce', 'audit']).default('enforce'),
  accountDailyLimit: z.number().int().min(0).max(1_000_000).default(20),
  accountMonthlyLimit: z.number().int().min(0).max(10_000_000).default(500),
  scopeDailyLimit: z.number().int().min(0).max(1_000_000).nullable().default(200)
}).strict();

export const assistantConfigSchema = z.object({
  enabled: z.boolean().default(false),
  personalMessages: z.boolean().default(false),
  respondToMentions: z.boolean().default(true),
  requireConfirmation: z.boolean().default(true),
  allowCommandExecution: z.boolean().default(true),
  access: z.object({
    allowScopeMemberMentions: z.boolean().default(false),
    allowedPeopleByUnit: z.record(z.record(z.number().int().nullable())).optional()
  }).default({}),
  replyStyle: assistantReplyStyleSchema.default({}),
  acknowledgement: z.object({
    enabled: z.boolean().default(true),
    delaySeconds: z.number().int().min(0).max(120).default(10),
    text: assistantMessageTemplateSchema(500).default(''),
    texts: z.array(assistantMessageTemplateSchema(500).refine((text) => text.trim().length > 0, 'Acknowledgement text cannot be empty.'))
      .max(19)
      .superRefine((texts, ctx) => {
        const seen = new Set<string>();
        texts.forEach((text, index) => {
          const normalized = text.trim();
          if (seen.has(normalized)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: 'Acknowledgement texts must be distinct.' });
          }
          seen.add(normalized);
        });
      }).default([])
  }).default({}),
  failure: z.object({
    text: assistantMessageTemplateSchema(1000).default('')
  }).default({}),
  model: z.object({
    // Stored scopes may still name a single provider from before the account list.
    provider: z.preprocess(
      (value) => (typeof value === 'string' && value !== 'deterministic' ? 'accounts' : value),
      z.enum(ASSISTANT_MODEL_PROVIDERS).default('deterministic')
    ),
    reasoningEffort: z.enum(ASSISTANT_SCOPE_REASONING_MODES).default('medium'),
    // Worker leases last five minutes; leave headroom for tool calls and saving.
    turnTimeoutSeconds: z.number().int().min(1).max(180).default(45)
  }).default({}),
  maxQuestionLength: z.number().int().positive().max(4000).default(800),
  maxWorkflowTurns: z.number().int().min(1).max(128).default(32),
  ambientContext: z.object({
    enabled: z.boolean().default(false),
    maxMessages: z.number().int().min(0).max(ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES).default(12),
    maxMessageCharacters: z.number().int().min(1).max(ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS).default(500)
  }).default({}),
  web: z.object({
    enabled: z.boolean().default(false),
    maxResults: z.number().int().min(1).max(8).default(5),
    maxSearchesPerRun: z.number().int().min(1).max(4).default(2)
  }).strict().default({}),
  quota: assistantQuotaConfigSchema.default({}),
  audit: z.object({
    storeQuestionText: z.boolean().default(false)
  }).default({})
}).strip();

export type AssistantConfig = z.infer<typeof assistantConfigSchema>;
export type AssistantQuotaConfig = z.infer<typeof assistantQuotaConfigSchema>;

export function parseAssistantConfig(input: unknown): AssistantConfig {
  return assistantConfigSchema.parse(input);
}
