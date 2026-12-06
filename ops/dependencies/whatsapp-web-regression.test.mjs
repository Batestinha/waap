import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const root = process.env.WABP_WEB_TEST_PACKAGE_ROOT ?? dirname(require.resolve('whatsapp-web.js/package.json'));
const Base = require(join(root, 'src/structures/Base.js'));
const Contact = require(join(root, 'src/structures/Contact.js'));
const utilsSource = readFileSync(join(root, 'src/util/Injected/Utils.js'), 'utf8');
const { exposeFunctionIfAbsent } = require(join(root, 'src/util/Puppeteer.js'));

test('address-book deletion converts the documented phone number to a valid WhatsApp ID', async () => {
  const source = readFileSync(join(root, 'src/Client.js'), 'utf8');
  const method = source.match(/    async deleteAddressbookContact\(phoneNumber\) \{[\s\S]*?\n    \}/)?.[0];
  assert(method, 'Installed dependency must contain the address-book deletion method');
  const calls = [];
  const wid = { _serialized: '351000000000@c.us' };
  const modules = {
    WAWebWidFactory: { createWid(id) { assert.equal(id, wid._serialized); return wid; } },
    WAWebDeleteContactAction: { async deleteContactAction(input) { assert.equal(input.phoneNumber, wid); calls.push('delete'); } }
  };
  const window = { require: name => { assert(name in modules); return modules[name]; } };
  const client = vm.runInNewContext(`new (class { ${method} })()`, { window });
  client.pupPage = { evaluate: (fn, ...args) => fn(...args) };
  await client.deleteAddressbookContact('351000000000');
  assert.deepEqual(calls, ['delete']);
});

// Exercise the installed dependency's page functions with controlled WhatsApp
// models. No browser, account, network connection, or message send is involved.
function pageHarness(modules) {
  const window = { require(name) {
    assert(name in modules, `Unexpected WhatsApp module: ${name}`);
    return modules[name];
  } };
  const context = vm.createContext({ window, exports: {}, setTimeout, clearTimeout });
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

for (const loaded of [true, false]) {
  test(`forwarding loads its feature bundle only when necessary (${loaded})`, async () => {
    const message = { body: 'fixture' };
    const chat = { id: 'destination@g.us' };
    let loads = 0;
    const calls = [];
    const forwardModule = { async forwardMessages(input) { calls.push(input); return 'accepted'; } };
    const modules = {
      WAWebCollections: { Msg: { get: () => message } },
      WAWebChatForwardMessage: loaded ? forwardModule : undefined,
      JSResourceForInteraction(component) {
        assert.equal(component, 'WAWebForwardMessageFlow.react');
        return { async load() { loads++; modules.WAWebChatForwardMessage = forwardModule; } };
      }
    };
    const api = pageHarness(modules);
    api.getChat = async id => { assert.equal(id, chat.id); return chat; };
    assert.equal(await api.forwardMessage(chat.id, 'fixture-message'), 'accepted');
    assert.equal(loads, loaded ? 0 : 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].chat, chat);
    assert.equal(calls[0].msgs[0], message);
    assert.equal(calls[0].includeCaption, true);
  });
}

test('a missing feature module fails before forwarding', async () => {
  const api = pageHarness({
    WAWebCollections: { Msg: { get: () => ({}) } },
    WAWebChatForwardMessage: undefined,
    JSResourceForInteraction: () => ({ load: async () => {} })
  });
  api.getChat = async () => ({});
  await assert.rejects(api.forwardMessage('fixture@g.us', 'fixture-message'), /WAWebChatForwardMessage is unavailable/);
});

for (const field of ['_serialized', '$1']) {
  for (const action of ['block', 'unblock']) {
    test(`${action} resolves the contact LID using ${field} without the removed helper`, async () => {
      const pn = { _serialized: '351000000000@c.us', isLid: () => false };
      const lid = { [field]: 'fixture@lid', isLid: () => true };
      const contact = { id: lid };
      const calls = [];
      const modules = {
        WAWebCollections: { Contact: { find: async id => id === 'fixture@lid' ? contact : { id: pn } } },
        WAWebApiContact: { getAlternateUserWid: () => lid },
        WAWebBlockContactAction: {
          blockContact: async input => { assert.equal(input.contact.id, lid); assert.equal(input.blockEntryPoint, 'ChatListBlock'); calls.push('block'); },
          unblockContact: async (input, entry) => { assert.equal(input, contact); assert.equal(entry, 'ChatListBlock'); calls.push('unblock'); }
        }
      };
      const window = { require: name => { assert(name in modules, `Unexpected module ${name}`); return modules[name]; } };
      const client = { pupPage: { evaluate: (fn, ...args) => vm.runInNewContext(`(${fn.toString()})(...args)`, { window, args }) } };
      const model = new Contact(client, { id: pn });
      assert.equal(await model[action](), true);
      assert.deepEqual(calls, [action]);
      assert.equal(model.isBlocked, action === 'block');
    });
  }
}

for (const action of ['block', 'unblock']) {
  test(`${action} stops before mutation when a contact has no LID mapping`, async () => {
    const pn = { _serialized: 'fixture@c.us', isLid: () => false };
    let mutations = 0;
    const modules = {
      WAWebCollections: { Contact: { find: async () => ({ id: pn }) } },
      WAWebApiContact: { getAlternateUserWid: () => undefined },
      WAWebBlockContactAction: {
        blockContact: async () => { mutations++; },
        unblockContact: async () => { mutations++; }
      }
    };
    const window = { require: name => modules[name] };
    const client = { pupPage: { evaluate: (fn, ...args) => vm.runInNewContext(`(${fn.toString()})(...args)`, { window, args }) } };
    const model = new Contact(client, { id: pn });
    await assert.rejects(model[action]());
    assert.equal(mutations, 0);
  });
}

// After a logout the page navigates and whatsapp-web.js injects again. Puppeteer still holds the binding it re-adds to
// each new document, so a second expose is refused; that refusal must not escape (it once exited the whole bot).
test('exposing a binding that Puppeteer already holds after a navigation is not an error', async () => {
  const page = (error) => ({
    evaluate: async () => false,
    exposeFunction: async () => { if (error) throw error; }
  });
  const held = new Error("Failed to add page binding with name onQRChangedEvent: window['onQRChangedEvent'] already exists!");
  await exposeFunctionIfAbsent(page(held), 'onQRChangedEvent', () => {});
  await exposeFunctionIfAbsent(page(undefined), 'onQRChangedEvent', () => {});
  await assert.rejects(exposeFunctionIfAbsent(page(new Error('Target closed')), 'onQRChangedEvent', () => {}), /Target closed/);
  const other = new Error("Failed to add page binding with name onAuthAppStateChangedEvent: window['onAuthAppStateChangedEvent'] already exists!");
  await assert.rejects(exposeFunctionIfAbsent(page(other), 'onQRChangedEvent', () => {}), /onAuthAppStateChangedEvent/);
});

test('a scheduled event carries whether the people going may bring guests (patch 007)', () => {
  const ScheduledEvent = require(join(root, 'src/structures/ScheduledEvent.js'));
  const start = new Date('2026-12-12T09:00:00Z');
  assert.equal(new ScheduledEvent('Climb', start, { callType: 'none', extraGuestsAllowed: true }).eventSendOptions.extraGuestsAllowed, true);
  assert.equal(new ScheduledEvent('Climb', start, { callType: 'none', extraGuestsAllowed: false }).eventSendOptions.extraGuestsAllowed, false);
  assert.equal(new ScheduledEvent('Climb', start, { callType: 'none', extraGuestsAllowed: 'yes' }).eventSendOptions.extraGuestsAllowed, undefined);
  const branch = utilsSource.slice(utilsSource.indexOf("type: 'event_creation'"), utilsSource.indexOf('delete options.event'));
  assert.match(branch, /eventExtraGuestsAllowed:\s*typeof eventSendOptions\.extraGuestsAllowed === 'boolean'/);
});
