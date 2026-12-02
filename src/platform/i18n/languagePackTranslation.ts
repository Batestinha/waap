import { createHash } from 'node:crypto';

export const TRANSLATION_META_FILE_NAME = '_translation-meta.json';

export type TranslationReviewStatus = 'machine' | 'reviewed' | 'failed';

export interface LanguagePackTranslationEntry {
  namespace: string;
  key: string;
  source: string;
  existing?: string | undefined;
  placeholders: string[];
  slashCommands: string[];
  sourceHash: string;
}

export interface TranslationProviderInput {
  sourceLocale: string;
  targetLocale: string;
  entries: LanguagePackTranslationEntry[];
}

export interface TranslationProviderResult {
  provider?: string | undefined;
  model?: string | undefined;
  namespace: string;
  key: string;
  translated: string;
  warnings?: string[] | undefined;
}

export interface TranslationProvider {
  name: string;
  model?: string | undefined;
  translateBatch(input: TranslationProviderInput): Promise<TranslationProviderResult[]>;
}

export interface TranslationMetadataEntry {
  sourceLocale: string;
  targetLocale: string;
  sourceHash: string;
  provider: string;
  model?: string | undefined;
  translatedAt: string;
  status: TranslationReviewStatus;
  warnings: string[];
}

export type TranslationMetadata = Record<string, TranslationMetadataEntry>;

const PLACEHOLDER_PATTERN = /\{\{\s*#if\s+[A-Za-z][A-Za-z0-9_-]*\s*\}\}|\{\{\s*else\s*\}\}|\{\{\s*\/if\s*\}\}|\{[A-Za-z][A-Za-z0-9_-]*\}/g;
// A command can have a subcommand, followed by ordinary prose. Leave connectors
// visible to the translator, including those ending in an accented letter.
const commandProse = 'to|for|and|or|in|on|if|when|with|before|after|until|unless|while|without|then|para|e|ou|se|com|em|no|na|antes|depois|até|após|enquanto|quando|sem|exceto';
export const SLASH_COMMAND_BODY = String.raw`\/[A-Za-z][A-Za-z0-9_-]*(?:[ \t]+(?!(?:${commandProse})(?![\p{L}\p{N}_-]))[A-Za-z][A-Za-z0-9_-]*)?`;
const SLASH_COMMAND_PATTERN = new RegExp(`(?<![\\w{/])${SLASH_COMMAND_BODY}`, 'giu');

export function fullTranslationKey(namespace: string, key: string): string {
  return `${namespace}.${key}`;
}

export function sourceTextHash(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex');
}

export function buildTranslationEntry(input: {
  namespace: string;
  key: string;
  source: string;
  existing?: string | undefined;
}): LanguagePackTranslationEntry {
  return {
    namespace: input.namespace,
    key: input.key,
    source: input.source,
    ...(input.existing ? { existing: input.existing } : {}),
    placeholders: extractPlaceholders(input.source),
    slashCommands: extractSlashCommands(input.source),
    sourceHash: sourceTextHash(input.source)
  };
}

export function validateTranslatedValue(entry: LanguagePackTranslationEntry, translated: string): string[] {
  const warnings: string[] = [];
  const translatedPlaceholders = extractPlaceholders(translated);
  for (const warning of compareMultisets(entry.placeholders, translatedPlaceholders, 'placeholder')) {
    warnings.push(warning);
  }

  const translatedSlashCommands = extractSlashCommands(translated);
  warnings.push(...compareMultisets(entry.slashCommands, translatedSlashCommands, 'slash command'));

  const sourceNewlines = countNewlines(entry.source);
  const translatedNewlines = countNewlines(translated);
  if (sourceNewlines !== translatedNewlines) {
    warnings.push(`Newline count changed from ${sourceNewlines} to ${translatedNewlines}`);
  }

  return warnings;
}

export function parseTranslationMetadata(value: unknown): TranslationMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const metadata: TranslationMetadata = {};
  for (const [key, rawEntry] of Object.entries(value)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    if (
      typeof entry.sourceLocale !== 'string' ||
      typeof entry.targetLocale !== 'string' ||
      typeof entry.sourceHash !== 'string' ||
      typeof entry.provider !== 'string' ||
      typeof entry.translatedAt !== 'string' ||
      (entry.status !== 'machine' && entry.status !== 'reviewed' && entry.status !== 'failed')
    ) {
      continue;
    }

    const metadataEntry: TranslationMetadataEntry = {
      sourceLocale: entry.sourceLocale,
      targetLocale: entry.targetLocale,
      sourceHash: entry.sourceHash,
      provider: entry.provider,
      translatedAt: entry.translatedAt,
      status: entry.status,
      warnings: Array.isArray(entry.warnings)
        ? entry.warnings.filter((warning): warning is string => typeof warning === 'string')
        : []
    };
    if (typeof entry.model === 'string') {
      metadataEntry.model = entry.model;
    }
    metadata[key] = metadataEntry;
  }

  return metadata;
}

export function sortTranslationMetadata(metadata: TranslationMetadata): TranslationMetadata {
  const sorted: TranslationMetadata = {};
  for (const key of Object.keys(metadata).sort()) {
    const entry = metadata[key];
    if (entry) {
      sorted[key] = entry;
    }
  }
  return sorted;
}

function extractPlaceholders(input: string): string[] {
  return input.match(PLACEHOLDER_PATTERN) ?? [];
}

function extractSlashCommands(input: string): string[] {
  return input.replace(/https?:\/\/[^\s<>]+|\{\{[^\n]*?\}\}/gu, ' ').match(SLASH_COMMAND_PATTERN) ?? [];
}

function countNewlines(input: string): number {
  return input.split('\n').length - 1;
}

function compareMultisets(expected: string[], actual: string[], label: string): string[] {
  const warnings: string[] = [];
  const expectedCounts = countValues(expected);
  const actualCounts = countValues(actual);
  for (const [value, count] of expectedCounts.entries()) {
    const actualCount = actualCounts.get(value) ?? 0;
    if (actualCount !== count) {
      warnings.push(`Expected ${count} ${label} token(s) ${value}, found ${actualCount}`);
    }
  }
  for (const [value, count] of actualCounts.entries()) {
    if (!expectedCounts.has(value)) {
      warnings.push(`Unexpected ${label} token ${value} appeared ${count} time(s)`);
    }
  }
  return warnings;
}

function countValues(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}
