import Ajv, { type ValidateFunction } from 'ajv';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { PluginAi, PluginAiResult } from '../../../../packages/plugin-sdk/src/ai';
import type { PluginManifest } from '../manifest';
import type { AppConfig } from '../../config/runtimeConfig';
import { prisma } from '../../db/prisma';
import { currentInvocationScopeId } from '../../governance/scopes/scopeClockContext';
import type { I18nService } from '../../i18n/i18nService';
import { AssistantAccountsExhaustedError, assistantAccountModelFactory, FailoverAssistantModel, PrismaAssistantAccountRouteStore } from '../../nlAssistant/accounts';
import { PrismaAssistantBudgetStore } from '../../nlAssistant/aiBudget';
import { resolveAssistantScopeLocality } from '../../nlAssistant/aiRouting';

const signalSchema = z.custom<AbortSignal>(value => value instanceof AbortSignal).optional();
const promptSchema = z.object({ prompt: z.string().trim().min(1).max(16_384), instructions: z.string().max(4096).optional(),
  signal: signalSchema }).strict();
const structuredSchema = promptSchema.extend({ schema: z.record(z.unknown()) });
const translationSchema = z.object({ text: z.string(), sourceLocale: z.string(), targetLocale: z.string(), signal: signalSchema }).strict();
const textSchema = { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] };
const validator = new Ajv({ addUsedSchema: false });
/** The most a plugin's text or structured task may produce, reasoning included. */
export const PLUGIN_TASK_OUTPUT_TOKENS = 4096;

/** Bind ownership at registration and use the host invocation's scope at dispatch. */
export function pluginAi(manifest: PluginManifest, i18n: I18nService, config: AppConfig,
  manager: { isEnabled(pluginId: string, scopeId: string): Promise<boolean> }, db: PrismaClient = prisma): PluginAi {
  const pluginId = manifest.pluginId;
  const tasks = new Map((manifest.aiTasks ?? []).map(task => [task.id, { ...task }]));
  return { async run(id, input): Promise<PluginAiResult> {
    const task = tasks.get(id);
    // Conversation providers use metered turns and separate account-consent checks.
    if (!task || manifest.hostContracts?.some(item => item.contract === 'host.conversation.v1')) return { kind: 'unavailable', reason: 'undeclared' };
    const scopeId = currentInvocationScopeId();
    if (!scopeId || !await manager.isEnabled(pluginId, scopeId)) return { kind: 'unavailable', reason: 'scope' };
    if (input?.signal?.aborted) return { kind: 'unavailable', reason: 'cancelled' };
    if (task.operation === 'translation') {
      const parsed = translationSchema.safeParse(input);
      if (!parsed.success) return { kind: 'unavailable', reason: 'invalid-input' };
      const result = await i18n.translateText(parsed.data, { config, scopeId, pluginId, task });
      return result.kind === 'translated' ? { kind: 'text', text: result.text } : result;
    }
    const parsed = (task.operation === 'structured' ? structuredSchema : promptSchema).safeParse(input);
    if (!parsed.success) return { kind: 'unavailable', reason: 'invalid-input' };
    const { prompt, instructions, signal } = parsed.data;
    const schema = 'schema' in parsed.data ? parsed.data.schema as Record<string, unknown> : textSchema;
    let validate: ValidateFunction;
    try {
      if (Buffer.byteLength(JSON.stringify(schema)) > 8192) return { kind: 'unavailable', reason: 'invalid-input' };
      validate = validator.compile(schema);
      validator.removeSchema(schema);
      if ('$async' in validate) return { kind: 'unavailable', reason: 'invalid-input' };
    } catch { return { kind: 'unavailable', reason: 'invalid-input' }; }
    const router = new FailoverAssistantModel({
      store: new PrismaAssistantAccountRouteStore(db), budget: new PrismaAssistantBudgetStore(db),
      task: { pluginId, id: task.id, tier: task.tier, reasoning: task.reasoning, locality: 'local-first' },
      scopeLocality: () => resolveAssistantScopeLocality(db, scopeId, config.WHATSAPP_ACCOUNT_ID),
      createModel: assistantAccountModelFactory(config), attemptTimeoutMs: 30_000, turnBudgetMs: 60_000
    });
    try {
      return await router.structured({ system: instructions || 'Answer the request using the supplied response schema.',
        data: prompt, schema, schemaName: 'plugin_task', inputBytes: 100_000,
        // 12-08: OpenAI counts reasoning in max_output_tokens; 1024 cut a reasoning model's JSON short on longer tasks.
        outputTokens: PLUGIN_TASK_OUTPUT_TOKENS, signal },
      account => account.accessType === 'subscription' || Boolean(account.encryptedCredential), text => {
        const value: unknown = JSON.parse(text);
        if (!validate(value)) throw new Error('Invalid AI task result');
        return task.operation === 'text' ? { kind: 'text' as const, text: (value as { text: string }).text }
          : { kind: 'structured' as const, value };
      });
    } catch (error) {
      if (signal?.aborted) return { kind: 'unavailable', reason: 'cancelled' };
      const capped = error instanceof AssistantAccountsExhaustedError && error.failures.some(f => f.code.includes('budget'));
      return { kind: 'unavailable', reason: capped ? 'budget' : 'no-route' };
    }
  } };
}
