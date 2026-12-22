import { describe, expect, it } from 'vitest';
import { nlAssistantPlugin } from '../.cache/official-plugin-tests/legacy-assistant';
import { BUNDLED_OFFICIAL_PLUGINS } from '../src/plugins/official';
import { pluginIdentityProblem, validatePluginManifest } from '../src/platform/pluginRuntime/manifest';
import { registryPluginSchema } from '../src/platform/pluginRuntime/manager/pluginRegistryIndex';

describe('plugins declare their own title and author', () => {
  it('keeps plugins external and validates the historical assistant identity', () => {
    expect(BUNDLED_OFFICIAL_PLUGINS).toEqual([]);
    expect([nlAssistantPlugin].map(plugin => [plugin.manifest.pluginId, plugin.manifest.name, plugin.manifest.author?.name])).toEqual([
      ['official.nl-assistant', 'AI Assistant', 'Batestinha']
    ]);
    for (const plugin of [nlAssistantPlugin]) {
      expect(pluginIdentityProblem(plugin.manifest.pluginId, plugin.manifest)).toBeUndefined();
    }
  });

  it('validates a runtime manifest that declares part of its identity', () => {
    const plugin = nlAssistantPlugin;
    const { author: _author, ...withoutAuthor } = plugin!.manifest;
    expect(() => validatePluginManifest(withoutAuthor)).toThrow('Plugin author is required');
    expect(() => validatePluginManifest({ ...plugin!.manifest, name: plugin!.manifest.pluginId })).toThrow('not a plugin ID');
    const { name: _name, author: _ignored, ...undeclared } = plugin!.manifest;
    // Packaged plugins built before the rule declare identity only in wa-plugin.json.
    expect(() => validatePluginManifest(undeclared)).not.toThrow();
  });

  it('rejects registry entries that do not republish the declared title and author', () => {
    const entry = {
      pluginId: 'vendor.plugin',
      name: 'Vendor Plugin',
      description: 'Does vendor things.',
      author: { name: 'Vendor Maintainers', url: 'https://github.com/vendor' },
      trust: 'verified',
      versions: [{
        version: '1.0.0',
        coreApiRange: '>=0.1.0',
        source: { kind: 'archive', uri: 'https://example.com/plugin.tgz' },
        checksumSha256: 'a'.repeat(64),
        cancellation: { workflows: [] }
      }]
    };
    expect(registryPluginSchema.parse(entry).author).toEqual(entry.author);
    const { author: _author, ...withoutAuthor } = entry;
    expect(() => registryPluginSchema.parse(withoutAuthor)).toThrow();
    expect(() => registryPluginSchema.parse({ ...entry, name: 'vendor.plugin' })).toThrow('not a plugin ID');
    expect(() => registryPluginSchema.parse({ ...entry, author: { name: 'Vendor', url: 'http://vendor.example' } })).toThrow('https://');
  });
});
