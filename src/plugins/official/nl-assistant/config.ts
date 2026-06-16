import { z } from 'zod';
import { OPENAI_API_KEY_SETTING_KEY } from '../../../platform/settings';

export const assistantQuotaConfigSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(['enforce', 'audit']).default('enforce'),
  accountDailyLimit: z.number().int().min(0).max(1_000_000).default(20),
  accountMonthlyLimit: z.number().int().min(0).max(10_000_000).default(500),
  scopeDailyLimit: z.number().int().min(0).max(1_000_000).nullable().default(200)
}).strict();

export const assistantConfigSchema = z.object({
  enabled: z.boolean().default(false),
  respondToMentions: z.boolean().default(true),
  advisoryOnly: z.boolean().default(true),
  requireConfirmation: z.boolean().default(true),
  allowCommandExecution: z.boolean().default(false),
  model: z.object({
    provider: z.enum(['deterministic', 'openai']).default('deterministic'),
    name: z.string().min(1).max(120).default('deterministic-local'),
    reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high']).default('medium'),
    credentialSetting: z.string().min(1).max(120).default(OPENAI_API_KEY_SETTING_KEY),
    endpoint: z.string().url().default('https://api.openai.com/v1/responses')
  }).default({}),
  maxQuestionLength: z.number().int().positive().max(4000).default(800),
  quota: assistantQuotaConfigSchema.default({}),
  audit: z.object({
    storeQuestionText: z.boolean().default(false)
  }).default({})
}).strict();

export type AssistantConfig = z.infer<typeof assistantConfigSchema>;
export type AssistantQuotaConfig = z.infer<typeof assistantQuotaConfigSchema>;

export function parseAssistantConfig(input: unknown): AssistantConfig {
  return assistantConfigSchema.parse(input);
}
