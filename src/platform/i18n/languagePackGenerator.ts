import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeLocale } from './locale';
import { readLanguagePackDirectory } from './languagePackLoader';
import {
  TRANSLATION_META_FILE_NAME,
  buildTranslationEntry,
  fullTranslationKey,
  parseTranslationMetadata,
  sortTranslationMetadata,
  sourceTextHash,
  validateTranslatedValue,
  type LanguagePackTranslationEntry,
  type TranslationMetadata,
  type TranslationMetadataEntry,
  type TranslationProvider
} from './languagePackTranslation';
import {
  languagePackCatalogsSchema,
  languagePackManifestSchema,
  messageCatalogSchema
} from './schemas';
import type { LanguagePackManifest, MessageCatalog } from './types';

export type LanguagePackPlaceholderMode = 'empty' | 'source' | 'todo';
export type ObsoleteKeyStrategy = 'keep' | 'prune' | 'file';

export interface GenerateLanguagePackOptions {
  outDir: string;
  sourceCatalogs: Record<string, MessageCatalog>;
  locale: string;
  packId?: string | undefined;
  version?: string | undefined;
  displayName?: string | undefined;
  fallbackLocale?: string | undefined;
  placeholderMode?: LanguagePackPlaceholderMode | undefined;
  obsoleteKeyStrategy?: ObsoleteKeyStrategy | undefined;
  translation?: GenerateLanguagePackTranslationOptions | undefined;
  write?: boolean | undefined;
}

export interface GenerateLanguagePackTranslationOptions {
  provider: TranslationProvider;
  sourceLocale?: string | undefined;
  translateExisting?: boolean | undefined;
  translateStale?: boolean | undefined;
  batchSize?: number | undefined;
  now?: (() => Date) | undefined;
}

export interface LanguagePackGenerationSummary {
  namespaces: string[];
  addedKeys: Record<string, string[]>;
  obsoleteKeys: Record<string, string[]>;
  obsoleteNamespaces: string[];
  missingTranslationKeys: Record<string, string[]>;
  staleTranslationKeys: Record<string, string[]>;
  translatedKeys: Record<string, string[]>;
  translationFailedKeys: Record<string, string[]>;
  translationWarningKeys: Record<string, string[]>;
  changed: boolean;
}

export interface LanguagePackGenerationResult {
  manifest: LanguagePackManifest;
  catalogs: Record<string, MessageCatalog>;
  obsoleteCatalogs: Record<string, MessageCatalog>;
  translationMetadata: TranslationMetadata;
  summary: LanguagePackGenerationSummary;
}

interface ExistingLanguagePack {
  manifest?: LanguagePackManifest | undefined;
  catalogs: Record<string, MessageCatalog>;
  translationMetadata: TranslationMetadata;
}

const DEFAULT_VERSION = '0.1.0';
const OBSOLETE_FILE_NAME = '_obsolete.json';
const DEFAULT_TRANSLATION_BATCH_SIZE = 40;

export async function generateLanguagePack(options: GenerateLanguagePackOptions): Promise<LanguagePackGenerationResult> {
  const sourceCatalogs = normalizeSourceCatalogs(options.sourceCatalogs);
  const sourceNamespaces = Object.keys(sourceCatalogs);
  const existing = await readExistingLanguagePack(options.outDir, sourceNamespaces);
  const normalizedLocale = normalizeLocale(options.locale);
  const obsoleteKeyStrategy = options.obsoleteKeyStrategy ?? 'keep';
  const placeholderMode = options.placeholderMode ?? 'empty';
  const write = options.write ?? true;
  const obsoleteNamespaces = (existing.manifest?.namespaces ?? []).filter((namespace) => !sourceCatalogs[namespace]);
  const namespaces = obsoleteKeyStrategy === 'keep'
    ? uniqueStrings([...sourceNamespaces, ...obsoleteNamespaces])
    : sourceNamespaces;
  const manifest = buildManifest({
    locale: normalizedLocale,
    namespaces,
    packId: options.packId ?? existing.manifest?.packId ?? defaultPackId(normalizedLocale),
    version: options.version ?? existing.manifest?.version ?? DEFAULT_VERSION,
    displayName: options.displayName ?? existing.manifest?.displayName ?? normalizedLocale,
    fallbackLocale: options.fallbackLocale ?? existing.manifest?.fallbackLocale
  });
  const catalogs: Record<string, MessageCatalog> = {};
  const obsoleteCatalogs: Record<string, MessageCatalog> = {};
  const addedKeys: Record<string, string[]> = {};
  const obsoleteKeys: Record<string, string[]> = {};
  const staleTranslationKeys: Record<string, string[]> = {};
  let translationMetadata = { ...existing.translationMetadata };

  for (const namespace of sourceNamespaces) {
    const sourceCatalog = sourceCatalogs[namespace] ?? {};
    const existingCatalog = existing.catalogs[namespace] ?? {};
    const nextCatalog: MessageCatalog = {};
    const namespaceAddedKeys: string[] = [];

    for (const [key, sourceValue] of Object.entries(sourceCatalog)) {
      if (hasOwn(existingCatalog, key)) {
        nextCatalog[key] = existingCatalog[key] ?? '';
      } else {
        nextCatalog[key] = placeholderFor(sourceValue, normalizedLocale, placeholderMode);
        namespaceAddedKeys.push(key);
      }
      const fullKey = fullTranslationKey(namespace, key);
      const metadata = existing.translationMetadata[fullKey];
      if (metadata && metadata.sourceHash !== sourceTextHash(sourceValue) && !isMissingTranslation(nextCatalog[key] ?? '', normalizedLocale)) {
        const namespaceStaleKeys = staleTranslationKeys[namespace] ?? [];
        namespaceStaleKeys.push(key);
        staleTranslationKeys[namespace] = namespaceStaleKeys;
      }
    }

    const namespaceObsoleteKeys = Object.keys(existingCatalog).filter((key) => !hasOwn(sourceCatalog, key));
    if (namespaceObsoleteKeys.length > 0) {
      obsoleteKeys[namespace] = namespaceObsoleteKeys;
      const obsoleteCatalog: MessageCatalog = {};
      for (const key of namespaceObsoleteKeys) {
        obsoleteCatalog[key] = existingCatalog[key] ?? '';
        if (obsoleteKeyStrategy === 'keep') {
          nextCatalog[key] = existingCatalog[key] ?? '';
        }
      }
      obsoleteCatalogs[namespace] = obsoleteCatalog;
    }

    if (namespaceAddedKeys.length > 0) {
      addedKeys[namespace] = namespaceAddedKeys;
    }
    catalogs[namespace] = nextCatalog;
  }

  const translationSummary = options.translation
    ? await applyTranslations({
        catalogs,
        sourceCatalogs,
        locale: normalizedLocale,
        existingMetadata: translationMetadata,
        staleTranslationKeys,
        options: options.translation
      })
    : {
        metadata: translationMetadata,
        translatedKeys: {},
        translationFailedKeys: {},
        translationWarningKeys: {}
      };
  translationMetadata = translationSummary.metadata;

  if (obsoleteKeyStrategy === 'keep') {
    for (const namespace of obsoleteNamespaces) {
      const catalog = existing.catalogs[namespace];
      if (catalog) {
        catalogs[namespace] = catalog;
        obsoleteCatalogs[namespace] = catalog;
        obsoleteKeys[namespace] = Object.keys(catalog);
      }
    }
  } else {
    for (const namespace of obsoleteNamespaces) {
      const catalog = existing.catalogs[namespace];
      if (catalog) {
        obsoleteCatalogs[namespace] = catalog;
        obsoleteKeys[namespace] = Object.keys(catalog);
      }
    }
  }

  const finalMissingTranslationKeys = collectMissingTranslationKeys(sourceCatalogs, catalogs, normalizedLocale);
  const finalStaleTranslationKeys = collectStaleTranslationKeys(sourceCatalogs, catalogs, translationMetadata, normalizedLocale);

  languagePackCatalogsSchema.parse(catalogs);
  const desiredFiles = desiredLanguagePackFiles(
    options.outDir,
    manifest,
    catalogs,
    obsoleteCatalogs,
    obsoleteKeyStrategy,
    translationMetadata
  );
  const deletePaths = obsoleteKeyStrategy === 'keep'
    ? []
    : [
        ...obsoleteNamespaces.map((namespace) => path.join(options.outDir, `${namespace}.json`)),
        ...(obsoleteKeyStrategy === 'prune' || Object.keys(obsoleteCatalogs).length === 0
          ? [path.join(options.outDir, OBSOLETE_FILE_NAME)]
          : [])
      ];
  const changed = await filesWouldChange(desiredFiles, deletePaths);

  if (write) {
    await mkdir(options.outDir, { recursive: true });
    for (const file of desiredFiles) {
      await writeFile(file.filePath, file.content, 'utf8');
    }
    for (const filePath of deletePaths) {
      await rm(filePath, { force: true });
    }
    await readLanguagePackDirectory(options.outDir);
  }

  return {
    manifest,
    catalogs,
    obsoleteCatalogs,
    translationMetadata,
    summary: {
      namespaces,
      addedKeys,
      obsoleteKeys,
      obsoleteNamespaces,
      missingTranslationKeys: finalMissingTranslationKeys,
      staleTranslationKeys: finalStaleTranslationKeys,
      translatedKeys: translationSummary.translatedKeys,
      translationFailedKeys: translationSummary.translationFailedKeys,
      translationWarningKeys: translationSummary.translationWarningKeys,
      changed
    }
  };
}

function collectMissingTranslationKeys(
  sourceCatalogs: Record<string, MessageCatalog>,
  catalogs: Record<string, MessageCatalog>,
  locale: string
): Record<string, string[]> {
  const missing: Record<string, string[]> = {};
  for (const [namespace, sourceCatalog] of Object.entries(sourceCatalogs)) {
    const catalog = catalogs[namespace] ?? {};
    for (const key of Object.keys(sourceCatalog)) {
      if (sourceCatalog[key] !== '' && isMissingTranslation(catalog[key] ?? '', locale)) {
        appendRecordValue(missing, namespace, key);
      }
    }
  }
  return missing;
}

function collectStaleTranslationKeys(
  sourceCatalogs: Record<string, MessageCatalog>,
  catalogs: Record<string, MessageCatalog>,
  metadata: TranslationMetadata,
  locale: string
): Record<string, string[]> {
  const stale: Record<string, string[]> = {};
  for (const [namespace, sourceCatalog] of Object.entries(sourceCatalogs)) {
    const catalog = catalogs[namespace] ?? {};
    for (const [key, source] of Object.entries(sourceCatalog)) {
      const fullKey = fullTranslationKey(namespace, key);
      const metadataEntry = metadata[fullKey];
      if (
        metadataEntry &&
        metadataEntry.sourceHash !== sourceTextHash(source) &&
        !isMissingTranslation(catalog[key] ?? '', locale)
      ) {
        appendRecordValue(stale, namespace, key);
      }
    }
  }
  return stale;
}

function normalizeSourceCatalogs(sourceCatalogs: Record<string, MessageCatalog>): Record<string, MessageCatalog> {
  const parsed = languagePackCatalogsSchema.parse(sourceCatalogs);
  const catalogs: Record<string, MessageCatalog> = {};
  for (const [namespace, catalog] of Object.entries(parsed)) {
    catalogs[namespace] = messageCatalogSchema.parse(catalog);
  }
  return catalogs;
}

async function readExistingLanguagePack(outDir: string, sourceNamespaces: string[]): Promise<ExistingLanguagePack> {
  const manifestJson = await readJsonIfExists(path.join(outDir, 'language-pack.json'));
  const manifest = manifestJson === undefined ? undefined : languagePackManifestSchema.parse(manifestJson);
  const translationMetadataJson = await readJsonIfExists(path.join(outDir, TRANSLATION_META_FILE_NAME));
  const catalogs: Record<string, MessageCatalog> = {};
  const namespaces = uniqueStrings([...sourceNamespaces, ...(manifest?.namespaces ?? [])]);

  for (const namespace of namespaces) {
    const catalogJson = await readJsonIfExists(path.join(outDir, `${namespace}.json`));
    if (catalogJson !== undefined) {
      catalogs[namespace] = messageCatalogSchema.parse(catalogJson);
    }
  }

  return {
    ...(manifest ? { manifest } : {}),
    catalogs,
    translationMetadata: parseTranslationMetadata(translationMetadataJson)
  };
}

function buildManifest(input: {
  packId: string;
  version: string;
  locale: string;
  displayName: string;
  fallbackLocale?: string | undefined;
  namespaces: string[];
}): LanguagePackManifest {
  return languagePackManifestSchema.parse({
    packId: input.packId,
    version: input.version,
    locale: input.locale,
    displayName: input.displayName,
    ...(input.fallbackLocale ? { fallbackLocale: input.fallbackLocale } : {}),
    namespaces: input.namespaces
  });
}

function desiredLanguagePackFiles(
  outDir: string,
  manifest: LanguagePackManifest,
  catalogs: Record<string, MessageCatalog>,
  obsoleteCatalogs: Record<string, MessageCatalog>,
  obsoleteKeyStrategy: ObsoleteKeyStrategy,
  translationMetadata: TranslationMetadata
): Array<{ filePath: string; content: string }> {
  const files = [
    {
      filePath: path.join(outDir, 'language-pack.json'),
      content: formatJson(manifest)
    }
  ];
  for (const namespace of manifest.namespaces) {
    files.push({
      filePath: path.join(outDir, `${namespace}.json`),
      content: formatJson(catalogs[namespace] ?? {})
    });
  }
  if (obsoleteKeyStrategy === 'file' && Object.keys(obsoleteCatalogs).length > 0) {
    files.push({
      filePath: path.join(outDir, OBSOLETE_FILE_NAME),
      content: formatJson(obsoleteCatalogs)
    });
  }
  if (Object.keys(translationMetadata).length > 0) {
    files.push({
      filePath: path.join(outDir, TRANSLATION_META_FILE_NAME),
      content: formatJson(sortTranslationMetadata(translationMetadata))
    });
  }
  return files;
}

async function applyTranslations(input: {
  catalogs: Record<string, MessageCatalog>;
  sourceCatalogs: Record<string, MessageCatalog>;
  locale: string;
  existingMetadata: TranslationMetadata;
  staleTranslationKeys: Record<string, string[]>;
  options: GenerateLanguagePackTranslationOptions;
}): Promise<{
  metadata: TranslationMetadata;
  translatedKeys: Record<string, string[]>;
  translationFailedKeys: Record<string, string[]>;
  translationWarningKeys: Record<string, string[]>;
}> {
  const metadata = { ...input.existingMetadata };
  const sourceLocale = normalizeLocale(input.options.sourceLocale ?? 'en');
  const batchSize = input.options.batchSize ?? DEFAULT_TRANSLATION_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error('Translation batch size must be a positive integer.');
  }

  const translatedKeys: Record<string, string[]> = {};
  const translationFailedKeys: Record<string, string[]> = {};
  const translationWarningKeys: Record<string, string[]> = {};
  const entries: LanguagePackTranslationEntry[] = [];

  for (const [namespace, sourceCatalog] of Object.entries(input.sourceCatalogs)) {
    const catalog = input.catalogs[namespace] ?? {};
    const staleKeys = new Set(input.staleTranslationKeys[namespace] ?? []);
    for (const [key, source] of Object.entries(sourceCatalog)) {
      const currentValue = catalog[key] ?? '';
      const shouldTranslate =
        input.options.translateExisting === true ||
        isMissingTranslation(currentValue, input.locale) ||
        (input.options.translateStale === true && staleKeys.has(key));
      if (!shouldTranslate || source === '') {
        continue;
      }
      entries.push(buildTranslationEntry({
        namespace,
        key,
        source,
        ...(currentValue && !isMissingTranslation(currentValue, input.locale) ? { existing: currentValue } : {})
      }));
    }
  }

  for (const batch of chunk(entries, batchSize)) {
    const results = await input.options.provider.translateBatch({
      sourceLocale,
      targetLocale: input.locale,
      entries: batch
    });
    const resultsByKey = new Map(results.map((result) => [fullTranslationKey(result.namespace, result.key), result]));
    for (const entry of batch) {
      const fullKey = fullTranslationKey(entry.namespace, entry.key);
      const result = resultsByKey.get(fullKey);
      if (!result) {
        markTranslationFailure({
          entry,
          locale: input.locale,
          sourceLocale,
          catalog: input.catalogs[entry.namespace],
          metadata,
          provider: input.options.provider,
          warnings: ['Translation provider did not return this key.'],
          translatedAt: translationTimestamp(input.options)
        });
        appendRecordValue(translationFailedKeys, entry.namespace, entry.key);
        appendRecordValue(translationWarningKeys, fullKey, 'Translation provider did not return this key.');
        continue;
      }

      const providerWarnings = result.warnings ?? [];
      const validationWarnings = validateTranslatedValue(entry, result.translated);
      const warnings = [...providerWarnings, ...validationWarnings];
      if (warnings.length > 0) {
        markTranslationFailure({
          entry,
          locale: input.locale,
          sourceLocale,
          catalog: input.catalogs[entry.namespace],
          metadata,
          provider: input.options.provider,
          warnings,
          translatedAt: translationTimestamp(input.options)
        });
        appendRecordValue(translationFailedKeys, entry.namespace, entry.key);
        for (const warning of warnings) {
          appendRecordValue(translationWarningKeys, fullKey, warning);
        }
        continue;
      }

      const catalog = input.catalogs[entry.namespace];
      if (!catalog) {
        continue;
      }
      catalog[entry.key] = result.translated;
      metadata[fullKey] = buildMetadataEntry({
        entry,
        sourceLocale,
        targetLocale: input.locale,
        provider: result.provider ? { name: result.provider, model: result.model } : input.options.provider,
        translatedAt: translationTimestamp(input.options),
        status: 'machine',
        warnings: providerWarnings
      });
      appendRecordValue(translatedKeys, entry.namespace, entry.key);
    }
  }

  return {
    metadata,
    translatedKeys,
    translationFailedKeys,
    translationWarningKeys
  };
}

function markTranslationFailure(input: {
  entry: LanguagePackTranslationEntry;
  locale: string;
  sourceLocale: string;
  catalog: MessageCatalog | undefined;
  metadata: TranslationMetadata;
  provider: TranslationProvider;
  warnings: string[];
  translatedAt: string;
}): void {
  if (input.catalog) {
    input.catalog[input.entry.key] = placeholderFor(input.entry.source, input.locale, 'todo');
  }
  input.metadata[fullTranslationKey(input.entry.namespace, input.entry.key)] = buildMetadataEntry({
    entry: input.entry,
    sourceLocale: input.sourceLocale,
    targetLocale: input.locale,
    provider: input.provider,
    translatedAt: input.translatedAt,
    status: 'failed',
    warnings: input.warnings
  });
}

function buildMetadataEntry(input: {
  entry: LanguagePackTranslationEntry;
  sourceLocale: string;
  targetLocale: string;
  provider: Pick<TranslationProvider, 'name' | 'model'>;
  translatedAt: string;
  status: TranslationMetadataEntry['status'];
  warnings: string[];
}): TranslationMetadataEntry {
  const entry: TranslationMetadataEntry = {
    sourceLocale: input.sourceLocale,
    targetLocale: input.targetLocale,
    sourceHash: input.entry.sourceHash,
    provider: input.provider.name,
    translatedAt: input.translatedAt,
    status: input.status,
    warnings: input.warnings
  };
  if (input.provider.model) {
    entry.model = input.provider.model;
  }
  return entry;
}

function translationTimestamp(options: GenerateLanguagePackTranslationOptions): string {
  return (options.now?.() ?? new Date()).toISOString();
}

function appendRecordValue(record: Record<string, string[]>, key: string, value: string): void {
  const values = record[key] ?? [];
  values.push(value);
  record[key] = values;
}

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

async function filesWouldChange(
  desiredFiles: Array<{ filePath: string; content: string }>,
  deletePaths: string[]
): Promise<boolean> {
  for (const file of desiredFiles) {
    const existingContent = await readTextIfExists(file.filePath);
    if (existingContent !== file.content) {
      return true;
    }
  }
  for (const filePath of deletePaths) {
    if (await fileExists(filePath)) {
      return true;
    }
  }
  return false;
}

function placeholderFor(sourceValue: string, locale: string, mode: LanguagePackPlaceholderMode): string {
  switch (mode) {
    case 'source':
      return sourceValue;
    case 'todo':
      return `[TODO ${locale}] ${sourceValue}`;
    case 'empty':
      return '';
  }
}

function isMissingTranslation(value: string, locale: string): boolean {
  return value.trim() === '' || value.startsWith(`[TODO ${locale}]`);
}

function defaultPackId(locale: string): string {
  return `community.${locale.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function hasOwn(object: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

async function readJsonIfExists(filePath: string): Promise<unknown | undefined> {
  const text = await readTextIfExists(filePath);
  return text === undefined ? undefined : JSON.parse(text);
}

async function readTextIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  return (await readTextIfExists(filePath)) !== undefined;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
