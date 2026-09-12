import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractBotPlugin, resolvePluginEntrypoint } from '../../../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { importPluginModule } from '../../../src/platform/pluginRuntime/manager/pluginModule';

describe('packaged plugin module formats', () => {
  it.each([
    ['plain CommonJS', 'index.cjs', "module.exports = { manifest: { pluginId: 'fixture.module' } };"],
    ['compiled CommonJS', 'index.cjs', "Object.defineProperty(exports, '__esModule', { value: true }); exports.default = { manifest: { pluginId: 'fixture.module' } };"],
    ['native ESM with top-level await', 'index.mjs', "await Promise.resolve(); export default { manifest: { pluginId: 'fixture.module' } };"],
    ['named ESM export', 'index.mjs', "export const plugin = { manifest: { pluginId: 'fixture.module' } };"],
  ])('loads %s from an escaped local path', async (_name, entrypoint, source) => {
    const root = await mkdtemp(path.join(tmpdir(), 'wabs module # % '));
    try {
      await writeFile(path.join(root, entrypoint), source);
      const target = await resolvePluginEntrypoint(root, entrypoint);
      const plugin = extractBotPlugin(await importPluginModule(target));
      expect(plugin.manifest.pluginId).toBe('fixture.module');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects wrappers without a plugin and paths outside the package', async () => {
    expect(() => extractBotPlugin({ default: { __esModule: true, default: {} } })).toThrow('must export a BotPlugin');
    await expect(resolvePluginEntrypoint(process.cwd(), '../outside.js')).rejects.toThrow('escapes package');
  });
});
