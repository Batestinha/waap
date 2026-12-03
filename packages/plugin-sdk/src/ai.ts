import { z } from 'zod';
import type { PluginTextTranslationInput } from './i18n';

export const AI_MODEL_TIERS = ['fast', 'balanced', 'frontier'] as const;
export type AiModelTier = typeof AI_MODEL_TIERS[number];
export const pluginAiTaskSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  descriptionKey: z.string().trim().min(1).max(200),
  operation: z.enum(['text', 'structured', 'translation']),
  requirement: z.enum(['required', 'optional']),
  tier: z.enum(AI_MODEL_TIERS)
}).strict();
export type PluginAiTask = z.infer<typeof pluginAiTaskSchema>;
export const pluginAiTasksSchema = z.array(pluginAiTaskSchema).max(64).superRefine((tasks, ctx) => {
  const ids = new Set<string>();
  tasks.forEach((task, index) => {
    if (ids.has(task.id)) ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'Duplicate AI task ID.' });
    ids.add(task.id);
  });
});

export function validatePluginAiTasks(tasks: unknown, namespace: string): void {
  if (tasks === undefined) return;
  for (const task of pluginAiTasksSchema.parse(tasks)) {
    if (!task.descriptionKey.startsWith(namespace + '.')) throw new Error('AI task descriptions belong to the plugin message namespace.');
  }
}

export interface PluginAiPrompt {
  prompt: string;
  instructions?: string | undefined;
  signal?: AbortSignal | undefined;
}
export interface PluginAiStructuredPrompt extends PluginAiPrompt {
  schema: Record<string, unknown>;
}
export type PluginAiUnavailable = { kind: 'unavailable'; reason:
  'undeclared' | 'scope' | 'invalid-input' | 'cancelled' | 'no-route' | 'budget' };
export type PluginAiResult = { kind: 'text'; text: string } | { kind: 'structured'; value: unknown } | PluginAiUnavailable;
export interface PluginAi {
  run(taskId: string, input: PluginAiPrompt | PluginAiStructuredPrompt | PluginTextTranslationInput): Promise<PluginAiResult>;
}
