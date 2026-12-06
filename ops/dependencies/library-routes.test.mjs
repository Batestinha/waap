import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

test('the installed transport routes every former Web operation to a socket provider', () => {
  const { ACTIVE_WEB_PRIVATE_PROBES } = require('../../dist/src/platform/transport/privateProbes');
  const {
    BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES,
    WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES
  } = require('../../dist/src/platform/transport/capabilities');
  const { transportProviderMetadata } = require('../../dist/src/platform/transport/providerRegistry');
  // No transport operation depends on a WhatsApp Web internal: the monitor watches no private probe.
  assert.deepEqual(ACTIVE_WEB_PRIVATE_PROBES.map(probe => probe.id), []);
  for (const method of ['sendGroupHistoryBundle', 'canSendGroupHistoryBundle', 'addParticipantsWithHistory']) {
    assert.ok(BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES.includes(method), method);
  }
  for (const method of ['operateChat', 'operateContact', 'canRenderNativeCarousel', 'sendNativeWebMessage', 'sendScheduledEvent']) {
    assert.ok(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES.includes(method), method);
  }
  const web = transportProviderMetadata('web');
  assert.equal(web?.primaryEligible, false);
  assert.deepEqual(web?.capabilities, []);
});
