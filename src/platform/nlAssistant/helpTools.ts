import { z } from 'zod';
import type { HelpCatalog, HelpFeatureNode, HelpLeafNode, HelpTopicNode } from '../../adminBot/router/helpCatalog';
import { throwIfAborted } from './cancellation';
import type { AssistantTool } from './tools';
import { jsonSchemaForZodObject } from './tools';

export const ASSISTANT_HELP_SEARCH_TOOL = 'assistant.help.search';
export const ASSISTANT_HELP_GET_TOOL = 'assistant.help.get';
export const ASSISTANT_HELP_QUERY_MAX_CHARACTERS = 4_000;

const publicIdSchema = z.string().trim().min(1).max(200);
const publicTextSchema = z.string().max(4_000);

const assistantHelpLeafSchema = z.object({
  leafId: publicIdSchema,
  title: publicTextSchema,
  description: publicTextSchema,
  usage: z.string().min(1).max(2_000),
  examples: z.array(publicTextSchema).max(3),
  aliases: z.array(publicTextSchema).max(32),
  keywords: z.array(publicTextSchema).max(32),
  requiresConfirmation: z.boolean(),
  dangerous: z.boolean()
}).strict();

const assistantHelpTopicSchema = z.object({
  topicId: publicIdSchema,
  title: publicTextSchema,
  summary: publicTextSchema,
  instructions: z.array(publicTextSchema).max(24),
  guide: z.array(publicTextSchema).max(24).optional(),
  examples: z.array(publicTextSchema).max(3),
  keywords: z.array(publicTextSchema).max(32),
  requiresConfirmation: z.boolean(),
  dangerous: z.boolean(),
  leaves: z.array(assistantHelpLeafSchema).max(256)
}).strict();

const assistantHelpFeatureSchema = z.object({
  featureId: publicIdSchema,
  title: publicTextSchema,
  summary: publicTextSchema,
  aliases: z.array(publicTextSchema).max(32),
  topics: z.array(assistantHelpTopicSchema).max(128)
}).strict();

export const assistantHelpSnapshotSchema = z.object({
  version: z.literal(1),
  features: z.array(assistantHelpFeatureSchema).max(256)
}).strict();

export type AssistantHelpSnapshot = z.infer<typeof assistantHelpSnapshotSchema>;
export type AssistantHelpFeature = z.infer<typeof assistantHelpFeatureSchema>;
export type AssistantHelpTopic = z.infer<typeof assistantHelpTopicSchema>;
export type AssistantHelpLeaf = z.infer<typeof assistantHelpLeafSchema>;

export const assistantHelpReferenceSchema = z.object({
  featureId: publicIdSchema,
  topicId: publicIdSchema.optional(),
  leafId: publicIdSchema.optional()
}).strict().superRefine((value, ctx) => {
  if (value.leafId && !value.topicId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['topicId'],
      message: 'topicId is required when leafId is provided'
    });
  }
});

export type AssistantHelpReference = z.infer<typeof assistantHelpReferenceSchema>;
export type AssistantHelpSelectionKind = 'feature' | 'topic' | 'leaf';

export interface AssistantHelpModelContext {
  mode: 'help';
  responseLocale?: string | undefined;
  safety: {
    readOnly: true;
    commandExecution: false;
    mutationTools: false;
    ambientContext: false;
    archiveContext: false;
    inventoryProvidedUpfront: false;
  };
}

export interface AssistantHelpMatch {
  kind: AssistantHelpSelectionKind;
  selection: AssistantHelpReference;
  title: string;
  summary: string;
  usage?: string | undefined;
  score: number;
}

export interface ResolvedAssistantHelpSelection {
  kind: AssistantHelpSelectionKind;
  selection: AssistantHelpReference;
  feature: AssistantHelpFeature;
  topic?: AssistantHelpTopic | undefined;
  leaf?: AssistantHelpLeaf | undefined;
}

const searchInputSchema = z.object({
  query: z.string().trim().min(1).max(ASSISTANT_HELP_QUERY_MAX_CHARACTERS),
  limit: z.number().int().min(1).max(8).optional()
}).strict();

const matchSchema = z.object({
  kind: z.enum(['feature', 'topic', 'leaf']),
  selection: assistantHelpReferenceSchema,
  title: publicTextSchema,
  summary: publicTextSchema,
  usage: z.string().max(2_000).optional(),
  score: z.number().int().min(1)
}).strict();

const searchOutputSchema = z.object({
  matches: z.array(matchSchema).max(8)
}).strict();

const getInputSchema = assistantHelpReferenceSchema;

const childSchema = z.object({
  kind: z.enum(['topic', 'leaf']),
  id: publicIdSchema,
  title: publicTextSchema,
  summary: publicTextSchema,
  usage: z.string().max(2_000).optional()
}).strict();
type AssistantHelpChild = z.infer<typeof childSchema>;

const getOutputSchema = z.discriminatedUnion('found', [
  z.object({ found: z.literal(false) }).strict(),
  z.object({
    found: z.literal(true),
    kind: z.enum(['feature', 'topic', 'leaf']),
    selection: assistantHelpReferenceSchema,
    title: publicTextSchema,
    summary: publicTextSchema,
    usage: z.string().max(2_000).optional(),
    instructions: z.array(publicTextSchema).max(24),
    guide: z.array(publicTextSchema).max(24).optional(),
    examples: z.array(publicTextSchema).max(3),
    requiresConfirmation: z.boolean(),
    dangerous: z.boolean(),
    children: z.array(childSchema).max(8),
    totalChildren: z.number().int().min(0),
    truncated: z.boolean()
  }).strict()
]);

export type AssistantHelpGetOutput = z.infer<typeof getOutputSchema>;

/**
 * Projects an already-filtered catalog into the only object shape that help AI
 * may observe. Deliberately omitted fields include sourceCommand, searchText,
 * plugin/config data, permissions, principals, scope/group IDs, and WIDs.
 */
export function projectAssistantHelpSnapshot(catalog: HelpCatalog): AssistantHelpSnapshot {
  return assistantHelpSnapshotSchema.parse({
    version: 1,
    features: catalog.features.map(projectFeature)
  });
}

export function createAssistantHelpModelContext(locale?: string | undefined): AssistantHelpModelContext {
  return {
    mode: 'help',
    ...(locale?.trim() ? { responseLocale: locale.trim() } : {}),
    safety: {
      readOnly: true,
      commandExecution: false,
      mutationTools: false,
      ambientContext: false,
      archiveContext: false,
      inventoryProvidedUpfront: false
    }
  };
}

export function isAssistantHelpModelContext(value: unknown): value is AssistantHelpModelContext {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    (value as { mode?: unknown }).mode === 'help');
}

export function isAssistantHelpQuery(input: string): boolean {
  const normalized = normalizeHelpText(input);
  return /\b(what can (?:i|we|you|the bot)|what (?:commands?|features?)|how (?:do|can|should) (?:i|we)|how to|can (?:i|we|the bot)|could (?:i|we|the bot)|help (?:me )?(?:with|find|use)|where (?:can|do) (?:i|we)|is there (?:a )?(?:command|way)|show me how|which command|what is the command|o que (?:eu )?posso|quais? (?:comandos?|funcionalidades?)|como (?:eu )?(?:faco|posso|devo)|como (?:eu )?[a-z]+(?:ar|er|ir)|(?:eu )?posso|podemos|o bot pode|ajuda(?: me)? (?:com|a encontrar|a usar)|qual (?:comando|forma)|mostra me como|ha (?:algum|uma) (?:comando|forma)|existe (?:algum|uma) (?:comando|forma))\b/.test(normalized);
}

/**
 * Applies a final trust-boundary check to optional model prose. Exact usage,
 * requirements, examples, and labels are never taken from this string; those
 * remain the deterministic renderer's responsibility.
 */
export function sanitizeAssistantHelpExplanation(
  snapshotInput: AssistantHelpSnapshot,
  referenceInput: AssistantHelpReference,
  input: string
): string | undefined {
  const resolved = resolveAssistantHelpSelection(snapshotInput, referenceInput);
  if (!resolved) {
    return undefined;
  }
  const value = input.trim();
  const deterministicSummary = resolved.leaf?.description ?? resolved.topic?.summary ?? resolved.feature.summary;
  return value === deterministicSummary.trim() ? deterministicSummary.trim() : undefined;
}

export function createAssistantHelpTools(snapshotInput: AssistantHelpSnapshot): AssistantTool[] {
  const snapshot = assistantHelpSnapshotSchema.parse(snapshotInput);
  return [helpSearchTool(snapshot), helpGetTool(snapshot)];
}

export function exactAssistantHelpMatch(
  snapshotInput: AssistantHelpSnapshot,
  query: string
): ResolvedAssistantHelpSelection | undefined {
  const snapshot = assistantHelpSnapshotSchema.parse(snapshotInput);
  const normalized = normalizeHelpText(stripHelpPrefix(query));
  if (!normalized) {
    return undefined;
  }
  const matches = allSelections(snapshot).filter((candidate) =>
    candidate.exact.some((value) => normalizeHelpText(value) === normalized)
  );
  if (matches.length === 0) {
    return undefined;
  }
  const deepest = Math.max(...matches.map((match) => selectionDepth(match.resolved.kind)));
  const deepestMatches = matches.filter((match) => selectionDepth(match.resolved.kind) === deepest);
  return deepestMatches.length === 1 ? deepestMatches[0]!.resolved : undefined;
}

export function rankAssistantHelpMatches(
  snapshotInput: AssistantHelpSnapshot,
  query: string,
  limit = 5
): AssistantHelpMatch[] {
  const snapshot = assistantHelpSnapshotSchema.parse(snapshotInput);
  const normalized = normalizeHelpText(stripHelpPrefix(query));
  if (!normalized) {
    return [];
  }
  const queryTokens = tokens(normalized);
  return allSelections(snapshot)
    .map((candidate) => ({ candidate, score: helpScore(normalized, queryTokens, candidate) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) =>
      right.score - left.score ||
      selectionDepth(right.candidate.resolved.kind) - selectionDepth(left.candidate.resolved.kind) ||
      left.candidate.title.localeCompare(right.candidate.title)
    )
    .slice(0, Math.min(8, Math.max(1, limit)))
    .map(({ candidate, score }) => ({
      kind: candidate.resolved.kind,
      selection: candidate.resolved.selection,
      title: candidate.title,
      summary: candidate.summary,
      ...(candidate.usage ? { usage: candidate.usage } : {}),
      score
    }));
}

export function resolveAssistantHelpSelection(
  snapshotInput: AssistantHelpSnapshot,
  referenceInput: AssistantHelpReference
): ResolvedAssistantHelpSelection | undefined {
  const snapshot = assistantHelpSnapshotSchema.parse(snapshotInput);
  const reference = assistantHelpReferenceSchema.parse(referenceInput);
  const feature = snapshot.features.find((candidate) => candidate.featureId === reference.featureId);
  if (!feature) {
    return undefined;
  }
  if (!reference.topicId) {
    return { kind: 'feature', selection: { featureId: feature.featureId }, feature };
  }
  const topic = feature.topics.find((candidate) => candidate.topicId === reference.topicId);
  if (!topic) {
    return undefined;
  }
  if (!reference.leafId) {
    return {
      kind: 'topic',
      selection: { featureId: feature.featureId, topicId: topic.topicId },
      feature,
      topic
    };
  }
  const leaf = topic.leaves.find((candidate) => candidate.leafId === reference.leafId);
  if (!leaf) {
    return undefined;
  }
  return {
    kind: 'leaf',
    selection: { featureId: feature.featureId, topicId: topic.topicId, leafId: leaf.leafId },
    feature,
    topic,
    leaf
  };
}

export function assistantHelpGetOutput(
  snapshot: AssistantHelpSnapshot,
  reference: AssistantHelpReference
): AssistantHelpGetOutput {
  const resolved = resolveAssistantHelpSelection(snapshot, reference);
  if (!resolved) {
    return { found: false };
  }
  const children = helpChildren(resolved);
  const title = resolved.leaf?.title ?? resolved.topic?.title ?? resolved.feature.title;
  const summary = resolved.leaf?.description ?? resolved.topic?.summary ?? resolved.feature.summary;
  return {
    found: true,
    kind: resolved.kind,
    selection: resolved.selection,
    title,
    summary,
    ...(resolved.leaf ? { usage: resolved.leaf.usage } : {}),
    instructions: resolved.topic?.instructions ?? [],
    ...(!resolved.leaf && resolved.topic?.guide?.length ? { guide: resolved.topic.guide } : {}),
    examples: uniqueStrings([
      ...(resolved.topic?.examples ?? []),
      ...(resolved.leaf?.examples ?? [])
    ]).slice(0, 3),
    requiresConfirmation: resolved.leaf?.requiresConfirmation ?? resolved.topic?.requiresConfirmation ?? false,
    dangerous: resolved.leaf?.dangerous ?? resolved.topic?.dangerous ?? false,
    children: children.slice(0, 8),
    totalChildren: children.length,
    truncated: children.length > 8
  };
}

function helpSearchTool(snapshot: AssistantHelpSnapshot): AssistantTool<
  z.infer<typeof searchInputSchema>,
  z.infer<typeof searchOutputSchema>
> {
  return {
    descriptor: {
      name: ASSISTANT_HELP_SEARCH_TOOL,
      description: 'Search only the caller-visible scoped help catalog. Returns semantic public feature/topic/action selections; it cannot execute commands or discover hidden entries.',
      inputSchema: jsonSchemaForZodObject({
        query: { type: 'string', minLength: 1, maxLength: ASSISTANT_HELP_QUERY_MAX_CHARACTERS },
        limit: { type: 'integer', minimum: 1, maximum: 8, default: 5 }
      }, ['query']),
      outputSchema: jsonSchemaForZodObject({
        matches: { type: 'array', maxItems: 8 }
      }, ['matches']),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: searchInputSchema,
    outputSchema: searchOutputSchema,
    run(ctx, input) {
      throwIfAborted(ctx.signal);
      return { content: { matches: rankAssistantHelpMatches(snapshot, input.query, input.limit ?? 5) } };
    }
  };
}

function helpGetTool(snapshot: AssistantHelpSnapshot): AssistantTool<
  z.infer<typeof getInputSchema>,
  AssistantHelpGetOutput
> {
  return {
    descriptor: {
      name: ASSISTANT_HELP_GET_TOOL,
      description: 'Get one public feature, topic, or action previously selected from caller-visible scoped help. Unknown or hidden IDs return found=false.',
      inputSchema: jsonSchemaForZodObject({
        featureId: { type: 'string', minLength: 1, maxLength: 200 },
        topicId: { type: 'string', minLength: 1, maxLength: 200 },
        leafId: { type: 'string', minLength: 1, maxLength: 200 }
      }, ['featureId']),
      outputSchema: jsonSchemaForZodObject({
        found: { type: 'boolean' },
        kind: { type: 'string', enum: ['feature', 'topic', 'leaf'] },
        selection: { type: 'object' },
        title: { type: 'string' },
        summary: { type: 'string' },
        usage: { type: 'string' },
        instructions: { type: 'array' },
        examples: { type: 'array' },
        requiresConfirmation: { type: 'boolean' },
        dangerous: { type: 'boolean' },
        children: { type: 'array', maxItems: 8 },
        totalChildren: { type: 'integer', minimum: 0 },
        truncated: { type: 'boolean' }
      }, ['found']),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: getInputSchema,
    outputSchema: getOutputSchema,
    run(ctx, input) {
      throwIfAborted(ctx.signal);
      return { content: assistantHelpGetOutput(snapshot, input) };
    }
  };
}

function projectFeature(feature: HelpFeatureNode): AssistantHelpFeature {
  return {
    featureId: feature.featureId,
    title: feature.title,
    summary: feature.summary,
    aliases: uniqueStrings(feature.aliases),
    topics: feature.topics.map(projectTopic)
  };
}

function projectTopic(topic: HelpTopicNode): AssistantHelpTopic {
  return {
    topicId: topic.topicId,
    title: topic.title,
    summary: topic.summary,
    instructions: uniqueStrings(topic.instructions),
    ...(topic.guide?.length ? { guide: uniqueStrings(topic.guide) } : {}),
    examples: uniqueStrings(topic.examples).slice(0, 3),
    keywords: uniqueStrings(topic.keywords),
    requiresConfirmation: topic.requiresConfirmation,
    dangerous: topic.dangerous,
    leaves: topic.leaves.map(projectLeaf)
  };
}

function projectLeaf(leaf: HelpLeafNode): AssistantHelpLeaf {
  return {
    leafId: leaf.leafId,
    title: leaf.title,
    description: leaf.description,
    usage: leaf.usage,
    examples: uniqueStrings(leaf.examples).slice(0, 3),
    aliases: uniqueStrings(leaf.aliases),
    keywords: uniqueStrings(leaf.keywords),
    requiresConfirmation: leaf.requiresConfirmation,
    dangerous: leaf.dangerous
  };
}

interface SearchCandidate {
  resolved: ResolvedAssistantHelpSelection;
  title: string;
  summary: string;
  usage?: string | undefined;
  exact: string[];
  corpus: string;
}

function allSelections(snapshot: AssistantHelpSnapshot): SearchCandidate[] {
  const candidates: SearchCandidate[] = [];
  for (const feature of snapshot.features) {
    const featureSelection: ResolvedAssistantHelpSelection = {
      kind: 'feature',
      selection: { featureId: feature.featureId },
      feature
    };
    candidates.push({
      resolved: featureSelection,
      title: feature.title,
      summary: feature.summary,
      exact: [feature.featureId, feature.title, ...feature.aliases],
      corpus: searchable([feature.featureId, feature.title, feature.summary, ...feature.aliases])
    });
    for (const topic of feature.topics) {
      const topicSelection: ResolvedAssistantHelpSelection = {
        kind: 'topic',
        selection: { featureId: feature.featureId, topicId: topic.topicId },
        feature,
        topic
      };
      candidates.push({
        resolved: topicSelection,
        title: topic.title,
        summary: topic.summary,
        exact: [topic.topicId, topic.title, ...topic.keywords],
        corpus: searchable([
          feature.featureId,
          feature.title,
          topic.topicId,
          topic.title,
          topic.summary,
          ...topic.keywords,
          ...topic.instructions,
          ...(topic.guide ?? []),
          ...topic.examples
        ])
      });
      for (const leaf of topic.leaves) {
        const leafSelection: ResolvedAssistantHelpSelection = {
          kind: 'leaf',
          selection: { featureId: feature.featureId, topicId: topic.topicId, leafId: leaf.leafId },
          feature,
          topic,
          leaf
        };
        candidates.push({
          resolved: leafSelection,
          title: leaf.title,
          summary: leaf.description,
          usage: leaf.usage,
          exact: [leaf.leafId, leaf.usage, leaf.title, ...leaf.aliases],
          corpus: searchable([
            feature.featureId,
            feature.title,
            topic.topicId,
            topic.title,
            leaf.leafId,
            leaf.title,
            leaf.description,
            leaf.usage,
            ...leaf.aliases,
            ...leaf.keywords,
            ...leaf.examples
          ])
        });
      }
    }
  }
  return candidates;
}

function helpScore(normalizedQuery: string, queryTokens: Set<string>, candidate: SearchCandidate): number {
  const exact = candidate.exact.map(normalizeHelpText);
  if (exact.includes(normalizedQuery)) {
    return 1_000 + selectionDepth(candidate.resolved.kind) * 10;
  }
  const corpus = candidate.corpus;
  const corpusTokens = tokens(corpus);
  let score = 0;
  if (corpus.includes(normalizedQuery)) {
    score += 500;
  }
  if (normalizedQuery.includes(normalizeHelpText(candidate.title))) {
    score += 250;
  }
  for (const token of queryTokens) {
    if (token.length > 1 && corpusTokens.has(token)) {
      score += token.length >= 5 ? 70 : 40;
    }
  }
  return score + (score > 0 ? selectionDepth(candidate.resolved.kind) : 0);
}

function helpChildren(resolved: ResolvedAssistantHelpSelection): AssistantHelpChild[] {
  if (resolved.kind === 'feature') {
    return resolved.feature.topics.map((topic) => ({
      kind: 'topic' as const,
      id: topic.topicId,
      title: topic.title,
      summary: topic.summary
    }));
  }
  if (resolved.kind === 'topic' && resolved.topic) {
    return resolved.topic.leaves.map((leaf) => ({
      kind: 'leaf' as const,
      id: leaf.leafId,
      title: leaf.title,
      summary: leaf.description,
      usage: leaf.usage
    }));
  }
  return [];
}

function selectionDepth(kind: AssistantHelpSelectionKind): number {
  return kind === 'leaf' ? 3 : kind === 'topic' ? 2 : 1;
}

function stripHelpPrefix(query: string): string {
  return query.trim().replace(/^\/?help(?:\s+|$)/i, '');
}

function normalizeHelpText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function searchable(values: readonly string[]): string {
  return normalizeHelpText(values.join(' '));
}

function tokens(value: string): Set<string> {
  return new Set(normalizeHelpText(value).split(' ').filter(Boolean));
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
