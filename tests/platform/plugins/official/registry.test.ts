import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUNDLED_PLUGINS,
  DEFAULT_PLUGINS,
  PLUGIN_MANIFESTS,
  getPluginManifest
} from '../../../../src/platform/pluginRuntime/registry';
import { BUNDLED_OFFICIAL_PLUGINS, OFFICIAL_PLUGINS } from '../../../../src/plugins/official';
import { DANGEROUS_PLUGIN_ACTION_TYPES } from '../../../../src/platform/pluginRuntime/runtime/pluginActionTypes';
import { validatePluginManifest } from '../../../../src/platform/pluginRuntime/manifest';

const officialPluginIds = [
  'official.moderation-basic',
  'official.onboarding-rules',
  'official.archive-history-on-join',
  'official.scheduler-announcements',
  'official.community-subgroups',
  'official.doas',
  'official.events',
  'official.piwigo-gallery',
  'official.climbing-guide',
  'official.insights',
  'official.nl-assistant'
];

const bundledOfficialPluginIds = [
  'official.moderation-basic',
  'official.onboarding-rules',
  'official.archive-history-on-join',
  'official.scheduler-announcements',
  'official.community-subgroups',
  'official.doas',
  'official.events',
  'official.insights',
  'official.nl-assistant'
];

describe('official plugin registry', () => {
  it('validates all official manifests and keeps bundled official plugins discoverable', () => {
    expect(DEFAULT_PLUGINS).toEqual([]);
    expect(OFFICIAL_PLUGINS.map((plugin) => plugin.manifest.pluginId)).toEqual(officialPluginIds);
    expect(BUNDLED_OFFICIAL_PLUGINS.map((plugin) => plugin.manifest.pluginId)).toEqual(bundledOfficialPluginIds);
    expect(BUNDLED_PLUGINS.map((plugin) => plugin.manifest.pluginId)).toEqual(bundledOfficialPluginIds);
    expect(PLUGIN_MANIFESTS.map((manifest) => manifest.pluginId)).toEqual(bundledOfficialPluginIds);

    for (const pluginId of officialPluginIds) {
      const manifest = OFFICIAL_PLUGINS.find((plugin) => plugin.manifest.pluginId === pluginId)?.manifest;
      expect(manifest?.pluginId).toBe(pluginId);
      expect(() => validatePluginManifest(manifest!)).not.toThrow();
    }
    for (const pluginId of bundledOfficialPluginIds) {
      expect(getPluginManifest(pluginId)?.pluginId).toBe(pluginId);
    }
    expect(getPluginManifest('official.piwigo-gallery')).toBeUndefined();
    expect(getPluginManifest('official.climbing-guide')).toBeUndefined();
  });

  it('declares only known dangerous action types', () => {
    const dangerous = new Set<string>(DANGEROUS_PLUGIN_ACTION_TYPES);

    for (const manifest of OFFICIAL_PLUGINS.map((plugin) => plugin.manifest)) {
      for (const action of manifest.dangerousActions) {
        expect(dangerous.has(action), `${manifest.pluginId} declares ${action}`).toBe(true);
      }
    }
    expect(getPluginManifest('official.insights')?.dangerousActions).toEqual([]);
    expect(getPluginManifest('official.nl-assistant')?.dangerousActions).toEqual([]);
  });

  it('does not import transport or old plugin paths from official plugins', () => {
    const source = officialSource();

    expect(source).not.toMatch(/from ['"].*wa\//);
    expect(source).not.toContain('TransportAdapter');
    expect(source).not.toContain('transport.');
  });
});

function officialSource(): string {
  const root = path.join(process.cwd(), 'src/plugins/official');
  const files = listFiles(root).filter((file) => file.endsWith('.ts'));
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const fullPath = path.join(dir, entry);
    return statSync(fullPath).isDirectory() ? listFiles(fullPath) : [fullPath];
  });
}
