import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkLanguagePackCompleteness,
  collectDistributableCatalogs,
  formatLanguagePackCompletenessIssues
} from '../src/platform/i18n';

describe('checked-in language packs', () => {
  it('cover every current source namespace and key', async () => {
    const result = await checkLanguagePackCompleteness({
      languagePacksDir: path.resolve(process.cwd(), 'language-packs'),
      sourceCatalogs: await collectDistributableCatalogs()
    });

    expect(result.issues, formatLanguagePackCompletenessIssues(result)).toEqual([]);
  });

  it('rejects copied source text in non-English packs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wa-language-pack-completeness-'));
    const packDir = path.join(root, 'pt-PT');
    await writePack(packDir, {
      locale: 'pt-PT',
      namespaces: ['core'],
      catalogs: {
        core: {
          hello: 'Hello.',
          commandOnly: '/event',
          neutralRow: '{ordinal}. {label}{{#if voters}} ({voters}){{/if}}',
          proseWithVariable: 'Hello {name}.'
        }
      }
    });

    const result = await checkLanguagePackCompleteness({
      languagePacksDir: root,
      sourceCatalogs: {
        core: {
          hello: 'Hello.',
          commandOnly: '/event',
          neutralRow: '{ordinal}. {label}{{#if voters}} ({voters}){{/if}}',
          proseWithVariable: 'Hello {name}.'
        }
      }
    });

    expect(result.issues).toEqual([
      expect.objectContaining({
        kind: 'source-placeholder',
        namespace: 'core',
        key: 'hello'
      }),
      expect.objectContaining({ kind: 'source-placeholder', namespace: 'core', key: 'proseWithVariable' })
    ]);
  });
});

async function writePack(root: string, input: {
  locale: string;
  namespaces: string[];
  catalogs: Record<string, Record<string, string>>;
}): Promise<void> {
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'language-pack.json'), JSON.stringify({
    packId: `community.${input.locale.toLowerCase()}`,
    version: '1.0.0',
    locale: input.locale,
    displayName: input.locale,
    namespaces: input.namespaces
  }), 'utf8');
  for (const [namespace, catalog] of Object.entries(input.catalogs)) {
    await writeFile(path.join(root, `${namespace}.json`), JSON.stringify(catalog), 'utf8');
  }
}
