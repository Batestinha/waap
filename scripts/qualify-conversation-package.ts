/** Offline qualification of an unpacked WAAPS index and its candidate archive. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function main() {
  const [, , indexPath, archivePath] = process.argv;
  assert(indexPath && archivePath, 'Pass index.json and an assistant release archive');
  Object.assign(process.env, { SECRET_ENCRYPTION_KEY: '0'.repeat(64), BOT_ENV_FILE: '/dev/null',
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1' });
  const { pluginRegistryIndexSchema } = await import('../src/platform/pluginRuntime/manager/pluginRegistryIndex');
  const { PluginPackageSourceService } = await import('../src/platform/pluginRuntime/manager/pluginPackageSource');
  const { satisfiesSemverRange } = await import('../src/platform/pluginRuntime/semver');
  const { assertRegistryRelationshipsMatchPackage } = await import('../src/platform/pluginRuntime/manager/pluginPackageManifest');
  const registry = pluginRegistryIndexSchema.parse(JSON.parse(await readFile(indexPath, 'utf8')));
  const entry = registry.plugins.find(item => item.pluginId === 'official.nl-assistant');
  const version = entry?.versions.find(item => item.version === '1.0.0');
  assert(version?.checksumSha256 && version.source.kind === 'archive');
  assert(!satisfiesSemverRange('0.3.99', version.coreApiRange),
    'WAAPS must block the archive on hosts that lack the conversation provider');
  const bytes = await readFile(archivePath);
  const dir = await mkdtemp(path.resolve('.cache/conversation-check-'));
  console.log('Qualification directory', dir);
  try {
    const policy = { allowLocalDev: false, allowUnverifiedLoad: false };
    const source = new PluginPackageSourceService({ installDir: dir, policy, requireChecksum: true,
      fetchImpl: async () => new Response(new Uint8Array(bytes)) });
    const prepared = await source.prepare({ source: { kind: 'archive', uri: version.source.uri, checksumSha256: version.checksumSha256 },
      registryVersion: version, trustLevel: 'VERIFIED' });
    assert.equal(prepared.packageManifest.pluginId, entry!.pluginId);
    assert.equal(prepared.packageManifest.version, version.version);
    assert.equal(prepared.packageManifest.coreApiRange, version.coreApiRange);
    assert.deepEqual(prepared.packageManifest.hostContracts, version.hostContracts);
    assertRegistryRelationshipsMatchPackage(version, prepared.packageManifest);
    const fixture = path.join(dir, 'prepared.json');
    await writeFile(fixture, JSON.stringify(prepared));
    execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'tests/conversationProvider.test.ts',
      'tests/pluginReleaseAdoption.test.ts', '--maxWorkers=1', '--minWorkers=1', '--testTimeout=30000'], {
      env: { ...process.env, WAAP_CONVERSATION_FIXTURE: fixture }, stdio: 'inherit', timeout: 240_000
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
