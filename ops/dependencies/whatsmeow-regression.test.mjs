import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// These binaries are compiled from the same sources as the shipped daemon.
// Its source-relative testdata is already in the runtime image.
for (const [binary, directory] of [['daemon', 'daemon'], ['vendor', 'third_party/whatsmeow']]) {
  test('installed whatsmeow ' + binary + ' contracts', () => {
    execFileSync('/usr/local/lib/wabp-compatibility/' + binary + '.test',
      ['-test.parallel=1', '-test.timeout=55s'], {
        cwd: 'src/platform/transport/whatsmeow/internal/' + directory,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GOMAXPROCS: '2' },
        timeout: 58_000, stdio: 'inherit'
      });
  });
}

test('installed operator and router use the native group settings', () => {
  const require = createRequire(import.meta.url);
  const { nativeControlById } = require('../../dist/src/platform/whatsappControls/nativeControls.js');
  const { WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES, WEB_FEATURE_TRANSPORT_METHOD_NAMES } =
    require('../../dist/src/platform/transport/capabilities.js');

  for (const [controlId, method] of [
    ['group.sendForAdminReview', 'setGroupReportToAdminMode'],
    ['community.groupCreatePermission', 'setCommunityGroupCreateEveryoneAllowed'],
    ['community.memberAddPermission', 'setCommunityMemberAddEveryoneAllowed']
  ]) {
    const control = nativeControlById(controlId);
    assert.ok(control?.runtimeActionId, controlId);
    assert.equal(control.privateProbeId, undefined, controlId);
    assert.ok(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES.includes(method), method);
    assert.ok(!WEB_FEATURE_TRANSPORT_METHOD_NAMES.includes(method), method);
  }
});
