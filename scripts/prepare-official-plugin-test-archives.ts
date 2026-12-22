import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PluginPackageSourceService, type PreparedPluginPackage } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { pluginRegistryIndexSchema } from '../src/platform/pluginRuntime/manager/pluginRegistryIndex';
import { historicalListing } from '../src/platform/pluginRuntime/manager/historicalListing';
import { pluginPackageManifestSchema, readManifestDocument } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';

// These pinned archives exercise migrations from older SDKs. Validate their
// metadata after decoding old names, retaining the original SDK, bytes and hash.
class FixtureSource extends PluginPackageSourceService {
  protected override async readArchiveManifest(packageRoot: string) {
    return pluginPackageManifestSchema.parse(historicalListing(await readManifestDocument(packageRoot)));
  }
}

async function main() {
  const root = path.resolve('.cache/official-plugin-tests');
  const registry = pluginRegistryIndexSchema.parse(JSON.parse(await readFile(path.join(root, 'index.json'), 'utf8')));
  const lock = JSON.parse(await readFile('tests/fixtures/official-plugins.lock.json', 'utf8')) as {
    plugins: Array<{ pluginId: string; version: string; sourceOnly?: boolean }>;
  };
  const archives = path.join(root, 'archives');
  await mkdir(archives, { recursive: true });
  const packages: PreparedPluginPackage[] = [];
  for (const item of lock.plugins.filter(plugin => !plugin.sourceOnly)) {
    const entry = registry.plugins.find(plugin => plugin.pluginId === item.pluginId)!;
    const version = entry.versions.find(version => version.version === item.version)!;
    assert.ok(version?.checksumSha256 && version.source.kind === 'archive');
    const archive = path.join(archives, `${item.pluginId}-${item.version}.tgz`);
    let bytes: Buffer | undefined;
    try { bytes = await readFile(archive); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!bytes && process.env.WAAP_TEST_FIXTURE_CACHE) {
      bytes = await readFile(path.join(process.env.WAAP_TEST_FIXTURE_CACHE, 'archives', path.basename(archive)));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), version.checksumSha256);
      await writeFile(archive, bytes, { flag: 'wx' });
    }
    if (!bytes) {
      // Old registry URLs point to renamed, now private repositories. Locate
      // the original immutable asset through GitHub CLI using the caller's login.
      assert.notEqual(process.env.npm_config_offline, 'true', 'Missing offline archive: ' + item.pluginId);
      assert.match(item.pluginId, /^official\.[a-z]+(?:-[a-z]+)*$/u);
      assert.match(item.version, /^\d+\.\d+\.\d+$/u);
      const repository = 'Batestinha/waap-plugin-' + item.pluginId.slice('official.'.length);
      bytes = execFileSync('gh', ['release', 'download', 'v' + item.version, '--repo', repository,
        '--pattern', path.basename(archive), '--output', '-'], {
        maxBuffer: 50 * 1024 * 1024, timeout: 120_000, stdio: ['ignore', 'pipe', 'inherit']
      });
      assert.equal(createHash('sha256').update(bytes).digest('hex'), version.checksumSha256);
      await writeFile(archive, bytes, { flag: 'wx' });
    }
    assert.equal(createHash('sha256').update(bytes).digest('hex'), version.checksumSha256);
    const verifiedBytes = bytes;
    const source = new FixtureSource({ installDir: path.join(root, 'packages'), requireChecksum: true,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false },
      fetchImpl: async () => new Response(verifiedBytes) });
    const prepared = await source.prepare({ source: { kind: 'archive', uri: version.source.uri,
      checksumSha256: version.checksumSha256 } });
    assert.equal(prepared.packageManifest.pluginId, item.pluginId);
    assert.equal(prepared.packageManifest.version, item.version);
    assert.equal(prepared.trustLevel, 'VERIFIED');
    packages.push(prepared);
    console.log(`Verified test archive ${item.pluginId} ${item.version}`);
  }
  // Some worktrees share read-only fixture inputs through symlinks. Publish
  // this checkout's decoded index without writing through an existing link.
  const staging = path.join(root, 'installed-packages-' + randomUUID() + '.json');
  try {
    await writeFile(staging, JSON.stringify(packages, null, 2)+'\n', { flag: 'wx' });
    await rename(staging, path.join(root, 'installed-packages.json'));
  } finally {
    await rm(staging, { force: true });
  }
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Fixture archive preparation failed'); process.exitCode = 1; });
