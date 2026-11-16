import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PluginPackageSourceService, type PreparedPluginPackage } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { pluginRegistryIndexSchema, registryPluginVersionSchema } from '../src/platform/pluginRuntime/manager/pluginRegistryIndex';

async function main() {
  const root = path.resolve('.cache/official-plugin-tests');
  const lock = JSON.parse(await readFile('tests/fixtures/official-plugins.lock.json', 'utf8')) as {
    plugins: Array<{ pluginId: string; directory: string; version: string; buildFromSource?: boolean }>;
  };
  const registry = pluginRegistryIndexSchema.parse(JSON.parse(await readFile(path.join(root,
    lock.plugins.some(plugin => plugin.buildFromSource) ? 'registry-source.json' : 'index.json'), 'utf8')));
  const archives = path.join(root, 'archives');
  await mkdir(archives, { recursive: true });
  const packages: PreparedPluginPackage[] = [];
  for (const item of lock.plugins) {
    const entry = registry.plugins.find(plugin => plugin.pluginId === item.pluginId)!;
    if (item.buildFromSource) {
      // CI can exercise coordinated API changes before their immutable releases exist.
      // The caller already verified the exact Git commit, tree and dependency lock.
      const checkout = path.join(root, item.directory);
      const npmCli = process.env.npm_execpath;
      assert.ok(npmCli?.endsWith('npm-cli.js'), 'Run this script through npm run test:fixtures');
      execFileSync(process.execPath, [npmCli, 'run', 'build'], { cwd: checkout, stdio: 'pipe', timeout: 120_000 });
      const output = execFileSync(process.env.PYTHON ?? 'python3', ['scripts/package-release.py'], {
        cwd: checkout, encoding: 'utf8', timeout: 120_000
      });
      const built = JSON.parse(output.trim().split('\n').at(-1)!);
      const manifest = JSON.parse(await readFile(path.join(checkout, 'wa-plugin.json'), 'utf8'));
      assert.equal(manifest.pluginId, item.pluginId);
      assert.equal(manifest.version, item.version);
      assert.ok(!entry.versions.some(version => version.version === item.version), 'A published version must use its published archive');
      const bytes = await readFile(built.archive);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), built.sha256);
      entry.versions.push(registryPluginVersionSchema.parse({ ...manifest,
        source: { kind: 'archive', uri: `https://fixtures.invalid/${item.pluginId}/${item.version}.tgz` }, checksumSha256: built.sha256 }));
      await writeFile(path.join(archives, `${item.pluginId}-${item.version}.tgz`), bytes);
    }
    const version = entry.versions.find(version => version.version === item.version)!;
    assert.ok(version?.checksumSha256 && version.source.kind === 'archive');
    const archive = path.join(archives, `${item.pluginId}-${item.version}.tgz`);
    let bytes: Buffer | undefined;
    try { bytes = await readFile(archive); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!bytes) {
      const response = await fetch(version.source.uri, { signal: AbortSignal.timeout(60_000) });
      assert.equal(response.status, 200);
      const chunks: Uint8Array[] = []; let size = 0;
      for await (const chunk of response.body!) {
        size += chunk.length; assert.ok(size <= 50 * 1024 * 1024);
        chunks.push(chunk);
      }
      bytes = Buffer.concat(chunks);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), version.checksumSha256);
      await writeFile(archive, bytes, { flag: 'wx' });
    }
    assert.equal(createHash('sha256').update(bytes).digest('hex'), version.checksumSha256);
    const verifiedBytes = bytes;
    const source = new PluginPackageSourceService({ installDir: path.join(root, 'packages'), requireChecksum: true,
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
  await writeFile(path.join(root, 'index.json'), JSON.stringify(registry, null, 2)+'\n');
  await writeFile(path.join(root, 'installed-packages.json'), JSON.stringify(packages, null, 2)+'\n');
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Fixture archive preparation failed'); process.exitCode = 1; });
