import type { PrismaClient } from '@prisma/client';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { installedPluginLanguageCatalogs } from '../src/platform/i18n/pluginLanguageCatalogs';
import { languageCatalogsSha256, mergeLanguagePackCatalogs } from '../src/platform/i18n/languagePackRefresh';

const pluginId = 'example.weatherless';
const namespace = pluginId;
const message = `${namespace}.greeting`;
const extra = `${namespace}.new`;

describe('installed plugin language sources', () => {
  it('reads package catalogs and provenance without importing code or editing account settings', async () => {
    await fixture(async ({ root, row, writeCatalog }) => {
      await writeCatalog({ [message]: 'Olá', [extra]: 'Novo' });
      await mkdir(path.join(root, 'dist'));
      await writeFile(path.join(root, 'dist/index.cjs'), "throw new Error('Translation loading must not import me');");
      const findMany = vi.fn(async () => [row]);
      const provider = installedPluginLanguageCatalogs({ pluginInstallation: { findMany } } as unknown as Pick<PrismaClient, 'pluginInstallation'>);
      const sources = await provider('account-one', 'pt_pt');
      expect(sources).toEqual([{
        namespace, locale: 'pt-PT', catalog: { [message]: 'Olá', [extra]: 'Novo' },
        provenance: { kind: 'plugin', source: pluginId, version: '1.0.0', packageSha256: 'a'.repeat(64),
          catalogSha256: languageCatalogsSha256({ [namespace]: { [message]: 'Olá', [extra]: 'Novo' } }) }
      }]);
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'INSTALLED', installedPath: { not: null } } }));
      // Package assets are shared; account-specific customizations are merged separately.
      const merged = mergeLanguagePackCatalogs({
        previousSource: { [namespace]: { [message]: 'Anterior' } },
        current: { [namespace]: { [message]: 'Meu texto' } },
        incoming: { [namespace]: sources[0]!.catalog }
      });
      expect(merged.catalogs[namespace]).toEqual({ [message]: 'Meu texto', [extra]: 'Novo' });
    });
  });

  it('ignores absent locale assets and packages requiring a different core API', async () => {
    await fixture(async ({ row, writeCatalog }) => {
      const provider = sourceFor([row]);
      expect(await provider('account-one', 'pt-PT')).toEqual([]);
      await writeCatalog({ [message]: 'Olá' });
      row.packageManifestJson.coreApiRange = '^9.0.0';
      expect(await provider('account-one', 'pt-PT')).toEqual([]);
    });
  });

  it('rejects installed identity drift and ambiguous namespace ownership', async () => {
    await fixture(async ({ row, writeCatalog }) => {
      await writeCatalog({ [message]: 'Olá' });
      row.version = '2.0.0';
      await expect(sourceFor([row])('account-one', 'pt-PT')).rejects.toThrow('identity mismatch');
      row.version = '1.0.0';
      await expect(sourceFor([row, row])('account-one', 'pt-PT')).rejects.toThrow('Multiple installed language sources');
    });
  });

  it('rejects another plugin or core message namespace', async () => {
    await fixture(async ({ root, row, writeCatalog }) => {
      await writeCatalog({ 'core.security.login': 'Unexpected override' });
      await expect(sourceFor([row])('account-one', 'pt-PT')).rejects.toThrow('foreign message key');
      row.packageManifestJson.messageNamespace = 'core';
      await writeFile(path.join(root, 'locales/pt-PT/core.json'), JSON.stringify({ 'core.security.login': 'Unexpected override' }));
      await expect(sourceFor([row])('account-one', 'pt-PT')).rejects.toThrow('another owner');
    });
  });

  it('rejects symlinked locale directories and oversized catalogs', async () => {
    await fixture(async ({ root, row, writeCatalog }) => {
      await writeCatalog({ [message]: 'x'.repeat(4 * 1024 * 1024) });
      await expect(sourceFor([row])('account-one', 'pt-PT')).rejects.toThrow('Invalid plugin language catalog');
      const external = path.join(root, 'outside-locale');
      await mkdir(external);
      await writeFile(path.join(external, `${namespace}.json`), JSON.stringify({ [message]: 'Outside' }));
      await symlink(external, path.join(root, 'locales/en'), process.platform === 'win32' ? 'junction' : 'dir');
      await expect(sourceFor([row])('account-one', 'en')).rejects.toThrow('symbolic links');
      await expect(sourceFor([row])('account-one', '../../outside')).rejects.toThrow('Invalid locale');
    });
  });
});

function sourceFor(rows: ReturnType<typeof installation>[]) {
  return installedPluginLanguageCatalogs({ pluginInstallation: { findMany: async () => rows } } as unknown as Pick<PrismaClient, 'pluginInstallation'>);
}

async function fixture(run: (input: {
  root: string;
  row: ReturnType<typeof installation>;
  writeCatalog(catalog: Record<string, string>): Promise<void>;
}) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'wabs-locales-'));
  try {
    const row = installation(root);
    await run({ root, row, writeCatalog: async (catalog) => {
      await mkdir(path.join(root, 'locales/pt-PT'), { recursive: true });
      await writeFile(path.join(root, `locales/pt-PT/${namespace}.json`), JSON.stringify(catalog));
    } });
  } finally { await rm(root, { recursive: true, force: true }); }
}

function installation(installedPath: string) {
  return {
    pluginId, version: '1.0.0', installedPath, checksumSha256: 'a'.repeat(64),
    packageManifestJson: {
      schemaVersion: 1, pluginId, version: '1.0.0', kind: 'managed_group',
      name: 'Locale fixture', description: 'A fixture without plugin-name-specific behavior',
      coreApiRange: '^0.4.0', sdkVersion: '0.4.0', entrypoint: 'dist/index.cjs', messageNamespace: namespace,
      descriptionKey: `${namespace}.description`, commands: ['/fixture'], cancellation: { workflows: [] }
    }
  };
}
