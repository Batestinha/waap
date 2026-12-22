import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { it, expect } from 'vitest';
import * as examples from '../examples/bot-plugins/examples';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { writeSdkEvidence, cleanupDir, createArchiveFromDirectory, createPluginDb, makeTempDir } from './pluginLifecycleTestUtils';

it.each(Object.entries(examples))('installs and reloads the %s example as an independent archive', async (name, example) => {
  const root = makeTempDir();
  try {
    const source = path.join(root, 'package');
    mkdirSync(source);
    const { manifest } = example;
    writeFileSync(path.join(source, 'wa-plugin.json'), JSON.stringify({
      ...manifest, configSchema: undefined, schemaVersion: 3, description: manifest.name, entrypoint: 'index.js'
    }));
    writeSdkEvidence(source, manifest.sdkVersion);
    buildSync({
      stdin: { contents: `import { ${name} } from './examples/bot-plugins/examples'; module.exports = ${name};`, resolveDir: process.cwd() },
      bundle: true, platform: 'node', format: 'cjs', outfile: path.join(source, 'index.js')
    });
    const archive = createArchiveFromDirectory(source, path.join(root, 'example.tgz'));
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir: path.join(root, 'installed'), allowSideload: true
    });
    await expect(manager.installSource('archive', archive, 'VERIFIED')).resolves.toMatchObject({
      pluginId: manifest.pluginId, version: manifest.version, trustLevel: 'VERIFIED'
    });
    expect(store.pluginInstances).toHaveLength(0);
    const loader = new PluginRuntimeLoader({ policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
    const row = store.pluginInstallations[0] as Parameters<typeof loader.loadInstallation>[0];
    const record = await loader.loadInstallation(row);
    expect(record?.plugin.onExecution).toBeTypeOf('function');
    expect(record?.plugin.manifest.execution).toEqual(manifest.execution);
  } finally {
    cleanupDir(root);
  }
});
