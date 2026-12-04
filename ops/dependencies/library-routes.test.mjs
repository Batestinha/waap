import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

test('the installed Web monitor and native history route match the compiled transport', () => {
  const { ACTIVE_WEB_PRIVATE_PROBES } = require('../../dist/src/platform/transport/privateProbes');
  const { BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES, WEB_FEATURE_TRANSPORT_METHOD_NAMES } = require('../../dist/src/platform/transport/capabilities');
  const { whatsappWebLibrary } = require('../../dist/src/platform/transport/whatsappWebLibrary');
  assert.deepEqual(ACTIVE_WEB_PRIVATE_PROBES.map(probe => probe.id), ['group.historyBundle.check']);
  assert.ok(BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES.includes('sendGroupHistoryBundle'));
  assert.ok(!WEB_FEATURE_TRANSPORT_METHOD_NAMES.includes('sendGroupHistoryBundle'));
  assert.equal(typeof whatsappWebLibrary.addParticipant, 'function');
  assert.ok(require.resolve('@wppconnect/wa-js'));
});
