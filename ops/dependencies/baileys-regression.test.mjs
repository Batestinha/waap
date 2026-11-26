import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const libraryRoot = dirname(require.resolve('@whiskeysockets/baileys'));
const socketSource = await readFile(join(libraryRoot, 'Socket/socket.js'), 'utf8');
const start = socketSource.indexOf('const requestPairingCode =');
const end = socketSource.indexOf('async function generatePairingKey', start);
assert(start >= 0 && end > start, 'Review the pairing regression harness when upstream changes this function boundary');
const pairingSource = socketSource.slice(start, end);

const acknowledgement = {
  tag: 'iq', attrs: { type: 'result' }, content: [{
    tag: 'link_code_companion_reg', attrs: {}, content: [{
      tag: 'link_code_pairing_ref', attrs: {}, content: Buffer.from('test-pairing-reference')
    }]
  }]
};

// Execute the installed library function, without opening a WhatsApp connection.
// Network/crypto collaborators are controlled; the decision to await/validate an
// acknowledgement and the options handling are the actual package implementation.
function pairingHarness(response = async () => acknowledgement) {
  const calls = [];
  const context = {
    Buffer,
    authState: { creds: { noiseKey: { public: Buffer.alloc(32) } } },
    randomBytes: (length) => Buffer.alloc(length),
    bytesToCrockford: () => 'TEST1234',
    jidEncode: (phone, server) => `${phone}@${server}`,
    ev: { emit() {} },
    sendNode: async (node) => { calls.push({ method: 'sendNode', node }); },
    query: async (node, timeout) => {
      calls.push({ method: 'query', node, timeout });
      return response();
    },
    S_WHATSAPP_NET: 's.whatsapp.net',
    generateMessageTag: () => 'test-message',
    generatePairingKey: async () => Buffer.alloc(80),
    getCompanionPlatformId: () => '1',
    browser: ['Test', 'Chrome', '1'],
    getBinaryNodeChild: (node, tag) => node?.content?.find((child) => child.tag === tag),
    getBinaryNodeChildString: (node, tag) => node?.content?.find((child) => child.tag === tag)?.content?.toString(),
    Boom: class extends Error {
      constructor(message, options) { super(message); this.output = options; }
    }
  };
  return {
    request: vm.runInNewContext(`${pairingSource}\nrequestPairingCode;`, context, { timeout: 1000 }),
    calls
  };
}

test('pairing code remains pending until WhatsApp acknowledges it', async () => {
  let acknowledge;
  const harness = pairingHarness(() => new Promise((resolve) => { acknowledge = resolve; }));
  let settled = false;
  const request = harness.request('15555550100').finally(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  const returnedEarly = settled;
  acknowledge?.(acknowledgement);
  assert.equal(await request, 'TEST1234');
  assert.equal(returnedEarly, false);
  assert.equal(harness.calls[0].method, 'query');
});

for (const failure of ['server rejected request (429)', 'server response timed out']) {
  test(`pairing code is not accepted when ${failure}`, async () => {
    const harness = pairingHarness(async () => { throw new Error(failure); });
    await assert.rejects(harness.request('15555550100'), { message: failure });
  });
}

test('an IQ result without a pairing reference is rejected', async () => {
  const harness = pairingHarness(async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }));
  await assert.rejects(harness.request('15555550100'), /pairing reference/);
});

test('an acknowledged pairing code succeeds', async () => {
  assert.equal(await pairingHarness().request('15555550100'), 'TEST1234');
});

test('WABP notification and timeout options reach the pairing query', async () => {
  const harness = pairingHarness();
  assert.equal(await harness.request('15555550100', { showNotification: false, timeoutMs: 5000 }), 'TEST1234');
  assert.equal(harness.calls[0].timeout, 5000);
  assert.equal(harness.calls[0].node.content[0].attrs.should_show_push_notification, 'false');
});

test('upstream custom pairing codes remain supported and validated', async () => {
  assert.equal(await pairingHarness().request('15555550100', 'ABCD1234'), 'ABCD1234');
  await assert.rejects(pairingHarness().request('15555550100', 'short'), /exactly 8 chars/);
});

test('passkey notifications preserve the unsupported-challenge boundary', async () => {
  const { validateLinkCodeCompanionReg } = await import(join(libraryRoot, 'Socket/pairing/pairing-notification.js'));
  const result = validateLinkCodeCompanionReg({
    tag: 'notification', attrs: { type: 'link_code_companion_reg' }, content: [{
      tag: 'link_code_companion_reg', attrs: { stage: 'companion_finish' }, content: []
    }]
  });
  assert.equal(result.supported, false);
});

test('version resolution keeps a newer cached version when upstream returns an older one', async () => {
  const { resolveWAVersion } = await import('@whiskeysockets/baileys');
  assert.equal(typeof resolveWAVersion, 'function');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('client_revision: 100');
  try {
    const result = await resolveWAVersion({ cache: { get: async () => ({ version: [2, 3000, 200], fetchedAt: 1 }) } });
    assert.deepEqual(result.version, [2, 3000, 200]);
    assert.equal(result.source, 'cached-whatsapp-web');
    assert.equal(result.stale, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('version resolution uses an explicit version without accessing the network', async t => {
  const { resolveWAVersion } = await import('@whiskeysockets/baileys');
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected fetch'); });
  const version = [2, 3000, 200];
  const result = await resolveWAVersion({ version });
  assert.deepEqual(result.version, version);
  assert.equal(result.source, 'explicit');
  assert.equal(result.stale, false);
  assert.equal(fetch.mock.callCount(), 0);
});

test('version resolution stores a fresh revision and its timestamp', async t => {
  const { resolveWAVersion } = await import('@whiskeysockets/baileys');
  t.mock.method(globalThis, 'fetch', async () => new Response('"client_revision": "300"'));
  const writes = [];
  const result = await resolveWAVersion({ cache: {
    get: async () => [2, 3000, 200],
    set: async (...args) => { writes.push(args); }
  }, now: () => 42 });
  assert.deepEqual(writes, [['wa-web-version', { version: [2, 3000, 300], fetchedAt: 42 }]]);
  assert.deepEqual(result.version, [2, 3000, 300]);
  assert.equal(result.stale, false);
});

test('version resolution falls back to cache or a bundled version after a timeout', { timeout: 2000 }, async t => {
  const { resolveWAVersion } = await import('@whiskeysockets/baileys');
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(Error('fixture timeout')), { once: true });
  }));
  const cached = await resolveWAVersion({ timeoutMs: 5, cache: { get: async () => [2, 3000, 250] } });
  assert.deepEqual(cached.version, [2, 3000, 250]);
  assert.equal(cached.source, 'cached-whatsapp-web');
  assert.equal(cached.stale, true);
  const bundled = await resolveWAVersion({ timeoutMs: 5 });
  assert.equal(bundled.source, 'bundled');
  assert.equal(bundled.stale, true);
  assert.equal(bundled.version.length, 3);
});

test('version resolution reads upstream defaults independently of line position', async t => {
  const { fetchLatestBaileysVersion } = await import('@whiskeysockets/baileys');
  t.mock.method(globalThis, 'fetch', async () => new Response('export const version: number[] = [2, 3000, 123];'));
  const result = await fetchLatestBaileysVersion();
  assert.equal(result.isLatest, true);
  assert.deepEqual(result.version, [2, 3000, 123]);
});
