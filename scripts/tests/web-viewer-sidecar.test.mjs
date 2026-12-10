// The separately released viewer must keep the isolation of the runtime inside WABP.
// Compose renders both files; no Docker daemon is needed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../..', import.meta.url).pathname;
const digest = 'registry.invalid/wabp-web-viewer@sha256:' + 'a'.repeat(64);
function render(args, env = {}) {
  return JSON.parse(execFileSync('docker', ['compose', ...args, 'config', '--format', 'json'],
    { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }));
}
const sidecar = render(['-f', 'ops/web-viewer/compose.yaml'], { WEB_VIEWER_IMAGE: digest, WEB_VIEWER_REVISION: 'test-1' });
const viewer = sidecar.services['web-viewer'];
const read = (file) => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');

test('the sidecar keeps the isolation of the runtime inside WABP', () => {
  // The production viewer shares the camera, as the runtime does with the camera overlay.
  const core = render(['-f', 'docker-compose.yml', '-f', 'docker-compose.camera.yml', '--profile', 'whatsapp-web-runtime']).services['whatsapp-web-runtime'];
  for (const key of ['hostname', 'user', 'read_only', 'cap_drop', 'group_add', 'devices', 'mem_limit', 'memswap_limit', 'cpus', 'shm_size', 'tmpfs']) {
    assert.deepEqual(viewer[key], core[key], key);
  }
  assert.deepEqual(viewer.healthcheck, core.healthcheck);
  const mounts = (service) => service.volumes.map(({ type, source, target }) => ({ type, source, target }));
  assert.deepEqual(mounts(viewer), mounts(core));
  assert.ok(core.security_opt.every((option) => viewer.security_opt.includes(option)));
});

test('the host security overlay is part of the compose file', () => {
  assert.equal(viewer.cgroup_parent, 'topomare-wabp.slice');
  assert.equal(viewer.oom_score_adj, -900);
  assert.deepEqual(viewer.security_opt, ['apparmor=topomare-wabp', 'no-new-privileges:true']);
  assert.ok(!viewer.privileged && !viewer.ports && !viewer.cap_add && !viewer.build);
});

test('it attaches to existing volumes and network and creates none', () => {
  const names = Object.values({ ...sidecar.volumes, ...sidecar.networks }).map((item) => [item.name, item.external]);
  assert.deepEqual(names.sort(), [
    ['topomare-wabp-operator-console-whatsapp-web-v1', true], ['topomare-wabp-whatsapp-auth-v1', true],
    ['wabp-companion-viewers-v1', true], ['whatsapp-bot-platform_default', true], ['whatsapp-bot-platform_whatsapp-web-ipc', true]
  ]);
});

test('it runs one exact image and identifies its revision', () => {
  assert.equal(viewer.image, digest);
  assert.equal(viewer.pull_policy, 'never');
  assert.equal(viewer.environment.WABP_WEB_VIEWER_REVISION, 'test-1');
  for (const missing of [{ WEB_VIEWER_IMAGE: digest }, { WEB_VIEWER_REVISION: 'test-1' }]) {
    assert.throws(() => render(['-f', 'ops/web-viewer/compose.yaml'], missing));
  }
});

test('a stop leaves Chromium time to save its settings', () => {
  const closeGrace = Number(/closeGraceMs = (\d+)/.exec(read('scripts/whatsapp-web-runtime/server.mjs'))[1]) / 1000;
  assert.ok(Number.parseInt(viewer.stop_grace_period, 10) >= closeGrace + 10);
});

test('the image installs every package the runtime inside WABP uses; versions may differ', () => {
  const names = (file) => new Set([...read(file).matchAll(/^ {4}([a-z0-9.+-]+)=\S+/gm)].map((match) => match[1]));
  // Core also needs these, for backups, media conversion and its own memory use.
  const coreOnly = ['ffmpeg', 'libjemalloc2', 'redis-tools'];
  const viewerNames = names('ops/web-viewer/Dockerfile');
  assert.deepEqual([...names('Dockerfile')].filter((name) => !viewerNames.has(name)).sort(), coreOnly);
});
