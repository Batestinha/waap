import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import lock from '../tests/fixtures/member-service-releases.lock.json';
import { validatePluginManifest } from '../packages/plugin-sdk/src/manifest';
import { PluginPackageSourceService } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { pluginRegistryIndexSchema } from '../src/platform/pluginRuntime/manager/pluginRegistryIndex';
import { assertRuntimeManifestMatchesPackage, extractBotPlugin, resolvePluginEntrypoint } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { importPluginModule } from '../src/platform/pluginRuntime/manager/pluginModule';

async function main() {
  const { values } = parseArgs({ options: { index: { type: 'string' }, archives: { type: 'string' } } });
  const registryUrl = `https://raw.githubusercontent.com/Batestinha/waaps/${lock.registry.commit}/index.json`;
  const registryBytes = values.index ? await readFile(values.index) : await downloadIndex(registryUrl);
  assert.equal(createHash('sha256').update(registryBytes).digest('hex'), lock.registry.sha256);
  const registry = pluginRegistryIndexSchema.parse(JSON.parse(registryBytes.toString()));
  const root = await mkdtemp(path.join(tmpdir(), 'wabp-member-packages-'));
  try {
    for (const pin of lock.plugins) {
      const release = registry.plugins.find(p => p.pluginId === pin.pluginId)?.versions.find(v => v.version === pin.version);
      assert.ok(release?.source.kind === 'archive' && release.memberSubscriptions, pin.pluginId);
      assert.equal(release.checksumSha256, pin.checksumSha256);
      const local = values.archives && path.join(values.archives, `${pin.pluginId}-${pin.version}.tgz`);
      const packages = new PluginPackageSourceService({ installDir: root, requireChecksum: true,
        policy: { allowLocalDev: false, allowUnverifiedLoad: false },
        ...(local ? { fetchImpl: async () => new Response(new Uint8Array(await readFile(local))) } : {}) });
      const prepared = await packages.prepare({ source: { kind: 'archive', uri: release.source.uri,
        checksumSha256: pin.checksumSha256 }, registryVersion: release });
      assert.equal(prepared.packageManifest.pluginId, pin.pluginId);
      assert.equal(prepared.packageManifest.version, pin.version);
      const entrypoint = await resolvePluginEntrypoint(prepared.packageDir, prepared.packageManifest.entrypoint);
      const plugin = extractBotPlugin(await importPluginModule(entrypoint));
      validatePluginManifest(plugin.manifest);
      assertRuntimeManifestMatchesPackage(plugin.manifest, prepared.packageManifest);
      console.log(`Verified ${pin.pluginId}@${pin.version}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
async function downloadIndex(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Registry returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}
main().catch(error => { console.error(error); process.exitCode = 1; });
