import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateLanguagePack, readLanguagePackDirectory } from '../src/core/i18n';
import type { MessageCatalog } from '../src/core/i18n';

describe('generateLanguagePack', () => {
  it('generates a valid language pack from source catalogs', async () => {
    const outDir = await tempDir();

    const result = await generateLanguagePack({
      outDir,
      sourceCatalogs: sourceCatalogs({
        core: {
          'router.unknownCommand': 'Unknown command. Try /help.'
        },
        'plugin.example': {
          description: 'Example plugin.'
        }
      }),
      locale: 'pt-BR',
      packId: 'community.pt-br',
      displayName: 'Portuguese (Brazil)',
      fallbackLocale: 'pt',
      placeholderMode: 'todo'
    });

    expect(result.manifest).toMatchObject({
      packId: 'community.pt-br',
      locale: 'pt-BR',
      fallbackLocale: 'pt',
      namespaces: ['core', 'plugin.example']
    });
    await expect(readLanguagePackDirectory(outDir)).resolves.toMatchObject({
      manifest: result.manifest
    });
    await expect(readJson(path.join(outDir, 'core.json'))).resolves.toEqual({
      'router.unknownCommand': '[TODO pt-BR] Unknown command. Try /help.'
    });
  });

  it('preserves existing translations while adding new source keys', async () => {
    const outDir = await tempDir();
    await writeLanguagePack(outDir, {
      manifest: {
        packId: 'community.pt',
        version: '1.0.0',
        locale: 'pt',
        displayName: 'Portuguese',
        namespaces: ['core']
      },
      catalogs: {
        core: {
          existing: 'Traduzido',
          stale: 'Antigo'
        }
      }
    });

    const result = await generateLanguagePack({
      outDir,
      sourceCatalogs: sourceCatalogs({
        core: {
          existing: 'Existing',
          added: 'Added'
        }
      }),
      locale: 'pt',
      placeholderMode: 'empty'
    });

    await expect(readJson(path.join(outDir, 'core.json'))).resolves.toEqual({
      existing: 'Traduzido',
      added: '',
      stale: 'Antigo'
    });
    expect(result.summary.addedKeys).toEqual({ core: ['added'] });
    expect(result.summary.obsoleteKeys).toEqual({ core: ['stale'] });
    expect(result.summary.missingTranslationKeys).toEqual({ core: ['added'] });
  });

  it('reports generator drift in check mode without writing files', async () => {
    const outDir = await tempDir();
    await writeLanguagePack(outDir, {
      manifest: {
        packId: 'community.pt',
        version: '1.0.0',
        locale: 'pt',
        displayName: 'Portuguese',
        namespaces: ['core']
      },
      catalogs: {
        core: {
          existing: 'Traduzido'
        }
      }
    });

    const result = await generateLanguagePack({
      outDir,
      sourceCatalogs: sourceCatalogs({
        core: {
          existing: 'Existing',
          added: 'Added'
        }
      }),
      locale: 'pt',
      write: false
    });

    expect(result.summary.changed).toBe(true);
    await expect(readJson(path.join(outDir, 'core.json'))).resolves.toEqual({
      existing: 'Traduzido'
    });
  });

  it('can move obsolete keys into an obsolete catalog file', async () => {
    const outDir = await tempDir();
    await writeLanguagePack(outDir, {
      manifest: {
        packId: 'community.pt',
        version: '1.0.0',
        locale: 'pt',
        displayName: 'Portuguese',
        namespaces: ['core', 'plugin.old']
      },
      catalogs: {
        core: {
          existing: 'Traduzido',
          stale: 'Antigo'
        },
        'plugin.old': {
          description: 'Plugin antigo'
        }
      }
    });

    await generateLanguagePack({
      outDir,
      sourceCatalogs: sourceCatalogs({
        core: {
          existing: 'Existing'
        }
      }),
      locale: 'pt',
      obsoleteKeyStrategy: 'file'
    });

    await expect(readJson(path.join(outDir, 'language-pack.json'))).resolves.toMatchObject({
      namespaces: ['core']
    });
    await expect(readJson(path.join(outDir, 'core.json'))).resolves.toEqual({
      existing: 'Traduzido'
    });
    await expect(readJson(path.join(outDir, '_obsolete.json'))).resolves.toEqual({
      core: {
        stale: 'Antigo'
      },
      'plugin.old': {
        description: 'Plugin antigo'
      }
    });
  });
});

function sourceCatalogs(catalogs: Record<string, MessageCatalog>): Record<string, MessageCatalog> {
  return catalogs;
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'wa-language-pack-generator-'));
}

async function writeLanguagePack(outDir: string, input: {
  manifest: {
    packId: string;
    version: string;
    locale: string;
    displayName: string;
    namespaces: string[];
  };
  catalogs: Record<string, MessageCatalog>;
}): Promise<void> {
  await writeFile(path.join(outDir, 'language-pack.json'), `${JSON.stringify(input.manifest, null, 2)}\n`, 'utf8');
  for (const [namespace, catalog] of Object.entries(input.catalogs)) {
    await writeFile(path.join(outDir, `${namespace}.json`), `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  }
}

async function readJson(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, 'utf8'));
}
