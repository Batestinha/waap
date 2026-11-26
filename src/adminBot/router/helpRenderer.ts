import type { TranslateFn } from '../../platform/i18n';
import type { HelpCatalog, HelpFeatureNode, HelpLeafNode, HelpTopicNode } from './helpCatalog';
import type { HelpQuerySelection, HelpRankedMatch } from './helpQuery';

export const HELP_PAGE_SIZE = 8;

export interface HelpNavigationChoice {
  label: string;
  query: string;
}

export interface HelpNavigationPage {
  question: string;
  choices: HelpNavigationChoice[];
}

export function renderHelpSelection(catalog: HelpCatalog, selection: HelpQuerySelection, t: TranslateFn): string {
  switch (selection.kind) {
    case 'root':
      return renderRoot(catalog, selection.page, t);
    case 'feature':
      return renderFeature(selection.feature, selection.page, t);
    case 'topic':
      return renderTopic(selection.feature, selection.topic, selection.page, t);
    case 'leaf':
      return renderLeaf(selection.feature, selection.topic, selection.leaf, t);
    case 'matches':
      return renderMatches(selection.query, selection.matches, selection.page, t);
  }
}

export function helpNavigationPage(
  catalog: HelpCatalog,
  selection: HelpQuerySelection,
  t: TranslateFn
): HelpNavigationPage | undefined {
  switch (selection.kind) {
    case 'root': {
      const page = paginate(catalog.features, selection.page);
      return navigationPage(
        [t('core.help.indexTitle'), t('core.help.indexIntro')],
        page,
        '',
        (feature) => ({
          label: `${feature.title} — ${feature.summary}`,
          query: featureNavigationQuery(feature)
        }),
        t
      );
    }
    case 'feature': {
      const page = paginate(selection.feature.topics, selection.page);
      return navigationPage(
        [selection.feature.title, selection.feature.summary],
        page,
        featureNavigationQuery(selection.feature),
        (topic) => ({
          label: `${topic.title}${topicLabels(topic, t)} — ${topic.summary}`,
          query: topicNavigationQuery(selection.feature, topic)
        }),
        t
      );
    }
    case 'topic': {
      const page = paginate(selection.topic.leaves, selection.page);
      const question = [
        `${selection.feature.title} · ${selection.topic.title}${topicLabels(selection.topic, t)}`,
        selection.topic.summary
      ];
      appendGuide(question, selection.topic.guide);
      appendSection(question, t('core.help.instructionsLabel'), selection.topic.instructions);
      appendSection(question, t('core.help.examplesLabel'), selection.topic.examples.slice(0, 3));
      return navigationPage(
        question,
        page,
        topicNavigationQuery(selection.feature, selection.topic),
        (leaf) => ({
          label: `${leaf.usage}${leafLabels(leaf, t)} — ${leaf.description}`,
          query: leaf.route
        }),
        t
      );
    }
    case 'matches': {
      const page = paginate(selection.matches, selection.page);
      return navigationPage(
        [t('core.help.matchesTitle', { query: selection.query })],
        page,
        selection.query,
        (match) => navigationChoiceForMatch(match, t),
        t
      );
    }
    case 'leaf':
      return undefined;
  }
}

function renderRoot(
  catalog: HelpCatalog,
  requestedPage: number,
  t: TranslateFn
): string {
  if (catalog.features.length === 0) {
    return t('core.help.noneAvailable');
  }
  const page = paginate(catalog.features, requestedPage);
  const lines = [t('core.help.indexTitle'), t('core.help.indexIntro')];
  for (const [offset, feature] of page.entries.entries()) {
    lines.push(`${offset + 1}. ${feature.title} — ${feature.summary}`);
    lines.push(`   /help ${feature.queryName}`);
  }
  lines.push(...pageFooter(page.page, page.pages, '', t));
  return lines.join('\n');
}

function renderFeature(feature: HelpFeatureNode, requestedPage: number, t: TranslateFn): string {
  const page = paginate(feature.topics, requestedPage);
  const lines = [feature.title, feature.summary];
  for (const [offset, topic] of page.entries.entries()) {
    lines.push(
      `${offset + 1}. ${topic.title}${topicLabels(topic, t)} — ${topic.summary}`
    );
    lines.push(`   /help ${feature.queryName} ${topic.queryName}`);
  }
  lines.push(...pageFooter(page.page, page.pages, feature.queryName, t));
  return lines.join('\n');
}

function renderTopic(
  feature: HelpFeatureNode,
  topic: HelpTopicNode,
  requestedPage: number,
  t: TranslateFn
): string {
  const page = paginate(topic.leaves, requestedPage);
  const lines = [`${feature.title} · ${topic.title}${topicLabels(topic, t)}`, topic.summary];
  appendGuide(lines, topic.guide);
  appendSection(lines, t('core.help.instructionsLabel'), topic.instructions);
  if (page.entries.length > 0) {
    for (const [offset, leaf] of page.entries.entries()) {
      lines.push(`${offset + 1}. ${leaf.usage}${leafLabels(leaf, t)} — ${leaf.description}`);
    }
  }
  appendSection(lines, t('core.help.examplesLabel'), topic.examples.slice(0, 3));
  lines.push(...pageFooter(page.page, page.pages, `${feature.queryName} ${topic.queryName}`, t));
  return lines.join('\n');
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

function renderMatches(
  query: string,
  matches: HelpRankedMatch[],
  requestedPage: number,
  t: TranslateFn
): string {
  const page = paginate(matches, requestedPage);
  const lines = [t('core.help.matchesTitle', { query })];
  for (const [offset, match] of page.entries.entries()) {
    lines.push(`${offset + 1}. ${matchSummary(match, t)}`);
  }
  lines.push(...pageFooter(page.page, page.pages, query, t));
  return lines.join('\n');
}

function matchSummary(match: HelpRankedMatch, t: TranslateFn): string {
  switch (match.kind) {
    case 'feature':
      return `${match.feature.title} — ${match.feature.summary}\n   /help ${match.feature.queryName}`;
    case 'topic':
      return `${match.feature.title} · ${match.topic.title}${topicLabels(match.topic, t)} — ${match.topic.summary}\n` +
        `   /help ${match.feature.queryName} ${match.topic.queryName}`;
    case 'leaf':
      return `${match.leaf.usage}${leafLabels(match.leaf, t)} — ${match.leaf.description}`;
  }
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

function pageFooter(page: number, pages: number, path: string, t: TranslateFn): string[] {
  if (pages <= 1) {
    return [];
  }
  const lines = [t('core.help.pageLabel', { page, pages })];
  if (page < pages) {
    lines.push(path
      ? t('core.help.nextPagePath', { path, page: page + 1 })
      : t('core.help.nextPageRoot', { page: page + 1 }));
  }
  return lines;
}

function navigationPage<T>(
  questionLines: string[],
  page: ReturnType<typeof paginate<T>>,
  path: string,
  choiceFor: (entry: T) => HelpNavigationChoice,
  t: TranslateFn
): HelpNavigationPage | undefined {
  if (page.entries.length === 0) {
    return undefined;
  }
  if (page.pages > 1) {
    questionLines.push(t('core.help.pageLabel', { page: page.page, pages: page.pages }));
  }
  const choices = page.entries.map(choiceFor);
  if (page.page > 1) {
    choices.push({
      label: t('core.help.previousPageChoice', { page: page.page - 1 }),
      query: pageQuery(path, page.page - 1)
    });
  }
  if (page.page < page.pages) {
    choices.push({
      label: t('core.help.nextPageChoice', { page: page.page + 1 }),
      query: pageQuery(path, page.page + 1)
    });
  }
  return {
    question: questionLines.join('\n'),
    choices: uniqueNavigationChoices(choices)
  };
}

function navigationChoiceForMatch(match: HelpRankedMatch, t: TranslateFn): HelpNavigationChoice {
  switch (match.kind) {
    case 'feature':
      return {
        label: `${match.feature.title} — ${match.feature.summary}`,
        query: featureNavigationQuery(match.feature)
      };
    case 'topic':
      return {
        label: `${match.feature.title} · ${match.topic.title}${topicLabels(match.topic, t)} — ${match.topic.summary}`,
        query: topicNavigationQuery(match.feature, match.topic)
      };
    case 'leaf':
      return {
        label: `${match.leaf.usage}${leafLabels(match.leaf, t)} — ${match.leaf.description}`,
        query: match.leaf.route
      };
  }
}

function featureNavigationQuery(feature: HelpFeatureNode): string {
  return `--feature ${feature.queryName}`;
}

function topicNavigationQuery(feature: HelpFeatureNode, topic: HelpTopicNode): string {
  return `--topic ${feature.queryName} ${topic.topicId}`;
}

function pageQuery(path: string, page: number): string {
  return [path, `--page ${page}`].filter(Boolean).join(' ');
}

function uniqueNavigationChoices(choices: HelpNavigationChoice[]): HelpNavigationChoice[] {
  const queries = new Set<string>();
  return choices.filter((choice) => {
    if (queries.has(choice.query)) {
      return false;
    }
    queries.add(choice.query);
    return true;
  });
}

function paginate<T>(entries: readonly T[], requestedPage: number): {
  entries: T[];
  page: number;
  pages: number;
  start: number;
} {
  const pages = Math.max(1, Math.ceil(entries.length / HELP_PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), pages);
  const start = (page - 1) * HELP_PAGE_SIZE;
  return { entries: entries.slice(start, start + HELP_PAGE_SIZE), page, pages, start };
}

function unique<T>(entries: readonly T[]): T[] {
  return [...new Set(entries)];
}
