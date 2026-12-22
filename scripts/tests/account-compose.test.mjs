import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const image = `registry.example.test/wabp@sha256:${'a'.repeat(64)}`;
const env = {
  PATH: process.env.PATH,
  WABP_APPLICATION_IMAGE: image,
  WABP_OPERATOR_CONSOLE_IMAGE: image,
  WABP_COORDINATED_RELEASE_DIGEST: 'b'.repeat(64),
  WABP_BROKER_DATABASE_PORT: '35432',
  ACCOUNT_RUNTIME_HOST_PORT: '3221',
  PIWIGO_WABP_CONFIG_GID: '62100',
  PIWIGO_WABP_CONFIG_DIR: '/tmp/wabp-compose-test-gallery',
  PIWIGO_WABP_NETWORK: 'wabp-integration',
  TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: 'test-owner',
  TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: 'https://example.test/session'
};
const sender = {
  TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '62101',
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE: '/tmp/wabp-compose-test-bearer',
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE: '/tmp/wabp-compose-test-fingerprint',
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE: '/tmp/wabp-compose-test-receipt',
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/wabp-topomare-mfa/bearer-token',
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '/run/wabp-topomare-mfa/fingerprint-key',
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json'
};
function render(enabled, overrides = {}) {
  const files = ['docker-compose.yml', 'docker-compose.production.yml', 'docker-compose.external-infra.yml'];
  if (enabled) files.push('docker-compose.topomare-mfa.yml');
  const result = spawnSync('docker', ['compose', ...files.flatMap(file => ['-f', file]),
    '--env-file', '/dev/null', '--project-name', 'wabp-compose-contract',
    '--profile', 'tools', '--profile', 'account-runtime', '--profile', 'worker', 'config', '--format', 'json'], {
    cwd: repo, env: { ...env, ...(enabled ? sender : {}), ...overrides }, encoding: 'utf8', timeout: 15_000
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout).services;
}

test('an ordinary account renders without MFA credentials, files, or group', () => {
  const services = render(false);
  for (const service of Object.values(services)) {
    assert.ok(!Object.keys(service.environment ?? {}).some(key => key.startsWith('TOPOMARE_MFA_WHATSAPP_')));
    assert.ok(!(service.volumes ?? []).some(volume => volume.target.startsWith('/run/wabp-topomare-mfa/')));
    assert.ok(!(service.group_add ?? []).map(String).includes(sender.TOPOMARE_MFA_WHATSAPP_CONFIG_GID));
  }
  assert.ok(services.bot.group_add.map(String).includes(env.PIWIGO_WABP_CONFIG_GID));
});

test('the MFA overlay grants the exact three receiver files and group only to its bot', () => {
  const services = render(true);
  const mounts = services.bot.volumes.filter(volume => volume.target.startsWith('/run/wabp-topomare-mfa/'));
  assert.equal(mounts.length, 3);
  for (const mount of mounts) {
    assert.equal(mount.type, 'bind');
    assert.equal(mount.read_only, true);
    assert.notEqual(mount.bind?.create_host_path, true);
    assert.ok(Object.values(sender).includes(mount.source));
  }
  assert.ok(services.bot.group_add.map(String).includes(sender.TOPOMARE_MFA_WHATSAPP_CONFIG_GID));
  for (const [name, service] of Object.entries(services)) {
    if (name === 'bot') continue;
    assert.ok(!Object.keys(service.environment ?? {}).some(key => key.startsWith('TOPOMARE_MFA_WHATSAPP_')));
    assert.ok(!(service.volumes ?? []).some(volume => volume.target.startsWith('/run/wabp-topomare-mfa/')));
  }
});

test('plugin workers require an explicit opt-in on both account runtime profiles', () => {
  for (const [mfa, setting] of [[false, undefined], [false, '1'], [true, '1'], [true, '0']]) {
    const services = render(mfa, setting === undefined ? {} : { PLUGIN_RUNTIME_WORKERS: setting });
    for (const name of ['bot', 'worker']) {
      assert.equal(services[name].environment.PLUGIN_RUNTIME_WORKERS, setting ?? '0', name);
    }
    assert.equal(services['operator-console'].environment.PLUGIN_RUNTIME_WORKERS, undefined);
  }
});
