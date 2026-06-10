import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeLocale } from './locale';
import { readLanguagePackDirectory } from './languagePackLoader';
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
  write?: boolean | undefined;
}

export interface LanguagePackGenerationSummary {
  namespaces: string[];
  addedKeys: Record<string, string[]>;
  obsoleteKeys: Record<string, string[]>;
  obsoleteNamespaces: string[];
  missingTranslationKeys: Record<string, string[]>;
  changed: boolean;
}

export interface LanguagePackGenerationResult {
  manifest: LanguagePackManifest;
  catalogs: Record<string, MessageCatalog>;
  obsoleteCatalogs: Record<string, MessageCatalog>;
  summary: LanguagePackGenerationSummary;
}

interface ExistingLanguagePack {
  manifest?: LanguagePackManifest | undefined;
  catalogs: Record<string, MessageCatalog>;
}

const DEFAULT_VERSION = '0.1.0';
const OBSOLETE_FILE_NAME = '_obsolete.json';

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
  const missingTranslationKeys: Record<string, string[]> = {};

  for (const namespace of sourceNamespaces) {
    const sourceCatalog = sourceCatalogs[namespace] ?? {};
    const existingCatalog = existing.catalogs[namespace] ?? {};
    const nextCatalog: MessageCatalog = {};
    const namespaceAddedKeys: string[] = [];
    const namespaceMissingKeys: string[] = [];

    for (const [key, sourceValue] of Object.entries(sourceCatalog)) {
      if (hasOwn(existingCatalog, key)) {
        nextCatalog[key] = existingCatalog[key] ?? '';
      } else {
        nextCatalog[key] = placeholderFor(sourceValue, normalizedLocale, placeholderMode);
        namespaceAddedKeys.push(key);
      }
      if (isMissingTranslation(nextCatalog[key] ?? '', normalizedLocale)) {
        namespaceMissingKeys.push(key);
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
    if (namespaceMissingKeys.length > 0) {
      missingTranslationKeys[namespace] = namespaceMissingKeys;
    }
    catalogs[namespace] = nextCatalog;
  }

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

  languagePackCatalogsSchema.parse(catalogs);
  const desiredFiles = desiredLanguagePackFiles(options.outDir, manifest, catalogs, obsoleteCatalogs, obsoleteKeyStrategy);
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
    summary: {
      namespaces,
      addedKeys,
      obsoleteKeys,
      obsoleteNamespaces,
      missingTranslationKeys,
      changed
    }
  };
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
    catalogs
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
  obsoleteKeyStrategy: ObsoleteKeyStrategy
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
  return files;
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
