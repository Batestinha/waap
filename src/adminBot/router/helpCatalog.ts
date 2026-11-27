import type { TranslateFn } from '../../platform/i18n';
import type { PluginHelpTopic, PluginManifest } from '../../platform/pluginRuntime/manifest';
import type { RegisteredCommand } from './commandRouter';
import {
  filterAvailableHelpCommands,
  instructionTopicAvailable,
  nestedConfigBoolean,
  type HelpAvailabilityContext
} from './helpAvailability';

export interface HelpCatalog {
  features: HelpFeatureNode[];
}

export interface HelpFeatureNode {
  featureId: string;
  title: string;
  summary: string;
  order: number;
  aliases: string[];
  queryName: string;
  topics: HelpTopicNode[];
  searchText: string;
}

export interface HelpTopicNode {
  topicId: string;
  title: string;
  summary: string;
  order: number;
  keywords: string[];
  queryName: string;
  instructions: string[];
  /** Tutorial lines shown right under the summary, without the requirements heading. */
  guide?: string[] | undefined;
  examples: string[];
  leaves: HelpLeafNode[];
  requiresConfirmation: boolean;
  dangerous: boolean;
  searchText: string;
}

export interface HelpLeafNode {
  leafId: string;
  route: string;
  usage: string;
  title: string;
  description: string;
  examples: string[];
  aliases: string[];
  keywords: string[];
  order: number;
  dangerous: boolean;
  requiresConfirmation: boolean;
  sourceCommand: RegisteredCommand;
  searchText: string;
}

export interface BuildHelpCatalogInput {
  commands: RegisteredCommand[];
  manifests?: PluginManifest[] | undefined;
  t: TranslateFn;
  availability: HelpAvailabilityContext;
}

export async function buildHelpCatalog(input: BuildHelpCatalogInput): Promise<HelpCatalog> {
  const availableCommands = await filterAvailableHelpCommands(input.commands, input.availability);
  const manifests = input.manifests ?? input.availability.catalog?.listManifests() ?? [];
  const commandsByPlugin = groupBy(availableCommands.filter((command) => command.metadata.pluginId), (command) => command.metadata.pluginId!);
  const assignedRoutes = new Set<string>();
  const hierarchicalPlugins = new Set<string>();
  const features: HelpFeatureNode[] = [];

  for (const manifest of manifests) {
    if (!manifest.help || hierarchicalPlugins.has(manifest.pluginId)) {
      continue;
    }
    hierarchicalPlugins.add(manifest.pluginId);
    const commands = commandsByPlugin.get(manifest.pluginId) ?? [];
    const feature = await hierarchicalFeature(manifest, commands, assignedRoutes, input);
    if (feature) {
      features.push(feature);
    }
  }

  const remaining = availableCommands.filter((command) => !assignedRoutes.has(commandRoute(command)));
  features.push(...fallbackFeatures(remaining, input.t));
  features.push(formattingHelpFeature(input.t));

  const sortedFeatures = features
    .filter((feature) => feature.topics.length > 0)
    .sort(compareOrderedNodes);
  ensureUniqueFeatureQueryNames(sortedFeatures);
  return { features: sortedFeatures };
}

export function helpCatalogCommands(catalog: HelpCatalog): RegisteredCommand[] {
  const commands = new Map<string, RegisteredCommand>();
  for (const feature of catalog.features) {
    for (const topic of feature.topics) {
      for (const leaf of topic.leaves) {
        commands.set(leaf.route, leaf.sourceCommand);
      }
    }
  }
  return [...commands.values()];
}

async function hierarchicalFeature(
  manifest: PluginManifest,
  commands: RegisteredCommand[],
  assignedRoutes: Set<string>,
  input: BuildHelpCatalogInput
): Promise<HelpFeatureNode | undefined> {
  const help = manifest.help!;
  const leaves = commands.map((command) => leafFor(command, input.t));
  const topicConfig = help.topics?.some((topic) => (topic.configBooleanInstructions?.length ?? 0) > 0)
    ? await resolvedHelpTopicConfig(manifest.pluginId, input.availability)
    : {};
  const topics: HelpTopicNode[] = [];
  for (const [index, topicMetadata] of (help.topics ?? []).entries()) {
    const declaredCommands = new Set((topicMetadata.commands ?? []).map(normalizeSearchText));
    const topicLeaves = leaves.filter((leaf) =>
      !assignedRoutes.has(leaf.route) && (
        leaf.sourceCommand.metadata.help?.topicId === topicMetadata.topicId ||
        declaredCommands.has(normalizeSearchText(leaf.route))
      )
    );
    const commandBacked = declaredCommands.size > 0 || commands.some(
      (command) => command.metadata.help?.topicId === topicMetadata.topicId
    );
    if (commandBacked && topicLeaves.length === 0) {
      continue;
    }
    // A command explicitly assigned to a topic must not be resurrected in the
    // fallback topic when that topic is unavailable to this caller.
    for (const leaf of topicLeaves) {
      assignedRoutes.add(leaf.route);
    }
    if (!(await instructionTopicAvailable(
      topicMetadata.availability,
      manifest.pluginId,
      input.availability
    ))) {
      continue;
    }
    topics.push(topicForMetadata(topicMetadata, topicLeaves, help.featureId, index, input.t, topicConfig));
  }

  const unassignedLeaves = leaves.filter((leaf) => !assignedRoutes.has(leaf.route));
  if (unassignedLeaves.length > 0) {
    for (const leaf of unassignedLeaves) {
      assignedRoutes.add(leaf.route);
    }
    topics.push(fallbackTopic(
      `${help.featureId}-commands`,
      input.t('core.help.fallbackTopicTitle'),
      input.t('core.help.fallbackTopicSummary'),
      unassignedLeaves,
      Number.MAX_SAFE_INTEGER
    ));
  }
  if (topics.length === 0) {
    return undefined;
  }

  const title = input.t(help.titleKey);
  const summary = input.t(help.summaryKey);
  const aliases = uniqueStrings([
    ...(help.aliases ?? []),
    commands[0]?.namespace,
    help.featureId,
    title
  ]);
  const queryName = publicQueryName(help.aliases, commands, help.featureId, title, true);
  return {
    featureId: help.featureId,
    title,
    summary,
    order: help.order ?? minimumOrder(commands),
    aliases,
    queryName,
    topics: topics.sort(compareOrderedNodes),
    searchText: searchable([help.featureId, title, summary, ...aliases])
  };
}

function topicForMetadata(
  metadata: PluginHelpTopic,
  leaves: HelpLeafNode[],
  featureId: string,
  index: number,
  t: TranslateFn,
  config: Record<string, unknown>
): HelpTopicNode {
  const title = t(metadata.titleKey);
  const summary = t(metadata.summaryKey);
  const instructions = [
    ...(metadata.instructionKeys ?? []).map((key) => t(key)),
    ...(metadata.configBooleanInstructions ?? []).flatMap((instruction) => {
      const value = nestedConfigBoolean(config, instruction.configPath);
      return value === undefined ? [] : [t(value ? instruction.trueKey : instruction.falseKey)];
    })
  ];
  const examples = (metadata.exampleKeys ?? []).map((key) => t(key));
  const keywords = uniqueStrings([metadata.topicId, ...(metadata.keywords ?? []), title]);
  return {
    topicId: metadata.topicId,
    title,
    summary,
    order: metadata.order ?? index,
    keywords,
    queryName: metadata.topicId,
    instructions,
    examples,
    leaves: leaves.sort(compareOrderedNodes),
    requiresConfirmation: leaves.some((leaf) => leaf.requiresConfirmation),
    dangerous: leaves.some((leaf) => leaf.dangerous),
    searchText: searchable([
      featureId,
      metadata.topicId,
      title,
      summary,
      ...keywords,
      ...instructions,
      ...examples,
      ...leaves.map((leaf) => leaf.searchText)
    ])
  };
}

async function resolvedHelpTopicConfig(
  pluginId: string,
  availability: HelpAvailabilityContext
): Promise<Record<string, unknown>> {
  if (!availability.catalog || !availability.scopeId) {
    return {};
  }
  try {
    return await availability.catalog.configFor(pluginId, availability.scopeId, availability.actorIdentityId);
  } catch {
    return {};
  }
}

function fallbackFeatures(commands: RegisteredCommand[], t: TranslateFn): HelpFeatureNode[] {
  const grouped = groupBy(commands, (command) =>
    command.metadata.help?.featureId ?? command.metadata.pluginId ?? command.metadata.help?.familyKey ?? command.namespace
  );
  return [...grouped.entries()].map(([featureId, featureCommands]) => {
    const families = groupBy(featureCommands, (command) => command.metadata.help?.familyKey ?? featureId);
    const topics = [...families.entries()].map(([familyKey, familyCommands]) => {
      const leaves = familyCommands.map((command) => leafFor(command, t));
      const title = t(familyKey);
      return fallbackTopic(
        `${featureId}:${familyKey}`,
        title,
        leaves[0]?.description ?? t('core.help.fallbackTopicSummary'),
        leaves,
        minimumOrder(familyCommands)
      );
    }).sort(compareOrderedNodes);
    const firstCommand = featureCommands[0]!;
    const firstHelp = firstCommand.metadata.help!;
    const title = t(firstHelp.titleKey ?? firstHelp.familyKey);
    const summary = topics[0]?.summary ?? t(firstHelp.descriptionKey);
    const aliases = uniqueStrings([
      ...(firstHelp.aliases ?? []),
      firstCommand.namespace,
      featureId,
      title
    ]);
    return {
      featureId,
      title,
      summary,
      order: firstHelp.familyOrder ?? minimumOrder(featureCommands),
      aliases,
      queryName: publicQueryName(firstHelp.aliases, featureCommands, featureId, title, false),
      topics,
      searchText: searchable([featureId, title, summary, ...aliases, ...topics.map((topic) => topic.searchText)])
    };
  });
}

function fallbackTopic(
  topicId: string,
  title: string,
  summary: string,
  leaves: HelpLeafNode[],
  order: number
): HelpTopicNode {
  return {
    topicId,
    title,
    summary,
    order,
    keywords: uniqueStrings([title]),
    queryName: normalizeQueryToken(title) || leaves[0]?.sourceCommand.namespace || 'commands',
    instructions: [],
    examples: [],
    leaves: leaves.sort(compareOrderedNodes),
    requiresConfirmation: leaves.some((leaf) => leaf.requiresConfirmation),
    dangerous: leaves.some((leaf) => leaf.dangerous),
    searchText: searchable([topicId, title, summary, ...leaves.map((leaf) => leaf.searchText)])
  };
}

/**
 * WhatsApp's own text formatting is barely documented in the apps, so help
 * carries a short tutorial for everyone who can see help. The guide shows each
 * marker inside ```monospace```, where WhatsApp leaves it as typed, next to the
 * formatted result.
 */
export const FORMATTING_HELP_FEATURE_ID = 'core.formatting';
const formattingHelpTopics = [
  { topicId: 'styles', guideLines: 7, examples: 1, keywords: ['bold', 'italic', 'strikethrough', 'monospace', 'code', 'negrito', 'itálico', 'riscado'] },
  { topicId: 'lists', guideLines: 4, examples: 0, keywords: ['list', 'bullet', 'numbered', 'quote', 'lista', 'citação'] },
  { topicId: 'shortcuts', guideLines: 2, examples: 0, keywords: ['shortcut', 'keyboard', 'ctrl', 'atalho', 'teclado'] }
] as const;

function formattingHelpFeature(t: TranslateFn): HelpFeatureNode {
  const title = t('core.help.formatting.title');
  const summary = t('core.help.formatting.summary');
  const topics = formattingHelpTopics.map((topic, index): HelpTopicNode => {
    const key = `core.help.formatting.${topic.topicId}`;
    const topicTitle = t(`${key}.title`);
    const topicSummary = t(`${key}.summary`);
    const guide = Array.from({ length: topic.guideLines }, (_, line) => t(`${key}.guide${line + 1}`));
    const examples = Array.from({ length: topic.examples }, (_, line) => t(`${key}.example${line + 1}`));
    const keywords = uniqueStrings([topic.topicId, topicTitle, ...topic.keywords]);
    return {
      topicId: topic.topicId,
      title: topicTitle,
      summary: topicSummary,
      order: index,
      keywords,
      queryName: topic.topicId,
      instructions: [],
      guide,
      examples,
      leaves: [],
      requiresConfirmation: false,
      dangerous: false,
      searchText: searchable([FORMATTING_HELP_FEATURE_ID, topic.topicId, topicTitle, topicSummary, ...keywords, ...guide, ...examples])
    };
  });
  const aliases = uniqueStrings(['formatting', 'format', 'formatação', 'formatar', 'markdown', title]);
  return {
    featureId: FORMATTING_HELP_FEATURE_ID,
    title,
    summary,
    order: Number.MAX_SAFE_INTEGER - 1,
    aliases,
    queryName: 'formatting',
    topics,
    searchText: searchable([FORMATTING_HELP_FEATURE_ID, title, summary, ...aliases, ...topics.map((topic) => topic.searchText)])
  };
}

function leafFor(command: RegisteredCommand, t: TranslateFn): HelpLeafNode {
  const help = command.metadata.help!;
  const route = commandRoute(command);
  const usage = command.metadata.input?.usage ?? help.usage ?? route;
  const description = t(help.descriptionKey);
  const title = help.titleKey ? t(help.titleKey) : usage;
  const examples = (help.exampleKeys ?? []).map((key) => t(key));
  const aliases = uniqueStrings([route, usage, ...(help.aliases ?? [])]);
  const keywords = uniqueStrings([command.namespace, command.subcommand, ...(help.keywords ?? [])]);
  return {
    leafId: route,
    route,
    usage,
    title,
    description,
    examples,
    aliases,
    keywords,
    order: help.order ?? command.registrationOrder,
    dangerous: Boolean(command.metadata.dangerous),
    requiresConfirmation: command.metadata.assistant?.requiresConfirmation ?? Boolean(command.metadata.dangerous),
    sourceCommand: command,
    searchText: searchable([route, usage, title, description, ...aliases, ...keywords, ...examples])
  };
}

function publicQueryName(
  aliases: readonly string[] | undefined,
  commands: readonly RegisteredCommand[],
  featureId: string,
  title: string,
  preferFeatureId: boolean
): string {
  return (preferFeatureId ? normalizeQueryToken(featureId) : '') ||
    commands[0]?.namespace ||
    normalizeQueryToken(aliases?.[0]) ||
    normalizeQueryToken(title) ||
    normalizeQueryToken(featureId) ||
    'help';
}

function ensureUniqueFeatureQueryNames(features: HelpFeatureNode[]): void {
  const counts = new Map<string, number>();
  for (const feature of features) {
    counts.set(feature.queryName, (counts.get(feature.queryName) ?? 0) + 1);
  }
  const used = new Set(features
    .filter((feature) => counts.get(feature.queryName) === 1)
    .map((feature) => feature.queryName));
  for (const feature of features) {
    if (counts.get(feature.queryName) === 1) {
      continue;
    }
    const base = normalizeQueryToken(feature.title) || feature.queryName;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    feature.queryName = candidate;
    used.add(candidate);
  }
}

function commandRoute(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}

function minimumOrder(commands: readonly RegisteredCommand[]): number {
  return commands.reduce((minimum, command) => Math.min(
    minimum,
    command.metadata.help?.familyOrder ?? command.metadata.help?.order ?? command.registrationOrder
  ), Number.MAX_SAFE_INTEGER);
}

function compareOrderedNodes(left: { order: number; title: string }, right: { order: number; title: string }): number {
  return left.order - right.order || left.title.localeCompare(right.title);
}

function groupBy<T>(values: readonly T[], keyFor: (value: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const value of values) {
    const key = keyFor(value);
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }
  return grouped;
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function searchable(values: string[]): string {
  return normalizeSearchText(values.join(' '));
}

export function normalizeSearchText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^\/+/, '')
    .replace(/[^a-z0-9@._-]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeQueryToken(value: string | undefined): string {
  return normalizeSearchText(value ?? '').replace(/\s+/g, '-');
}
