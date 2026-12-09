import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

test('the installed transport routes every former Web and Baileys operation to whatsmeow', () => {
  const { ACTIVE_WEB_PRIVATE_PROBES } = require('../../dist/src/platform/transport/privateProbes');
  const {
    WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES,
    WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES
  } = require('../../dist/src/platform/transport/capabilities');
  const { transportProviderMetadata } = require('../../dist/src/platform/transport/providerRegistry');
  // No transport operation depends on a WhatsApp Web internal: the monitor watches no private probe.
  assert.deepEqual(ACTIVE_WEB_PRIVATE_PROBES.map(probe => probe.id), []);
  // One method list: Baileys was removed on 12-09, after whatsmeow took over its operations.
  assert.deepEqual(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES, WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES);
  for (const method of [
    'sendGroupHistoryBundle', 'canSendGroupHistoryBundle', 'addParticipantsWithHistory', 'linkCommunityGroup',
    'unlinkCommunityGroup', 'createCommunitySubgroupCandidate', 'getBusinessCatalog',
    'operateChat', 'operateContact', 'canRenderNativeCarousel', 'sendNativeWebMessage', 'sendScheduledEvent'
  ]) {
    assert.ok(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES.includes(method), method);
  }
  assert.equal(transportProviderMetadata('baileys'), undefined);
  const web = transportProviderMetadata('web');
  assert.equal(web?.primaryEligible, false);
  assert.deepEqual(web?.capabilities, []);
});
