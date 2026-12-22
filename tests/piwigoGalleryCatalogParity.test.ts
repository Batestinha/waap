import { historicalListing } from '../src/platform/pluginRuntime/manager/historicalListing';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pluginPackageManifestSchema } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import {
  PIWIGO_GALLERY_PLUGIN_ID,
  PIWIGO_GALLERY_SUBJECT_CUTOVER_MIGRATION,
  piwigoGalleryManifest
} from '../.cache/official-plugin-tests/piwigo-gallery/src/manifest';

describe('official Piwigo Gallery catalog parity', () => {
  it('packages the exact runtime version, data epoch, database contract, and schema-011 bytes', async () => {
    const sourceRoot = path.resolve('.cache/official-plugin-tests/piwigo-gallery/src');
    const catalogRoot = path.resolve('.cache/official-plugin-tests/piwigo-gallery');
    const packageManifest = pluginPackageManifestSchema.parse(historicalListing(JSON.parse(
      await readFile(path.join(catalogRoot, 'wa-plugin.json'), 'utf8')
    )));

    expect(packageManifest.pluginId).toBe(PIWIGO_GALLERY_PLUGIN_ID);
    expect(packageManifest.version).toBe(piwigoGalleryManifest.version);
    expect(packageManifest.dataVersion).toBe(piwigoGalleryManifest.dataVersion);
    expect(packageManifest.databases).toEqual(piwigoGalleryManifest.databases!.map(({ scope, ...db }) => ({ ...db, binding: scope })));
    await expect(readFile(
      path.join(catalogRoot, 'migrations/gallery', PIWIGO_GALLERY_SUBJECT_CUTOVER_MIGRATION),
      'utf8'
    )).resolves.toBe(await readFile(
      path.join(sourceRoot, 'migrations/gallery', PIWIGO_GALLERY_SUBJECT_CUTOVER_MIGRATION),
      'utf8'
    ));
    await expect(readFile(
      path.join(catalogRoot, 'upload-only-boundary.v1.json'),
      'utf8'
    )).resolves.toBe(await readFile(
      path.join(sourceRoot, 'upload-only-boundary.v1.json'),
      'utf8'
    ));
  });

  it('publishes the same version contract in the official registry index', async () => {
    const registry = JSON.parse(await readFile(
      path.resolve('.cache/official-plugin-tests/index.json'),
      'utf8'
    )) as {
      plugins?: Array<{
        pluginId?: string;
        versions?: Array<Record<string, unknown>>;
      }>;
    };
    const entry = registry.plugins?.find((plugin) => plugin.pluginId === PIWIGO_GALLERY_PLUGIN_ID);
    const version = entry?.versions?.find((candidate) => candidate.version === piwigoGalleryManifest.version);

    expect(version).toMatchObject({
      version: piwigoGalleryManifest.version,
      dataVersion: piwigoGalleryManifest.dataVersion,
      databases: piwigoGalleryManifest.databases
    });
  });
});
