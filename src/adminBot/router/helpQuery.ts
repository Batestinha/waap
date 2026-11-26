import type {
  HelpCatalog,
  HelpFeatureNode,
  HelpLeafNode,
  HelpTopicNode
} from './helpCatalog';
import { normalizeSearchText } from './helpCatalog';
import { resolveFlowMenu } from '../../../packages/plugin-sdk/src/flow-engine';

export interface ParsedHelpQuery {
  query: string;
  page: number;
  navigationTarget?:
    | { kind: 'feature'; featureQuery: string }
    | { kind: 'topic'; featureQuery: string; topicId: string }
    | undefined;
}

export type HelpQuerySelection =
  | { kind: 'root'; page: number; exact: boolean }
  | { kind: 'feature'; feature: HelpFeatureNode; page: number; exact: boolean }
  | { kind: 'topic'; feature: HelpFeatureNode; topic: HelpTopicNode; page: number; exact: boolean }
  | { kind: 'leaf'; feature: HelpFeatureNode; topic: HelpTopicNode; leaf: HelpLeafNode; page: 1; exact: true }
  | { kind: 'matches'; query: string; matches: HelpRankedMatch[]; page: number; exact: false };

export type HelpRankedMatch =
  | { kind: 'feature'; feature: HelpFeatureNode; score: number }
  | { kind: 'topic'; feature: HelpFeatureNode; topic: HelpTopicNode; score: number }
  | { kind: 'leaf'; feature: HelpFeatureNode; topic: HelpTopicNode; leaf: HelpLeafNode; score: number };

export function resolveHelpMenu(catalog: HelpCatalog, start: HelpQuerySelection): HelpQuerySelection {
  return resolveFlowMenu<HelpQuerySelection>(start, (node) => {
    switch (node.kind) {
      case 'root':
        return catalog.features.map(feature => ({ kind: 'feature', feature, page: 1, exact: true }));
      case 'feature':
        return node.feature.topics.map(topic => ({ kind: 'topic', feature: node.feature, topic, page: 1, exact: true }));
      case 'topic':
        return node.topic.leaves.map(leaf => ({ kind: 'leaf', feature: node.feature, topic: node.topic, leaf, page: 1, exact: true }));
      case 'matches':
        return node.matches.map(match => ({ ...match, page: 1, exact: true }));
      case 'leaf':
        return [];
    }
  });
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'can', 'como', 'de', 'do', 'eu', 'faco', 'fazer', 'how', 'i', 'me', 'o', 'os',
  'para', 'please', 'por', 'que', 'the', 'to', 'um', 'uma', 'what', 'with'
]);

export function parseHelpQuery(input: string | readonly string[]): ParsedHelpQuery {
  const tokens = (typeof input === 'string' ? tokenize(input) : [...input])
    .filter((token) => token.length > 0);
  if (tokens[0]?.toLowerCase() === '/help' || tokens[0]?.toLowerCase() === 'help') {
    tokens.shift();
  }

  let page = 1;
  let navigationTarget: ParsedHelpQuery['navigationTarget'];
  const queryTokens: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const inlinePage = /^--page=(\d+)$/i.exec(token);
    if (inlinePage) {
      page = positivePage(inlinePage[1]);
      continue;
    }
    if (token.toLowerCase() === '--page') {
      page = positivePage(tokens[index + 1]);
      index += 1;
      continue;
    }
    if (token.toLowerCase() === '--feature' && tokens[index + 1]) {
      navigationTarget = { kind: 'feature', featureQuery: tokens[index + 1]! };
      index += 1;
      continue;
    }
    if (token.toLowerCase() === '--topic' && tokens[index + 1] && tokens[index + 2]) {
      navigationTarget = {
        kind: 'topic',
        featureQuery: tokens[index + 1]!,
        topicId: tokens[index + 2]!
      };
      index += 2;
      continue;
    }
    queryTokens.push(token);
  }
  return {
    query: queryTokens.join(' ').trim(),
    page,
    ...(navigationTarget ? { navigationTarget } : {})
  };
}

export function resolveHelpQuery(
  catalog: HelpCatalog,
  input: ParsedHelpQuery | string | readonly string[]
): HelpQuerySelection {
  const parsed = typeof input === 'object' && !Array.isArray(input) && 'query' in input
    ? input as ParsedHelpQuery
    : parseHelpQuery(input as string | readonly string[]);
  const navigationTarget = parsed.navigationTarget;
  if (navigationTarget?.kind === 'feature') {
    const feature = catalog.features.find((candidate) =>
      normalizeSearchText(candidate.queryName) === normalizeSearchText(navigationTarget.featureQuery)
    );
    return feature
      ? { kind: 'feature', feature, page: parsed.page, exact: true }
      : { kind: 'root', page: parsed.page, exact: true };
  }
  if (navigationTarget?.kind === 'topic') {
    const feature = catalog.features.find((candidate) =>
      normalizeSearchText(candidate.queryName) === normalizeSearchText(navigationTarget.featureQuery)
    );
    const topic = feature?.topics.find((candidate) =>
      normalizeSearchText(candidate.topicId) === normalizeSearchText(navigationTarget.topicId)
    );
    return feature && topic
      ? { kind: 'topic', feature, topic, page: parsed.page, exact: true }
      : { kind: 'root', page: parsed.page, exact: true };
  }
  const normalized = normalizeSearchText(parsed.query);
  if (!normalized) {
    return { kind: 'root', page: parsed.page, exact: true };
  }
  const exactFeatures = catalog.features.filter((feature) => featureMatchNames(feature).includes(normalized));
  const explicitlyCommandShaped = parsed.query.trimStart().startsWith('/');
  if (!explicitlyCommandShaped && exactFeatures.length === 1) {
    return { kind: 'feature', feature: exactFeatures[0]!, page: parsed.page, exact: true };
  }

  for (const feature of catalog.features) {
    for (const topic of feature.topics) {
      const leaf = topic.leaves.find((candidate) => exactLeafMatch(candidate, normalized));
      if (leaf) {
        return { kind: 'leaf', feature, topic, leaf, page: 1, exact: true };
      }
    }
  }

  for (const feature of catalog.features) {
    const featureNames = featureMatchNames(feature);
    for (const topic of feature.topics) {
      if (featureNames.some((featureName) =>
        topicMatchNames(topic).some((topicName) => normalized === `${featureName} ${topicName}`)
      )) {
        return { kind: 'topic', feature, topic, page: parsed.page, exact: true };
      }
    }
  }

  if (exactFeatures.length === 1) {
    return { kind: 'feature', feature: exactFeatures[0]!, page: parsed.page, exact: true };
  }

  const exactTopics = catalog.features.flatMap((feature) => feature.topics
    .filter((topic) => topicMatchNames(topic).includes(normalized))
    .map((topic) => ({ feature, topic })));
  if (exactTopics.length === 1) {
    return { kind: 'topic', ...exactTopics[0]!, page: parsed.page, exact: true };
  }

  const matches = rankHelpMatches(catalog, parsed.query);
  return matches.length > 0
    ? { kind: 'matches', query: parsed.query, matches, page: parsed.page, exact: false }
    : { kind: 'root', page: parsed.page, exact: false };
}

export function rankHelpMatches(catalog: HelpCatalog, query: string): HelpRankedMatch[] {
  const normalized = normalizeSearchText(query);
  const tokens = searchTokens(normalized);
  if (!normalized || tokens.length === 0) {
    return [];
  }

  const matches: HelpRankedMatch[] = [];
  for (const feature of catalog.features) {
    const featureScore = scoreSearchText(feature.searchText, normalized, tokens);
    if (featureScore > 0) {
      matches.push({ kind: 'feature', feature, score: featureScore });
    }
    for (const topic of feature.topics) {
      const topicScore = scoreSearchText(topic.searchText, normalized, tokens);
      if (topicScore > 0) {
        matches.push({ kind: 'topic', feature, topic, score: topicScore + 2 });
      }
      for (const leaf of topic.leaves) {
        const leafScore = scoreSearchText(leaf.searchText, normalized, tokens);
        if (leafScore > 0) {
          matches.push({ kind: 'leaf', feature, topic, leaf, score: leafScore + 4 });
        }
      }
    }
  }

  return matches
    .sort((left, right) => right.score - left.score || matchLabel(left).localeCompare(matchLabel(right)))
    .filter((match, index, sorted) => index === 0 || matchKey(match) !== matchKey(sorted[index - 1]!));
}

function exactLeafMatch(leaf: HelpLeafNode, query: string): boolean {
  return [leaf.route, leaf.usage, ...leaf.aliases]
    .map(normalizeSearchText)
    .includes(query);
}

function featureMatchNames(feature: HelpFeatureNode): string[] {
  return uniqueNormalized([feature.featureId, feature.title, feature.queryName, ...feature.aliases]);
}

function topicMatchNames(topic: HelpTopicNode): string[] {
  return uniqueNormalized([topic.topicId, topic.title, topic.queryName, ...topic.keywords]);
}

function uniqueNormalized(values: string[]): string[] {
  return [...new Set(values.map(normalizeSearchText).filter(Boolean))];
}

function scoreSearchText(searchText: string, query: string, tokens: string[]): number {
  const documentTokens = new Set(searchText.split(' '));
  let score = searchText.includes(query) ? 12 : 0;
  let matches = 0;
  for (const token of tokens) {
    if (documentTokens.has(token)) {
      score += 5;
      matches += 1;
    } else if (searchText.includes(token)) {
      score += 1;
      matches += 1;
    }
  }
  return matches === 0 ? 0 : score + Math.round((matches / tokens.length) * 4);
}

function searchTokens(query: string): string[] {
  const all = query.split(' ').filter(Boolean);
  const meaningful = all.filter((token) => token.length > 1 && !STOP_WORDS.has(token));
  return meaningful.length > 0 ? meaningful : all;
}

function matchKey(match: HelpRankedMatch): string {
  switch (match.kind) {
    case 'feature':
      return `feature:${match.feature.featureId}`;
    case 'topic':
      return `topic:${match.feature.featureId}:${match.topic.topicId}`;
    case 'leaf':
      return `leaf:${match.leaf.route}`;
  }
}

function matchLabel(match: HelpRankedMatch): string {
  return match.kind === 'leaf'
    ? match.leaf.usage
    : match.kind === 'topic'
      ? `${match.feature.title} ${match.topic.title}`
      : match.feature.title;
}

function positivePage(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
}

function tokenize(input: string): string[] {
  return input.trim().split(/\s+/);
}
