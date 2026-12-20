import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPackageBuild, assertSupportedBuild } from '../src/platform/pluginRuntime/manager/pluginSdkFloor';
import upgrades from '../src/platform/pluginRuntime/manager/upgradeVersions.json';

const weather = { pluginId: 'official.weather', version: upgrades['official.weather'], sdkVersion: '0.4.0', coreApiRange: '^0.4.0' };

test('all official packages give the operator a specific upgrade target before loading', () => {
  for (const [pluginId, version] of Object.entries(upgrades)) {
    for (const sdkVersion of [undefined, '0.3.115', '0.3.116', '0.3.117', '0.4.0-rc', 'invalid']) {
      assert.throws(() => assertSupportedBuild({ ...weather, pluginId, version: '0.0.1', sdkVersion }),
        (error: Error) => error.message.includes(pluginId) && error.message.includes('Upgrade to ' + version));
    }
    assert.doesNotThrow(() => assertSupportedBuild({ ...weather, pluginId, version }));
  }
  assert.throws(() => assertSupportedBuild({ ...weather, version: '0.11.0' }), /outdated plugin/);
  assert.throws(() => assertSupportedBuild({ ...weather, coreApiRange: '0.3.105' }), /incompatible Core API/);
});

test('load checks read on-disk SDK and provenance without executing any plugin entrypoint', async t => {
  const root = await mkdtemp(join(tmpdir(), 'waap-sdk-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sdk = join(root, 'node_modules/@waaps/plugin-sdk');
  await mkdir(sdk, { recursive: true });
  const put = (path: string, value: unknown) => writeFile(join(root, path), JSON.stringify(value));
  await put('wa-plugin.json', { ...weather, entrypoint: 'must-not-execute.js' });
  await put('provenance.json', { sdk: { version: weather.sdkVersion, sha256: 'a'.repeat(64) } });
  const version = (version: string) => put('node_modules/@waaps/plugin-sdk/package.json', { name: '@waaps/plugin-sdk', version });
  await assert.rejects(assertPackageBuild(weather, root), /build evidence/);
  await version('0.3.115');
  await assert.rejects(assertPackageBuild(weather, root), /build evidence/);
  await version(weather.sdkVersion);
  await assertPackageBuild(weather, root);
  await put('provenance.json', { sdk: { version: '0.3.115', sha256: 'a'.repeat(64) } });
  await assert.rejects(assertPackageBuild(weather, root), /build evidence/);
});
