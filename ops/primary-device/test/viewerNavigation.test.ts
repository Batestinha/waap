import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Adb } from '../../../packages/primary-device/src/adb';
import type { Ui, UiNode } from '../../../packages/primary-device/src/ui';
import { AndroidViewerNavigation } from '../../../packages/primary-device/src/viewerNavigation';

const pkg = 'com.whatsapp.w4b';
const display = { width: 720, height: 1600 };
const chatId = '120363123456789012@g.us';
const conversation = async () => pkg + '/com.whatsapp.Conversation';

function node(id: string, text = ''): UiNode {
  return {
    id: pkg + ':id/' + id, text, desc: '', cls: 'android.view.View', pkg,
    enabled: true, clickable: true, editable: false, password: false,
    checkable: false, checked: false, depth: 1, bounds: [20, 200, 680, 1200]
  };
}

function fixture(screens: UiNode[][], clickResult = 'refused') {
  const starts: string[] = [];
  const taps: string[] = [];
  const keys: string[] = [];
  const swipes: number[][] = [];
  const searchScopes: boolean[] = [];
  const next = () => {
    const nodes = screens.shift();
    assert.ok(nodes, 'unexpected Android screen read');
    return nodes;
  };
  const adb = {
    shell: async (_args: string[], options: { input: string }) => {
      starts.push(options.input);
      return { stdout: 'Status: ok\nActivity: ' + pkg + '/com.whatsapp.Conversation\n', code: 0 };
    }
  } as unknown as Adb;
  const ui = {
    snapshot: async (activeOnly = false) => { searchScopes.push(activeOnly); return next(); },
    key: async (key: string) => { keys.push(key); },
    waitFor: async <T>(probe: (nodes: UiNode[]) => T | undefined | Promise<T | undefined>, _timeout: number, _what: string, activeOnly = false) => {
      searchScopes.push(activeOnly);
      const match = await probe(next());
      if (match === undefined) throw new Error('Unverified Android screen');
      return match;
    },
    act: async (_pkg: string, _kind: string, _value: string, _action: string, _stdin: string | undefined, activeOnly = false) => {
      searchScopes.push(activeOnly);
      return clickResult;
    },
    tap: async (target: UiNode) => { taps.push(target.id); },
    swipe: async (...points: number[]) => { swipes.push(points); }
  } as unknown as Ui;
  return { navigation: new AndroidViewerNavigation(adb, ui), starts, taps, keys, swipes, searchScopes };
}

test('a group shortcut opens the exact JID and only reveals the requested native control', async () => {
  const info = node('group_chat_info_layout_root');
  const { navigation, starts, taps, swipes } = fixture([
    [node('conversation_contact_name', 'Fixture group')],
    [info],
    [info, node('report_group_btn')]
  ]);
  const reached = await navigation.openPanel(10, pkg, { chatId, panel: 'report', title: 'Fixture group' }, display, conversation);
  assert.equal(reached, 'report');
  assert.match(starts[0]!, /--user 10 -a com\.whatsapp\.Conversation -n com\.whatsapp\.w4b\/com\.whatsapp\.Conversation/);
  assert.ok(starts[0]?.includes(chatId));
  assert.deepEqual(taps, [pkg + ':id/conversation_contact_name']);
  assert.equal(swipes.length, 1);
});

test('a group shortcut refuses an unrelated conversation before opening its info', async () => {
  const { navigation, taps } = fixture([[node('conversation_contact_name', 'Another group')]]);
  await assert.rejects(navigation.openPanel(10, pkg, { chatId, panel: 'info', title: 'Fixture group' }, display,
    conversation), /Unverified Android screen/);
  assert.deepEqual(taps, []);
});

test('a phone contact opens its native search without handing off to Web', async () => {
  const header = node('conversation_contact_name', 'Fixture contact');
  const search = node('menuitem_search', 'Pesquisar');
  const { navigation, starts, taps } = fixture([
    [header],
    [header, search],
    [header, search],
    [node('search_src_text')]
  ]);
  const reached = await navigation.openPanel(10, pkg, { chatId: '491519999999@s.whatsapp.net', panel: 'search' },
    display, conversation);
  assert.equal(reached, 'search');
  assert.ok(starts[0]?.includes('whatsapp://send?phone=491519999999'));
  assert.deepEqual(taps, [pkg + ':id/menuitem_search']);
});

test('a contact shortcut leaves its open information activity and reveals Restricted chat', async () => {
  const { navigation, keys, taps } = fixture([
    [node('conversation_contact_name', 'Fixture contact')],
    [node('contact_info_root'), node('restricted_chat_title', 'Restricted chat')]
  ]);
  const check = () => Promise.resolve(keys.length ? pkg + '/com.whatsapp.Conversation' :
    pkg + '/com.whatsapp.chatinfo.ContactInfoActivity');
  const reached = await navigation.openPanel(10, pkg, { chatId: '491519999999@s.whatsapp.net', panel: 'privacy' },
    display, check);
  assert.equal(reached, 'privacy');
  assert.deepEqual(keys, ['KEYCODE_BACK']);
  assert.deepEqual(taps, [pkg + ':id/conversation_contact_name']);
});

test('navigation stops before acting when the operator loses control', async () => {
  const { navigation, taps } = fixture([[node('conversation_contact_name', 'Fixture group')]]);
  let checks = 0;
  const check = async () => {
    if (++checks > 1) throw new Error('Control was released');
    return conversation();
  };
  await assert.rejects(navigation.openPanel(10, pkg, { chatId, panel: 'info', title: 'Fixture group' }, display, check),
    /Control was released/);
  assert.deepEqual(taps, []);
});

test('a pinned group information activity can open without exposing its layout root', async () => {
  const { navigation, taps, swipes } = fixture([
    [node('conversation_contact_name', 'Fixture group')],
    [node('media_card_title')]
  ]);
  const check = async () => taps.length
    ? pkg + '/com.whatsapp.chatinfo.group.GroupChatInfoActivity'
    : conversation();
  const reached = await navigation.openPanel(10, pkg, { chatId, panel: 'media', title: 'Fixture group' }, display, check);
  assert.equal(reached, 'media');
  assert.deepEqual(taps, [pkg + ':id/conversation_contact_name']);
  assert.deepEqual(swipes, []);
});

test('a pinned Business group header can be tapped when the helper finds an off-screen duplicate', async () => {
  const header = node('conversation_contact_name', 'Fixture group');
  const hidden = { ...header, bounds: [20, 2000, 680, 2100] as UiNode['bounds'] };
  const { navigation, taps } = fixture([[header], [header, hidden], [node('group_chat_info_layout_root')]], 'ambiguous');
  const reached = await navigation.openPanel(10, pkg, { chatId, panel: 'info', title: 'Fixture group' }, display, conversation);
  assert.equal(reached, 'info');
  assert.deepEqual(taps, [header.id]);
});

test('an ambiguous Business group header is left alone if a later snapshot still has two visible controls', async () => {
  const header = node('conversation_contact_name', 'Fixture group');
  const { navigation, taps } = fixture([[header], [header, header]], 'ambiguous');
  await assert.rejects(navigation.openPanel(10, pkg, { chatId, panel: 'info', title: 'Fixture group' }, display,
    conversation), /The requested Android control changed/);
  assert.deepEqual(taps, []);
});

test('opening search from Business group information returns to the pinned conversation first', async () => {
  const header = node('conversation_contact_name', 'Fixture group');
  const more = { ...node(''), id: '', desc: 'More options' };
  const search = node('menuitem_search', 'Pesquisar');
  const { navigation, keys, taps, searchScopes } = fixture([
    [header],
    [header, more],
    [header, more],
    [search],
    [search],
    [node('search_src_text')]
  ]);
  const check = async () => keys.length
    ? conversation()
    : pkg + '/com.whatsapp.chatinfo.group.GroupChatInfoActivity';
  const reached = await navigation.openPanel(10, pkg, { chatId, panel: 'search', title: 'Fixture group' }, display, check);
  assert.equal(reached, 'search');
  assert.deepEqual(keys, ['KEYCODE_BACK']);
  assert.deepEqual(taps, ['', pkg + ':id/menuitem_search']);
  assert.deepEqual(searchScopes, Array(8).fill(true));
});

test('opening search ignores the app menu when the active window has lost the conversation header', async () => {
  const { navigation, taps } = fixture([
    [node('conversation_contact_name', 'Fixture group')],
    [{ ...node(''), id: '', desc: 'More options' }]
  ]);
  await assert.rejects(navigation.openPanel(10, pkg, { chatId, panel: 'search', title: 'Fixture group' }, display,
    conversation), /Unverified Android screen/);
  assert.deepEqual(taps, []);
});
