import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const root = process.env.WABP_WEB_TEST_PACKAGE_ROOT ?? dirname(require.resolve('whatsapp-web.js/package.json'));
const Base = require(join(root, 'src/structures/Base.js'));
const utilsSource = readFileSync(join(root, 'src/util/Injected/Utils.js'), 'utf8');

// Exercise the installed dependency's page functions with controlled WhatsApp
// models. No browser, account, network connection, or message send is involved.
function pageHarness(modules) {
  const window = { require(name) {
    assert(name in modules, `Unexpected WhatsApp module: ${name}`);
    return modules[name];
  } };
  const context = vm.createContext({ window, exports: {} });
  vm.runInContext(utilsSource, context, { timeout: 1000 });
  context.exports.LoadUtils();
  return window.WWebJS;
}

for (const field of ['_serialized', '$1']) {
  test(`Node message identifiers preserve ${field}`, () => {
    const id = { fromMe: true, remote: 'fixture@g.us', id: 'TEST', [field]: 'true_fixture@g.us_TEST' };
    assert.equal(Base._normalizeId(id)._serialized, 'true_fixture@g.us_TEST');
    assert.equal(id[field], 'true_fixture@g.us_TEST');
  });

  test(`chat inspection resolves the last message using ${field}`, async () => {
    const expected = 'true_fixture@g.us_TEST';
    const lookups = [];
    const message = { body: 'fixture', serialize: () => ({ id: { remote: 'fixture@g.us', [field]: expected } }) };
    const api = pageHarness({
      WAWebCollections: { Msg: {
        get(id) { lookups.push(id); assert.equal(id, expected); return undefined; },
        async getMessagesById(ids) { assert.deepEqual(Array.from(ids), [expected]); return { messages: [message] }; }
      } },
      WALinkify: { findLinks: () => [] }
    });
    const chat = { serialize: () => ({ msgs: [{}] }), lastReceivedKey: { [field]: expected }, mute: { expiration: 0 } };
    const model = await api.getChatModel(chat);
    assert.equal(model.lastMessage.id._serialized, expected);
    assert.deepEqual(lookups, [expected]);
    assert.equal('msgs' in model, false);
  });
}

test('unknown last-message keys never reach IndexedDB as undefined', async () => {
  const api = pageHarness({});
  const model = await api.getChatModel({ serialize: () => ({ msgs: [{}] }), lastReceivedKey: {} });
  assert.equal(model.lastMessage, null);
});

test('legacy identifiers take precedence and are not rewritten', () => {
  const id = { _serialized: 'legacy', $1: 'alternate' };
  assert.equal(Base._normalizeId(id), id);
  assert.equal(Base._normalizeId(undefined), undefined);
});
