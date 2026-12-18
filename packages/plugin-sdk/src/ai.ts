import { z } from 'zod';
import { compareSemver, isSemverRange } from './semver';
import type { PluginTextTranslationInput } from './i18n';

export const AI_MODEL_TIERS = ['fast', 'balanced', 'frontier'] as const;
export type AiModelTier = typeof AI_MODEL_TIERS[number];
export const AI_REASONING_LEVELS = ['low', 'medium', 'high'] as const;
export type AiReasoningLevel = typeof AI_REASONING_LEVELS[number];
export const AI_REASONING_CORE_VERSION = '0.3.60';
const reasoningSchema = z.object({
  minimum: z.enum(AI_REASONING_LEVELS).optional(),
  preferred: z.enum(AI_REASONING_LEVELS).optional()
}).strict().refine(value => Boolean(value.minimum || value.preferred), 'Declare a minimum or preferred effort.')
  .refine(({ minimum, preferred }) => !minimum || !preferred || AI_REASONING_LEVELS.indexOf(preferred) >= AI_REASONING_LEVELS.indexOf(minimum),
    'Preferred reasoning effort must meet the minimum.');
export type PluginAiReasoning = z.infer<typeof reasoningSchema>;
export const pluginAiTaskSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  descriptionKey: z.string().trim().min(1).max(200),
  operation: z.enum(['text', 'structured', 'translation']),
  requirement: z.enum(['required', 'optional']),
  tier: z.enum(AI_MODEL_TIERS),
  reasoning: reasoningSchema.optional()
}).strict();
export type PluginAiTask = z.infer<typeof pluginAiTaskSchema>;
export const pluginAiTasksSchema = z.array(pluginAiTaskSchema).max(64).superRefine((tasks, ctx) => {
  const ids = new Set<string>();
  tasks.forEach((task, index) => {
    if (ids.has(task.id)) ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'Duplicate AI task ID.' });
    ids.add(task.id);
  });
});

export function validatePluginAiTasks(tasks: unknown, namespace: string, coreApiRange?: string): void {
  if (tasks === undefined) return;
  for (const task of pluginAiTasksSchema.parse(tasks)) {
    if (task.reasoning && coreApiRange !== undefined && (!isSemverRange(coreApiRange) || coreApiRange === '*' ||
      compareSemver(coreApiRange.replace(/^[~^]|^>=/u, ''), AI_REASONING_CORE_VERSION) < 0)) {
      throw new Error('AI reasoning declarations require a minimum Core API of ' + AI_REASONING_CORE_VERSION + '.');
    }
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

/** Published revisions visible in the currently executing scope. Keys are stable component IDs. */
export interface PluginReleaseCheckpoint { since: string; revision?: string }
export interface PluginReleaseEvidence {
  component: string; version: string; url: string; notes: string;
  checkpoint: PluginReleaseCheckpoint; unavailable?: boolean;
  /** Core API 0.3.74: the component's display name ("waap" for the core, the plugin's manifest name). */
  name?: string;
  /** The component's release history does not reach back to the checkpoint: older changes are not in `notes` (waap 12-08). */
  partial?: true;
}
/**
 * Core API 0.3.74: how the executing scope is set up, for writing member news. Each fact is one plain-English sentence
 * about an optional waap feature (for example which archive website, if any, serves the community, or whether the AI
 * assistant answers its members), and says which kinds of change do not reach the members when the feature is off or
 * served by something else.
 */
export interface PluginCommunitySetup { facts: string[] }
export interface PluginReleaseContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  read(input: { since: string; checkpoints: Record<string, PluginReleaseCheckpoint>; signal?: AbortSignal }): Promise<PluginReleaseEvidence[]>;
  /** Core API 0.3.74 (absent before): the executing scope's setup. */
  setup?(input?: { signal?: AbortSignal }): Promise<PluginCommunitySetup>;
}
