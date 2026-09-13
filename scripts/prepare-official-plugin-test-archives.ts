import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PluginPackageSourceService, type PreparedPluginPackage } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { pluginRegistryIndexSchema } from '../src/platform/pluginRuntime/manager/pluginRegistryIndex';
import { WABS_OFFICIAL_PUBLISHER } from '../src/platform/pluginRuntime/manager/wabsOfficialRegistry';
import { verifyEd25519ChecksumSignature } from '../src/platform/pluginRuntime/manager/pluginTrust';

async function main() {
  const root = path.resolve('.cache/official-plugin-tests');
  const registry = pluginRegistryIndexSchema.parse(JSON.parse(await readFile(path.join(root, 'index.json'), 'utf8')));
  const lock = JSON.parse(await readFile('tests/fixtures/official-plugins.lock.json', 'utf8')) as {
    plugins: Array<{ pluginId: string; version: string }>;
  };
  const archives = path.join(root, 'archives');
  await mkdir(archives, { recursive: true });
  const packages: PreparedPluginPackage[] = [];
  for (const item of lock.plugins) {
    const entry = registry.plugins.find(plugin => plugin.pluginId === item.pluginId)!;
    const version = entry.versions.find(version => version.version === item.version)!;
    assert.ok(version?.checksumSha256 && version.signature && version.source.kind === 'signed_bundle');
    assert.ok(verifyEd25519ChecksumSignature({ checksumSha256: version.checksumSha256,
      signatureBase64: version.signature.signature, keyId: version.signature.keyId,
      trustedKeys: [WABS_OFFICIAL_PUBLISHER] }).official);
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
    const source = new PluginPackageSourceService({ installDir: path.join(root, 'packages'), requireVerifiedSignature: true,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false, trustedPublicKeys: [WABS_OFFICIAL_PUBLISHER] },
      fetchImpl: async () => new Response(verifiedBytes) });
    const prepared = await source.prepare({ source: { kind: 'signed_bundle', uri: version.source.uri,
      checksumSha256: version.checksumSha256, signature: version.signature } });
    assert.equal(prepared.packageManifest.pluginId, item.pluginId);
    assert.equal(prepared.packageManifest.version, item.version);
    assert.equal(prepared.trustLevel, 'OFFICIAL');
    packages.push(prepared);
    console.log(`Verified test archive ${item.pluginId} ${item.version}`);
  }
  await writeFile(path.join(root, 'installed-packages.json'), JSON.stringify(packages, null, 2)+'\n');
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Fixture archive preparation failed'); process.exitCode = 1; });
