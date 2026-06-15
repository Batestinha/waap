import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  languagePackCatalogsSchema,
  languagePackManifestSchema,
  messageCatalogSchema
} from './schemas';
import type { LanguagePackDefinition } from './types';

export async function readLanguagePackDirectory(sourcePath: string): Promise<LanguagePackDefinition> {
  const manifestPath = path.join(sourcePath, 'language-pack.json');
  const manifest = languagePackManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  const catalogs: Record<string, Record<string, string>> = {};

  for (const namespace of manifest.namespaces) {
    const catalogPath = path.join(sourcePath, `${namespace}.json`);
    catalogs[namespace] = messageCatalogSchema.parse(JSON.parse(await readFile(catalogPath, 'utf8')));
  }

  return {
    manifest,
    catalogs: languagePackCatalogsSchema.parse(catalogs),
    source: sourcePath
  };
}
