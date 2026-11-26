import { formatDescribedFlowChoice } from '../flows/flowPromptText';
import type { TranslateFn } from '../../platform/i18n';
import { TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT } from '../../platform/transport/textChunking';
import type { HelpCatalog, HelpFeatureNode, HelpLeafNode, HelpTopicNode } from './helpCatalog';
import type { HelpQuerySelection, HelpRankedMatch } from './helpQuery';

export interface HelpNavigationChoice {
  label: string;
  description?: string;
  query: string;
}

export interface HelpNavigationPage {
  question: string;
  choices: HelpNavigationChoice[];
}

interface HelpMenuEntry extends HelpNavigationChoice {
  helpCommand?: string;
}

interface RenderedHelpPage {
  text: string;
  navigation?: HelpNavigationPage;
}

export function renderHelpPage(
  catalog: HelpCatalog,
  selection: HelpQuerySelection,
  t: TranslateFn,
  intro?: string
): RenderedHelpPage {
  const withIntro = (text: string) => intro ? `${intro}\n\n${text}` : text;
  let heading: string;
  let path: string;
  let entries: HelpMenuEntry[];
  switch (selection.kind) {
    case 'leaf':
      return { text: withIntro(renderLeaf(selection.feature, selection.topic, selection.leaf, t)) };
    case 'root':
      if (catalog.features.length === 0) return { text: withIntro(t('core.help.noneAvailable')) };
      heading = [t('core.help.indexTitle'), t('core.help.indexIntro')].join('\n');
      path = '';
      entries = catalog.features.map(featureEntry);
      break;
    case 'feature':
      heading = [selection.feature.title, selection.feature.summary].join('\n');
      path = featureQuery(selection.feature);
      entries = selection.feature.topics.map(topic => topicEntry(selection.feature, topic, t));
      break;
    case 'topic': {
      const { feature, topic } = selection;
      const lines = [`${feature.title} · ${topic.title}${topicLabels(topic, t)}`, topic.summary];
      appendGuide(lines, topic.guide);
      appendSection(lines, t('core.help.instructionsLabel'), topic.instructions);
      appendSection(lines, t('core.help.examplesLabel'), topic.examples.slice(0, 3));
      heading = lines.join('\n');
      path = topicQuery(feature, topic);
      entries = topic.leaves.map(leaf => leafEntry(leaf, t));
      break;
    }
    case 'matches':
      heading = t('core.help.matchesTitle', { query: selection.query });
      path = selection.query;
      entries = selection.matches.map(match => matchEntry(match, t));
      break;
  }

  const question = withIntro(heading);
  const queries = new Set<string>();
  entries = entries.filter(entry => {
    if (queries.has(entry.query)) return false;
    queries.add(entry.query);
    return true;
  });
  if (!entries.length) return { text: question };

  const pages = helpMenuPages(question, entries, t);
  const page = Math.min(Math.max(1, selection.page), pages.length);
  const visible = pages[page - 1]!;
  const questionLines = [question];
  const choices: HelpNavigationChoice[] = visible.map(({ helpCommand, ...choice }) => choice);
  const blocks = visible.map((entry, index) => [
    formatDescribedFlowChoice(index + 1, entry),
    entry.helpCommand
  ].filter(Boolean).join('\n'));
  if (pages.length > 1) {
    questionLines.push(t('core.help.pageLabel', { page, pages: pages.length }));
    for (const target of [page - 1, page + 1]) {
      if (target < 1 || target > pages.length) continue;
      const label = t(target < page ? 'core.help.previousPageChoice' : 'core.help.nextPageChoice', { page: target });
      const query = [path, `--page ${target}`].filter(Boolean).join(' ');
      choices.push({ label, query });
      blocks.push(`${label}: /help ${query}`);
    }
  }
  const pageHeading = questionLines.join('\n');
  return {
    text: [pageHeading, ...blocks].join('\n\n'),
    navigation: { question: pageHeading, choices }
  };
}

function featureQuery(feature: HelpFeatureNode): string {
  return `--feature ${feature.queryName}`;
}

function topicQuery(feature: HelpFeatureNode, topic: HelpTopicNode): string {
  return `--topic ${feature.queryName} ${topic.topicId}`;
}

function featureEntry(feature: HelpFeatureNode): HelpMenuEntry {
  return {
    label: feature.title,
    description: feature.summary,
    query: featureQuery(feature),
    helpCommand: `/help ${feature.queryName}`
  };
}

function topicEntry(feature: HelpFeatureNode, topic: HelpTopicNode, t: TranslateFn): HelpMenuEntry {
  return {
    label: `${topic.title}${topicLabels(topic, t)}`,
    description: topic.summary,
    query: topicQuery(feature, topic),
    helpCommand: `/help ${feature.queryName} ${topic.queryName}`
  };
}

function leafEntry(leaf: HelpLeafNode, t: TranslateFn): HelpMenuEntry {
  return { label: `${leaf.usage}${leafLabels(leaf, t)}`, description: leaf.description, query: leaf.route };
}

function matchEntry(match: HelpRankedMatch, t: TranslateFn): HelpMenuEntry {
  switch (match.kind) {
    case 'feature':
      return featureEntry(match.feature);
    case 'topic': {
      const entry = topicEntry(match.feature, match.topic, t);
      return { ...entry, label: `${match.feature.title} · ${entry.label}` };
    }
    case 'leaf':
      return leafEntry(match.leaf, t);
  }
}

/** Fit the complete private text prompt first. Reserve space for paging controls only on overflow. */
function helpMenuPages(question: string, entries: HelpMenuEntry[], t: TranslateFn): HelpMenuEntry[][] {
  const length = (text: string) => Array.from(text).length;
  const blockSize = (entry: Pick<HelpNavigationChoice, 'label' | 'description'>, number: number) =>
    2 + length(formatDescribedFlowChoice(number, entry));
  const count = entries.length;
  const instruction = t('core.flow.choice.instruction.single.private', { example: String(Math.min(2, count)) });
  const headingSize = length(question) + 2 + length(instruction);
  const allEntriesSize = entries.reduce((size, entry, index) => size + blockSize(entry, index + 1), 0);
  if (headingSize + allEntriesSize <= TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT) return [entries];

  // The entry count bounds the number of pages and the width of every page number.
  const overhead = headingSize + 1 + length(t('core.help.pageLabel', { page: count, pages: count }))
    + blockSize({ label: t('core.help.previousPageChoice', { page: count }) }, count + 1)
    + blockSize({ label: t('core.help.nextPageChoice', { page: count }) }, count + 2);
  const pages: HelpMenuEntry[][] = [];
  let current: HelpMenuEntry[] = [];
  let size = overhead;
  for (const entry of entries) {
    if (current.length && size + blockSize(entry, current.length + 1) > TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT) {
      pages.push(current);
      current = [];
      size = overhead;
    }
    size += blockSize(entry, current.length + 1);
    current.push(entry);
  }
  pages.push(current);
  return pages;
}

function renderLeaf(
  feature: HelpFeatureNode,
  topic: HelpTopicNode,
  leaf: HelpLeafNode,
  t: TranslateFn
): string {
  const labels = leafLabels(leaf, t);
  const lines = [`${feature.title} · ${topic.title}`];
  if (topic.summary && topic.summary !== leaf.description) lines.push(topic.summary);
  appendGuide(lines, topic.guide);
  if (leaf.title !== leaf.usage) {
    lines.push(`${leaf.title}${labels}`);
  }
  lines.push(
    leaf.description,
    `${t('core.help.usageLabel')}: ${leaf.usage}${leaf.title === leaf.usage ? labels : ''}`
  );
  appendSection(lines, t('core.help.instructionsLabel'), topic.instructions);
  appendSection(lines, t('core.help.examplesLabel'), unique([...topic.examples, ...leaf.examples]).slice(0, 3));
  return lines.join('\n');
}

function topicLabels(topic: HelpTopicNode, t: TranslateFn): string {
  return labels(topic.dangerous, topic.requiresConfirmation, t);
}

function leafLabels(leaf: HelpLeafNode, t: TranslateFn): string {
  return labels(leaf.dangerous, leaf.requiresConfirmation, t);
}

function labels(dangerous: boolean, confirmation: boolean, t: TranslateFn): string {
  const values = [
    dangerous ? t('core.help.dangerousLabel') : undefined,
    confirmation ? t('core.help.confirmationLabel') : undefined
  ].filter((value): value is string => Boolean(value));
  return values.length > 0 ? ` [${values.join(' · ')}]` : '';
}

function appendGuide(lines: string[], guide: readonly string[] | undefined): void {
  lines.push(...unique((guide ?? []).filter(Boolean)).map((entry) => `• ${entry}`));
}

function appendSection(lines: string[], title: string, entries: readonly string[]): void {
  const uniqueEntries = unique(entries.filter(Boolean));
  if (uniqueEntries.length === 0) {
    return;
  }
  lines.push(`${title}:`);
  lines.push(...uniqueEntries.map((entry) => `• ${entry}`));
}

function unique<T>(entries: readonly T[]): T[] {
  return [...new Set(entries)];
}
