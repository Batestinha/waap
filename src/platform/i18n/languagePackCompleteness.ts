import { fullTranslationKey, parseTranslationMetadata, sourceTextHash, TRANSLATION_META_FILE_NAME } from './languagePackTranslation';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  languagePackManifestSchema,
  messageCatalogSchema
} from './schemas';
import type { MessageCatalog } from './types';

export type LanguagePackCompletenessIssueKind =
  | 'missing-namespace'
  | 'obsolete-namespace'
  | 'missing-key'
  | 'obsolete-key'
  | 'source-placeholder';

export interface LanguagePackCompletenessIssue {
  packPath: string;
  locale: string;
  kind: LanguagePackCompletenessIssueKind;
  namespace: string;
  key?: string | undefined;
}

export interface LanguagePackCompletenessResult {
  checkedPacks: string[];
  issues: LanguagePackCompletenessIssue[];
}

export async function checkLanguagePackCompleteness(input: {
  languagePacksDir: string;
  sourceCatalogs: Record<string, MessageCatalog>;
}): Promise<LanguagePackCompletenessResult> {
  const packPaths = await discoverLanguagePackDirectories(input.languagePacksDir);
  const issues: LanguagePackCompletenessIssue[] = [];
  const sourceNamespaces = Object.keys(input.sourceCatalogs);

  for (const packPath of packPaths) {
    const manifest = languagePackManifestSchema.parse(await readJson(path.join(packPath, 'language-pack.json')));
    const metadata = parseTranslationMetadata(await readJson(path.join(packPath, TRANSLATION_META_FILE_NAME)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return {};
      throw error;
    }));
    const packNamespaces = new Set(manifest.namespaces);
    const sourceNamespaceSet = new Set(sourceNamespaces);
    const enforceTranslatedValues = manifest.locale !== 'en';

    for (const namespace of sourceNamespaces) {
      if (!packNamespaces.has(namespace)) {
        issues.push({
          packPath,
          locale: manifest.locale,
          kind: 'missing-namespace',
          namespace
        });
        continue;
      }
      const catalog = messageCatalogSchema.parse(await readJson(path.join(packPath, `${namespace}.json`)));
      const sourceCatalog = input.sourceCatalogs[namespace] ?? {};
      const catalogKeys = new Set(Object.keys(catalog));
      const sourceKeys = new Set(Object.keys(sourceCatalog));

      for (const [key, sourceValue] of Object.entries(sourceCatalog)) {
        if (!catalogKeys.has(key)) {
          issues.push({
            packPath,
            locale: manifest.locale,
            kind: 'missing-key',
            namespace,
            key
          });
          continue;
        }
        const proof = metadata[fullTranslationKey(namespace, key)];
        const reviewed = proof?.status === 'reviewed' && proof.targetLocale === manifest.locale &&
          proof.sourceHash === sourceTextHash(sourceValue) && catalog[key] === sourceValue;
        if (enforceTranslatedValues && !reviewed && isSourcePlaceholder(catalog[key] ?? '', sourceValue)) {
          issues.push({
            packPath,
            locale: manifest.locale,
            kind: 'source-placeholder',
            namespace,
            key
          });
        }
      }
      for (const key of Object.keys(catalog)) {
        if (!sourceKeys.has(key)) {
          issues.push({
            packPath,
            locale: manifest.locale,
            kind: 'obsolete-key',
            namespace,
            key
          });
        }
      }
    }

    for (const namespace of manifest.namespaces) {
      if (!sourceNamespaceSet.has(namespace)) {
        issues.push({
          packPath,
          locale: manifest.locale,
          kind: 'obsolete-namespace',
          namespace
        });
      }
    }
  }

  return { checkedPacks: packPaths, issues };
}

export function formatLanguagePackCompletenessIssues(result: LanguagePackCompletenessResult): string {
  if (result.issues.length === 0) {
    return `Language pack completeness check passed for ${result.checkedPacks.length} pack(s).`;
  }
  return [
    `Language pack completeness check failed with ${result.issues.length} issue(s):`,
    ...result.issues.map((issue) => {
      const target = issue.key ? `${issue.namespace}.${issue.key}` : issue.namespace;
      return `- ${path.relative(process.cwd(), issue.packPath)} ${issue.locale}: ${issue.kind} ${target}`;
    })
  ].join('\n');
}

async function discoverLanguagePackDirectories(languagePacksDir: string): Promise<string[]> {
  const entries = await readdir(languagePacksDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(languagePacksDir, entry.name))
    .sort();
}

async function readJson(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

function isSourcePlaceholder(value: string, sourceValue: string): boolean {
  const source = sourceValue.trim();
  if (/^\/[A-Za-z][A-Za-z0-9_-]*$/.test(source)) {
    return false;
  }
  // A row consisting only of variables and punctuation has no prose to translate.
  const prose = source.replace(/\{\{(?:#if [A-Za-z_][A-Za-z0-9_]*|else|\/if)\}\}|\{[A-Za-z_][A-Za-z0-9_]*\}/g, '');
  return value.trim() === source && /[A-Za-z]/.test(prose);
}
