import { z } from 'zod';
import { AI_MODEL_TIERS, AI_REASONING_LEVELS, type AiModelTier, type AiReasoningLevel } from '../../../packages/plugin-sdk/src/ai';
import referenceData from './modelReferenceCatalog.json';

export const wireEfforts = ['default', 'off', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type WireEffort = typeof wireEfforts[number];
const effortSchema = z.enum(wireEfforts);
const money = z.number().finite().nonnegative();
export const catalogModelSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/), label: z.string().max(200),
  efforts: z.array(z.string().max(24)).max(16).optional(), defaultEffort: z.enum(AI_REASONING_LEVELS).optional(),
  revision: z.string().max(200).optional(), contextTokens: z.number().int().positive().optional(),
  inputPrice: money.optional(), outputPrice: money.optional()
});
export type CatalogModel = z.infer<typeof catalogModelSchema>;
export const inventorySchema = z.object({
  source: z.enum(['provider', 'client', 'suggested']), partial: z.boolean().default(false), models: z.array(catalogModelSchema).max(1000)
});
export type ModelInventory = z.infer<typeof inventorySchema>;
export const gradeSchema = z.object({
  model: catalogModelSchema.shape.id, revision: z.string().max(200).optional(), effort: effortSchema, tier: z.enum(AI_MODEL_TIERS).nullable(),
  source: z.enum(['benchmark', 'operator']), version: z.string().max(100), measuredAt: z.string().datetime(),
  latencyMs: z.number().int().nonnegative().optional(), successRate: z.number().min(0).max(1).optional(),
  inputPrice: money.optional(), outputPrice: money.optional()
});
export type ModelGrade = z.infer<typeof gradeSchema>;
export const gradeListSchema = z.array(gradeSchema).max(4000);
const references = z.array(gradeSchema.extend({ provider: z.string(), accessType: z.string() })).parse(referenceData.profiles);
export const referenceCatalogVersion = referenceData.version;

export function readInventory(value: unknown) {
  return inventorySchema.safeParse(value).data;
}

export function readGrades(value: unknown) {
  return gradeListSchema.safeParse(value).data ?? [];
}

export function referenceGrades(provider: string, access: string, endpoint?: string | null) {
  if (endpoint && !(provider === 'openai' && endpoint === 'https://api.openai.com/v1/responses')) return [];
  return references.filter(row => row.provider === provider && row.accessType === access);
}

export function supportedWireEffort(provider: string, access: string, value: string): value is WireEffort {
  if (!effortSchema.safeParse(value).success) return false;
  // Installed subscription bridges always pass a named control to the CLI.
  if (value === 'default') return access !== 'subscription';
  if (provider === 'ollama') return ['off', 'on', 'low', 'medium', 'high'].includes(value);
  if (provider === 'google') return false;
  if (access === 'subscription' || ['openai', 'openrouter', 'anthropic'].includes(provider)) {
    return !['off', 'on'].includes(value) && !(provider === 'anthropic' && value === 'minimal');
  }
  return false;
}

export function effortLevel(effort: WireEffort, documentedDefault?: AiReasoningLevel): AiReasoningLevel | undefined {
  if (effort === 'default') return documentedDefault;
  if (effort === 'xhigh' || effort === 'max') return 'high';
  if (effort === 'low' || effort === 'medium' || effort === 'high') return effort;
  return undefined;
}

/** The exact control older structured adapters used, including installed translation approvals. */
export function legacyStructuredEffort(account: { provider?: string; accessType?: string; model: string; reasoningEffort?: string | null | undefined }): WireEffort {
  if (account.accessType === 'subscription') return 'low';
  if (account.provider === 'ollama') return 'off';
  if (account.provider === 'openai' && /^(?:gpt-5|o[134])/u.test(account.model)) return account.reasoningEffort === 'minimal' ? 'minimal' : 'low';
  return 'default';
}

