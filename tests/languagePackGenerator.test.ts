import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TRANSLATION_META_FILE_NAME,
  generateLanguagePack,
  readLanguagePackDirectory
} from '../src/platform/i18n';
import type {
  MessageCatalog,
  TranslationProvider,
  TranslationProviderInput,
  TranslationProviderResult
} from '../src/platform/i18n';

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

  it('translates missing keys through a provider and writes review metadata', async () => {
    const outDir = await tempDir();
    const translatedAt = new Date('2026-06-10T12:00:00.000Z');

    const result = await generateLanguagePack({
      outDir,
      sourceCatalogs: sourceCatalogs({
        core: {
          greeting: 'Hello {name}. Use /help.'
        }
      }),
      locale: 'pt',
      translation: {
        provider: fakeProvider((input) => input.entries.map((entry) => ({
          namespace: entry.namespace,
          key: entry.key,
          translated: 'Ola {name}. Use /help.',
          warnings: []
        }))),
        now: () => translatedAt
      }
    });

    await expect(readJson(path.join(outDir, 'core.json'))).resolves.toEqual({
      greeting: 'Ola {name}. Use /help.'
    });
    await expect(readJson(path.join(outDir, TRANSLATION_META_FILE_NAME))).resolves.toMatchObject({
      'core.greeting': {
        provider: 'fake',
        model: 'fake-model',
        translatedAt: translatedAt.toISOString(),
        status: 'machine',
        warnings: []
      }
    });
    expect(result.summary.translatedKeys).toEqual({ core: ['greeting'] });
    expect(result.summary.translationFailedKeys).toEqual({});
  });

  it('falls back to TODO text when translated output drops placeholders', async () => {
    const outDir = await tempDir();

    const result = await generateLanguagePack({
      outDir,
      sourceCatalogs: sourceCatalogs({
        core: {
          retry: 'Retry after {retryAfterSeconds}s.'
        }
      }),
      locale: 'pt',
      translation: {
        provider: fakeProvider((input) => input.entries.map((entry) => ({
          namespace: entry.namespace,
          key: entry.key,
          translated: 'Tente novamente.',
          warnings: []
        }))),
        now: () => new Date('2026-06-10T12:00:00.000Z')
      }
    });

    await expect(readJson(path.join(outDir, 'core.json'))).resolves.toEqual({
      retry: '[TODO pt] Retry after {retryAfterSeconds}s.'
    });
    await expect(readJson(path.join(outDir, TRANSLATION_META_FILE_NAME))).resolves.toMatchObject({
      'core.retry': {
        status: 'failed',
        warnings: [expect.stringContaining('{retryAfterSeconds}')]
      }
    });
    expect(result.summary.translationFailedKeys).toEqual({ core: ['retry'] });
    expect(result.summary.translationWarningKeys['core.retry']).toEqual([
      expect.stringContaining('{retryAfterSeconds}')
    ]);
  });

  it('reports stale machine translations when source hashes change', async () => {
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
    await writeFile(path.join(outDir, TRANSLATION_META_FILE_NAME), `${JSON.stringify({
      'core.existing': {
        sourceLocale: 'en',
        targetLocale: 'pt',
        sourceHash: 'old-source-hash',
        provider: 'fake',
        model: 'fake-model',
        translatedAt: '2026-06-10T12:00:00.000Z',
        status: 'machine',
        warnings: []
      }
    }, null, 2)}\n`, 'utf8');

    const result = await generateLanguagePack({
      outDir,
      sourceCatalogs: sourceCatalogs({
        core: {
          existing: 'Changed source text'
        }
      }),
      locale: 'pt',
      write: false
    });

    expect(result.summary.staleTranslationKeys).toEqual({ core: ['existing'] });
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

function fakeProvider(resolve: (input: TranslationProviderInput) => TranslationProviderResult[]): TranslationProvider {
  return {
    name: 'fake',
    model: 'fake-model',
    async translateBatch(input) {
      return resolve(input);
    }
  };
}
