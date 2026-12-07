import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const releaseTools = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'ops', 'release');
const python = process.platform === 'win32' ? 'python' : 'python3';
const IMAGE = 'registry.example.test/wabp-application@sha256:' + 'a'.repeat(64);

/** image_manifest.running_release_bot: whether account-run `start` finds the bot already running this release. */
function runningReleaseBot(psOutput, expectedImage = IMAGE) {
  const script = 'import json, sys; sys.path.insert(0, sys.argv[1]); import image_manifest; '
    + 'print(json.dumps(image_manifest.running_release_bot(sys.argv[2], sys.argv[3])))';
  const result = spawnSync(python, ['-B', '-c', script, releaseTools, psOutput, expectedImage], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const bot = (fields = {}) => ({ Service: 'bot', State: 'running', Health: 'healthy', Image: IMAGE, ...fields });
const lines = (...entries) => entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';

test('start leaves a bot alone that already runs this release, healthy or still starting', () => {
  assert.equal(runningReleaseBot(lines(bot())), true);
  assert.equal(runningReleaseBot(JSON.stringify([bot()])), true);
  assert.equal(runningReleaseBot(lines(bot({ Health: 'starting' }))), true);
  assert.equal(runningReleaseBot(lines(bot({ Health: '' }))), true);
});

test('start still (re)creates a bot that is down, unhealthy, on another image, or in doubt', () => {
  assert.equal(runningReleaseBot(''), false);
  assert.equal(runningReleaseBot(lines(bot({ Health: 'unhealthy' }))), false);
  assert.equal(runningReleaseBot(lines(bot({ State: 'exited' }))), false);
  assert.equal(runningReleaseBot(lines(bot({ State: 'restarting' }))), false);
  assert.equal(runningReleaseBot(lines(bot({ Image: IMAGE.replace(/a{64}$/u, 'b'.repeat(64)) }))), false);
  assert.equal(runningReleaseBot(lines(bot(), bot())), false);
  assert.equal(runningReleaseBot(lines(bot({ Service: 'worker' }))), false);
  assert.equal(runningReleaseBot('not json'), false);
  assert.equal(runningReleaseBot(lines(bot()), ''), false);
});
