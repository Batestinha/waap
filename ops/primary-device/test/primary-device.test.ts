// Offline tests of the primary-device sidecar. The fixtures under test/fixtures are real
// WhatsApp 2.26.48.71 screens from the Waydroid primary (12-05), captured read-only with
// numbers replaced by fake numbers of the same shape and profile names by placeholders.
// Overlays that cannot be captured without registering or linking are built by `node()`.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { redactNumbers, splitCallingCode } from '../../../packages/primary-device-protocol/src';
import { GRAPHICS_SCRIPT, GraphicsWatch, parseGraphicsReading } from '../../../packages/primary-device/src/graphics';
import { Inventory } from '../../../packages/primary-device/src/inventory';
import { classify, ownNodes } from '../../../packages/primary-device/src/screens';
import { createPrimaryDeviceServer, listen } from '../../../packages/primary-device/src/server';
import { PrimaryDeviceService } from '../../../packages/primary-device/src/service';
import { APPS, parseLockScreen, Ui, type UiNode } from '../../../packages/primary-device/src/ui';
import { JourneyError, LINKED_DEVICE_NAMES, WhatsAppJourneys } from '../../../packages/primary-device/src/whatsapp';
import type { Adb } from '../../../packages/primary-device/src/adb';

// Tests run bundled from dist/, always from ops/primary-device.
const fixtures = join(process.cwd(), 'test', 'fixtures');
const fixture = (name: string): UiNode[] => JSON.parse(readFileSync(join(fixtures, `${name}.json`), 'utf8')) as UiNode[];

function node(id: string, text = '', extra: Partial<UiNode> = {}): UiNode {
  return {
    id: id.includes(':') || id === '' ? id : `com.whatsapp:id/${id}`,
    text,
    desc: '',
    cls: 'android.widget.TextView',
    pkg: 'com.whatsapp',
    enabled: true,
    clickable: false,
    editable: false,
    password: false,
    checkable: false,
    checked: false,
    depth: 5,
    bounds: [40, 400, 680, 460],
    ...extra
  };
}

test('settings of each Android user name the active account', () => {
  assert.deepEqual(classify(fixture('u10-settings')), { kind: 'settings', activeName: 'Account A' });
  assert.deepEqual(classify(fixture('u0-settings')), { kind: 'settings', activeName: 'Account B' });
});

test('the profile page gives the name and the phone digits', () => {
  assert.deepEqual(classify(fixture('u10-profile')), { kind: 'profile', name: 'Account A', phoneDigits: '491111111111' });
});

test('the account switcher is read with one account and with a full app', () => {
  assert.deepEqual(classify(fixture('u10-switcher-one-account')), {
    kind: 'account-switcher',
    accounts: [{ name: 'Account A', digits: '491111111111' }]
  });
  // A full app has no "Add WhatsApp account" row; the Dismiss handle and numbered rows identify it.
  assert.deepEqual(classify(fixture('u0-switcher-two-accounts')), {
    kind: 'account-switcher',
    accounts: [{ name: 'Account B', digits: '492222222222' }, { name: 'Account C', digits: '493333333333' }]
  });
});

test('the linked devices list is read', () => {
  const screen = classify(fixture('u10-linked-devices'));
  assert.equal(screen.kind, 'linked-devices');
  assert.deepEqual(screen.kind === 'linked-devices' && screen.devices.map((d) => d.name), ['Google Chrome (Ubuntu)', 'Google Chrome (Mac OS)', 'whatsmeow']);
});

test('a key element below the display means WhatsApp is still animating', () => {
  const sliding = fixture('u10-settings').map((n) => ({ ...n, bounds: [n.bounds[0], n.bounds[1] + 1560, n.bounds[2], n.bounds[3] + 1560] as UiNode['bounds'] }));
  assert.deepEqual(classify(sliding), { kind: 'transition' });
});

test('the helper gets "any package" quoted, so the device shell does not expand it', async () => {
  const calls: string[][] = [];
  const adb = {
    push: async () => undefined,
    shell: async (args: string[]) => { calls.push(args); return { stdout: '{"ok":true}\n', stderr: '', code: 0 }; }
  } as unknown as Adb;
  const ui = new Ui(adb, '/helper.jar', '/data/local/tmp/helper.jar', async () => undefined);
  assert.equal(await ui.act('*', 'id', 'android:id/button2', 'click'), 'done');
  const act = calls.at(-1)!;
  assert.equal(act[act.indexOf('act') + 1], "'*'");
  await assert.rejects(ui.act('com.whatsapp; reboot', 'id', 'x', 'click'), /Package is not usable/);
  assert.equal(calls.length, 1);
});

test('the custom ROM alert is known by its message, in WhatsApp and in Business', () => {
  // Business titles it with its own alertTitle id and offers OK / More info (12-06).
  const business = [
    node('com.whatsapp.w4b:id/alertTitle', 'Alert', { pkg: 'com.whatsapp.w4b' }),
    node('android:id/message', 'You have a custom ROM installed. Custom ROMs can cause problems with WhatsApp and are unsupported.', { pkg: 'com.whatsapp.w4b' }),
    node('android:id/button2', 'OK', { pkg: 'com.whatsapp.w4b', clickable: true }),
    node('android:id/button1', 'More info', { pkg: 'com.whatsapp.w4b', clickable: true })
  ];
  assert.equal(classify(business).kind, 'rom-alert');
  assert.equal(classify([node('android:id/message', 'This phone runs a custom ROM.')]).kind, 'rom-alert');
  // Another dialog without a title is still a dialog.
  assert.equal(classify([node('android:id/message', 'Something else.'), node('android:id/button1', 'OK')]).kind, 'dialog');
});

test('Business offering the number of WhatsApp on this device is a registration screen of its own', () => {
  const w4b = (id: string, text: string, extra: Partial<UiNode> = {}) => node('com.whatsapp.w4b:id/' + id, text, { pkg: 'com.whatsapp.w4b', ...extra });
  const offer = [
    w4b('active_consumer_app_found_title', 'Use +000 00 000 0000 for WhatsApp Business?'),
    w4b('active_consumer_app_found_subtitle', 'Your chat history and media will automatically be moved to WhatsApp Business.'),
    w4b('use_consumer_app_info_button', 'Use +000 00 000 0000', { clickable: true, cls: 'android.widget.Button' }),
    w4b('use_a_different_number', 'Use a different number', { clickable: true, cls: 'android.widget.Button' })
  ];
  assert.equal(classify(offer).kind, 'other-app-found');
  const hint = [
    w4b('phone_number_prefill_hint_text_view', 'Continue with'),
    w4b('phone_number_prefill_hint_radio_group', ''),
    node('', '+000 00 000 0000', { pkg: 'com.whatsapp.w4b', clickable: true, checkable: true, checked: true, cls: 'android.widget.RadioButton' }),
    node('', 'Enter different number', { pkg: 'com.whatsapp.w4b', clickable: true, checkable: true, cls: 'android.widget.RadioButton' }),
    node('android:id/button2', 'Cancel', { pkg: 'com.whatsapp.w4b', clickable: true }),
    node('android:id/button1', 'Continue', { pkg: 'com.whatsapp.w4b', clickable: true })
  ];
  assert.equal(classify(hint).kind, 'number-hint');
  // After Next: a progress dialog first (no buttons), then Business verifies the number on this device without a code.
  assert.equal(classify([node('android:id/message', 'Connecting…', { pkg: 'com.whatsapp.w4b' })]).kind, 'transition');
  assert.equal(classify([node('android:id/message', 'Something went wrong.', { pkg: 'com.whatsapp.w4b' })]).kind, 'dialog');
  const verified = [
    w4b('secure_verification_image', ''),
    w4b('dialog_title', 'Verified'),
    w4b('dialog_message', 'Your number has been securely verified on this device. Learn more'),
    w4b('continue_button', 'Continue', { clickable: true, cls: 'android.widget.Button' })
  ];
  assert.equal(classify(verified).kind, 'verified');
});

test("Business's profile setup after verification is a series of known steps", () => {
  const w4b = (id: string, text = '', extra: Partial<UiNode> = {}) => node(id ? 'com.whatsapp.w4b:id/' + id : '', text, { pkg: 'com.whatsapp.w4b', ...extra });
  const next = w4b('next_button', '', { clickable: true, cls: 'android.view.View' });
  const skip = w4b('skip_button', 'Skip', { clickable: true });
  const kinds = [
    [w4b('smb_profile_biz_category_creation_screen'), w4b('', 'Select your business category'),
      w4b('', '', { desc: 'Other Business', checkable: true, clickable: true, cls: 'android.widget.CheckBox' }), next],
    [w4b('', 'Add your business hours'), w4b('biz_hours_always_open_option', '', { clickable: true }), next],
    [w4b('profile_creation_select_hours_screen'), w4b('', 'Sunday'), w4b('', 'Open 24 hours'), next],
    [w4b('', 'Add a profile picture'), next, skip],
    [w4b('profile_creation_address_screen'), w4b('', 'https://', { editable: true, cls: 'android.widget.EditText' }), next, skip],
    [w4b('', 'Add a business description'), w4b('description_field', '', { editable: true, cls: 'android.widget.EditText' }), next, skip],
    [w4b('', 'Preview your profile'), w4b('', 'Test Bot 1'), w4b('done_button', '', { clickable: true })]
  ].map((nodes) => { const screen = classify(nodes); return screen.kind === 'business-setup' ? screen.action : screen.kind; });
  assert.deepEqual(kinds, ['category', 'hours', 'next', 'skip', 'skip', 'skip', 'done']);
  // The catalogue offer after it is an ordinary offer.
  const catalog = classify([w4b('top_container_title', 'Create a catalog'), w4b('onboarding_accept_button', 'Get started', { clickable: true, cls: 'android.widget.Button' }),
    w4b('onboarding_decline_button', 'Not now', { clickable: true, cls: 'android.widget.Button' })]);
  assert.deepEqual(catalog, { kind: 'offer', skip: 'Not now' });
  // Business's settings: its own profile row ids.
  const settings = classify([w4b('profile_info', '', { clickable: true }), w4b('profile_info_name', 'Test Bot 1'),
    w4b('settings_linked_devices_row', '', { clickable: true, desc: 'Linked devices,Use WhatsApp on other devices' }),
    w4b('settings_account_info', '', { clickable: true, desc: 'Account,Security notifications, change number' })]);
  assert.deepEqual(settings, { kind: 'settings', activeName: 'Test Bot 1' });
});

test('a journey reads only its own app: the other WhatsApp in front is not its screen', () => {
  const consumerSettings = fixture('u10-settings').map((n) => ({ ...n, pkg: 'com.whatsapp' }));
  assert.equal(classify(ownNodes(consumerSettings, 'com.whatsapp')).kind, 'settings');
  assert.notEqual(classify(ownNodes(consumerSettings, 'com.whatsapp.w4b')).kind, 'settings');
  const permission = node('com.android.permissioncontroller:id/permission_allow_button', 'Allow', { pkg: 'com.android.permissioncontroller' });
  assert.deepEqual(ownNodes([...consumerSettings, permission], 'com.whatsapp.w4b'), [permission]);
});

test('overlays win over the screen beneath them', () => {
  const settings = fixture('u10-settings');
  const romAlert = [...settings, node('android:id/alertTitle', 'Warning'), node('android:id/message', 'This phone runs a custom ROM. WhatsApp may not work.')];
  assert.equal(classify(romAlert).kind, 'rom-alert');
  const permission = [...settings, node('com.android.permissioncontroller:id/permission_allow_button', 'Allow')];
  assert.equal(classify(permission).kind, 'permission');
  const sheet = [
    ...settings,
    node('', 'Enter this verification code on your new phone'),
    ...'123456'.split('').map((digit) => node('', digit))
  ];
  assert.deepEqual(classify(sheet), { kind: 'code-sheet', code: '123456' });
});

test('the 8-character link code entry reports which fields are filled', () => {
  const fields = Array.from({ length: 8 }, (_, i) => node('', i < 3 ? 'ABC'[i]! : ' ', { desc: `Enter 8-character code, ${i + 1} of 8`, editable: true }));
  assert.deepEqual(classify(fields), { kind: 'enter-link-code', filled: ['A', 'B', 'C', '', '', '', '', ''] });
});

test('registration screens and the verification channel', () => {
  assert.deepEqual(classify([node('eula_accept', 'Agree and continue'), node('', 'Add an account')]), { kind: 'eula', addAccount: true });
  assert.equal(classify([node('registration_cc', '49'), node('registration_phone', '')]).kind, 'phone-entry');
  assert.deepEqual(classify([
    node('verify_sms_code_input', ''),
    node('verify_wa_old_content_subtitle', 'Enter the 6-digit code we sent to WhatsApp on your WayDroid x86_64 Device.')
  ]), { kind: 'verify', channel: 'whatsapp-other-device', destination: 'WayDroid x86_64 Device' });
  assert.deepEqual(classify([
    node('verify_sms_code_input', ''),
    node('verify_wa_old_content_subtitle', 'To move the account, open WhatsApp on your other phone to get the 6-digit code.')
  ]), { kind: 'verify', channel: 'whatsapp-other-device', destination: null });
  assert.deepEqual(classify([node('verify_sms_code_input', ''), node('', 'Waiting to automatically detect an SMS sent to +49 151 2345 6789.')]),
    { kind: 'verify', channel: 'sms', destination: null });
  assert.equal(classify([node('', 'Verifying…')]).kind, 'verifying');
});

test('recognises a timed restriction without treating a chat message as an account notice', () => {
  const title = 'Your account is restricted right now';
  assert.deepEqual(classify([node('', title), node('', '23:49:03')]),
    { kind: 'restriction', type: 'linked', active: true, remainingSeconds: 85743 });
  assert.equal(classify([node('message_text', title), node('', '23:49:03')]).kind === 'restriction', false);
  assert.deepEqual(classify([node('', 'Your account is no longer restricted')]),
    { kind: 'restriction', type: 'linked', active: false });
});

test('ban and logout texts are recognised and redacted', () => {
  const banned = classify([node('', 'This account +49 151 2345 6789 is not allowed to use WhatsApp.')]);
  assert.equal(banned.kind, 'banned');
  assert.ok(banned.kind === 'banned' && !/\d{4}/.test(banned.message));
  assert.equal(classify([node('', 'Your phone number is no longer registered with WhatsApp on this phone.')]).kind, 'logged-out');
});

test("switching accounts (Add account included) shows a placeholder chat list: a transition, not a screen", () => {
  // 12-06: TB1's move to WhatsApp stopped here as "an unknown screen" before the number form.
  assert.equal(classify([node('conversation_list_shimmer'), node('account_switching_shimmer_item_name'),
    node('account_switching_shimmer_item_message')]).kind, 'transition');
  assert.equal(classify([node('account_switching_shimmer_item_profile_photo')]).kind, 'transition');
});

test("Business's linking: progress while logging in, then the device name, then its device list", () => {
  const w4b = (id: string, text = '', extra: Partial<UiNode> = {}) => node(id.includes(':') || id === '' ? id : `com.whatsapp.w4b:id/${id}`, text, { pkg: 'com.whatsapp.w4b', ...extra });
  assert.equal(classify([w4b('progress_dialog_spinner'), w4b('progress_dialog_message', 'Logging in…')]).kind, 'transition');
  const naming = classify([w4b('device_name_edit_text'), w4b('', 'For example: Jack (Sales)', { editable: true, clickable: true }),
    w4b('textinput_counter', '0/50'), w4b('save_device_name_btn', 'Save', { clickable: true, enabled: false })]);
  assert.deepEqual(naming, { kind: 'device-name', fieldText: 'For example: Jack (Sales)' });
  const list = classify([w4b('header_text', '1 of 4 devices linked.'), w4b('link_device_button', 'Link a device', { clickable: true }),
    w4b('name', 'Bot platform'), w4b('status', 'Last active today at 10:58')]);
  assert.deepEqual(list, { kind: 'linked-devices', devices: [{ name: 'Bot platform', status: 'Last active today at 10:58' }] });
});

test("Business's device name: a name another linked device has is numbered until Save accepts one", async () => {
  // Business keeps Save disabled for a name the account's other devices have (12-06); a click on it does nothing.
  const taken = new Set(['Bot platform', 'Bot platform 2']);
  let field = 'For example: Jack (Sales)';
  const saved: string[] = [];
  const save = 'com.whatsapp.w4b:id/save_device_name_btn';
  const nodes = (): UiNode[] => [
    node('', field, { id: '', pkg: 'com.whatsapp.w4b', editable: true, clickable: true }),
    node(save, 'Save', { pkg: 'com.whatsapp.w4b', clickable: true, enabled: !taken.has(field) })
  ];
  const keys: string[] = [];
  const ui = {
    key: async (key: string) => { keys.push(key); },
    act: async (_pkg: string, kind: string, value: string, action: string, stdin?: string) => {
      if (action === 'set') {
        assert.equal(kind, 'text');
        assert.equal(value, field, 'the field is found by the text it shows now');
        field = stdin ?? '';
        return 'done';
      }
      assert.equal(value, save);
      if (taken.has(field)) return 'refused';
      saved.push(field);
      return 'done';
    },
    actOk: async (...args: [string, string, string, string, string?]) => {
      assert.equal(await ui.act(...args), 'done');
    },
    waitFor: async <T>(probe: (all: UiNode[]) => T | null | undefined): Promise<T> => {
      const value = probe(nodes());
      if (value === null || value === undefined) throw new Error('timed out');
      return value;
    }
  };
  const journeys = new WhatsAppJourneys(ui as unknown as Ui, undefined, undefined, APPS.business);
  assert.equal(await journeys.nameLinkedDevice(field), 'Bot platform 3');
  assert.deepEqual(saved, ['Bot platform 3']);

  for (const name of LINKED_DEVICE_NAMES) taken.add(name);
  field = 'For example: Jack (Sales)';
  // Every name taken (Business also refuses the names of devices removed lately): the linked device keeps its own name.
  assert.equal(await journeys.nameLinkedDevice(field), null);
  assert.deepEqual(saved, ['Bot platform 3'], 'nothing more was saved');
  assert.deepEqual(keys, ['KEYCODE_BACK']);
});

test("an app whose only account moved away: Delete chats, acknowledged, leaves it at registration", async () => {
  // 12-06: after TB1 moved from Business to WhatsApp, Business showed "You've been logged out" (no number named).
  let state: 'logout' | 'sheet' | 'eula' = 'logout';
  let acknowledged = false;
  const clicks: string[] = [];
  const w = (id: string, text = '', extra: Partial<UiNode> = {}) => node(`com.whatsapp.w4b:id/${id}`, text, { pkg: 'com.whatsapp.w4b', ...extra });
  const nodes = (): UiNode[] => state === 'logout'
    ? [w('headline_text', "You've been logged out"), w('description_text', 'Your phone number is no longer registered with WhatsApp on this phone.'),
      w('re_login_button', 'Log back in', { clickable: true }), w('', '', { id: '', desc: 'Delete chats', clickable: true })]
    : state === 'sheet'
      ? [w('delete_chat_headline_text', 'Delete all chats on this phone?'), w('delete_chat_acknowledgement_container', 'I understand', { clickable: true, checked: acknowledged }),
        w('delete_chat_primary_button', 'Delete chats', { clickable: true, enabled: acknowledged }), w('delete_chat_secondary_button', 'Cancel', { clickable: true })]
      : [w('eula_accept', 'Agree and continue', { clickable: true })];
  const ui = {
    startApp: async () => undefined,
    pause: async () => undefined,
    key: async () => undefined,
    topActivity: async () => ({ user: 0, component: 'com.whatsapp.w4b/com.whatsapp.Main' }),
    waitFor: async <T>(probe: (all: UiNode[]) => T | null | undefined): Promise<T> => {
      const value = probe(nodes());
      if (value === null || value === undefined) throw new Error('timed out');
      return value;
    },
    act: async (_pkg: string, kind: string, value: string, action: string) => {
      assert.equal(action, 'click');
      clicks.push(`${kind}:${value.split('/').pop()}`);
      if (state === 'logout' && kind === 'desc' && value === 'Delete chats') state = 'sheet';
      else if (state === 'sheet' && value.endsWith('/delete_chat_acknowledgement_container')) acknowledged = true;
      else if (state === 'sheet' && value.endsWith('/delete_chat_primary_button')) {
        if (!acknowledged) return 'refused';
        state = 'eula';
      } else return 'no-match';
      return 'done';
    }
  };
  const journeys = new WhatsAppJourneys(ui as unknown as Ui, undefined, undefined, APPS.business);
  await assert.rejects(journeys.removeLoggedOutAccount(0, '351911111111', 'numbered'), /prompt changed/);
  assert.deepEqual(clicks, []);
  assert.equal(await journeys.removeLoggedOutAccount(0, '351911111111', 'single'), 'removed');
  assert.deepEqual(clicks, ['desc:Delete chats', 'id:delete_chat_acknowledgement_container', 'id:delete_chat_primary_button']);
});

test('single-account removal rechecks the number in the active sheet and verifies the empty app', async () => {
  for (const scenario of ['match', 'left-open', 'other-number', 'changed', 'wrong-user', 'add-account', 'missing-number',
    'final-match', 'final-mismatch', 'final-changed', 'final-user', 'final-other', 'final-stuck']) {
    let state = scenario === 'left-open' ? 'sheet' : 'logout';
    let confirmed = 0;
    let removed = 0;
    let cancelled = 0;
    let reads = 0;
    const nodes = (): UiNode[] => {
      if (state === 'logout') return [
        node('description_text', 'Your phone number is no longer registered with WhatsApp on this phone.'),
        node('re_login_button', 'Log back in'), node('', '', { desc: 'Delete chats', clickable: true })
      ];
      if (state === 'sheet') {
        reads++;
        const title = scenario === 'other-number' || (scenario === 'changed' && reads > 1)
          ? 'Remove\n+351 911 111 112?' : scenario === 'missing-number' ? 'Remove?' : 'Remove\n+351 911 111 111?';
        return [node('remove_account_bottomsheet_title', title),
          node('remove_account_bottomsheet_confirm', 'Remove account', { clickable: true }),
          node('remove_account_bottomsheet_cancel', 'Cancel', { clickable: true })];
      }
      if (state === 'dialog') return [
        node('android:id/alertTitle', scenario === 'final-other' ? 'Other' : 'Remove this account?'),
        node('android:id/message', scenario === 'final-mismatch' ? '+351 911 111 112 will be removed from this device.' : '+351 911 111 111 will be removed from this device.'),
        node('android:id/button1', 'Remove', { clickable: true }), node('android:id/button2', 'Cancel', { clickable: true })
      ];
      return [node('eula_accept', 'Agree and continue'), node('title', scenario === 'add-account' ? 'Add an account' : 'Welcome')];
    };
    const ui = {
      snapshot: async (active: boolean) => {
        assert.equal(active, true);
        return scenario === 'final-changed' ? [] : nodes();
      },
      startApp: async () => undefined, pause: async () => undefined,
      topActivity: async () => ({ user: (scenario === 'wrong-user' && state === 'sheet') || (scenario === 'final-user' && state === 'dialog') ? 0 : 10, component: 'com.whatsapp/.loginfailure.LogoutMessageActivity' }),
      waitFor: async <T>(probe: (all: UiNode[]) => T | null | undefined) => {
        const value = probe(nodes());
        if (value == null) throw new Error('timed out');
        return value;
      },
      act: async (_pkg: string, _kind: string, value: string, _action: string, _input: string, active: boolean) => {
        if (state === 'logout' && value === 'Delete chats') state = 'sheet';
        else if (state === 'sheet' && value.endsWith('/remove_account_bottomsheet_cancel')) { cancelled++; state = 'logout'; }
        else if (state === 'sheet' && value.endsWith('/remove_account_bottomsheet_confirm') && active) {
          confirmed++;
          state = scenario.startsWith('final-') ? 'dialog' : 'eula';
        } else if (state === 'dialog' && value === 'android:id/button1' && active) {
          removed++;
          if (scenario !== 'final-stuck') state = 'eula';
        }
        else return 'no-match';
        return 'done';
      }
    };
    const run = new WhatsAppJourneys(ui as unknown as Ui).removeLoggedOutAccount(10, '351911111111', 'single');
    if (scenario === 'match' || scenario === 'left-open' || scenario === 'final-match') assert.equal(await run, 'removed');
    else await assert.rejects(run, JourneyError);
    assert.equal(cancelled, Number(scenario === 'left-open'));
    assert.equal(removed, Number(['final-match', 'final-stuck'].includes(scenario)), scenario);
    assert.equal(confirmed, Number(scenario.startsWith('final-') || ['match', 'left-open', 'add-account'].includes(scenario)), scenario);
  }
});

test('empty verification only reads the isolated welcome screen of the expected user and app', async () => {
  for (const scenario of ['empty', 'wrong-user', 'other-app', 'other-window', 'switched', 'add', 'unknown']) {
    let calls = 0;
    const ui = {
      topActivity: async () => ({
        user: scenario === 'wrong-user' || (++calls === 2 && scenario === 'switched') ? 0 : 10,
        component: scenario === 'other-window' ? 'com.whatsapp/.HomeActivity' : 'com.whatsapp/.registration.app.EULA}'
      }),
      snapshot: async (active: boolean) => {
        assert.equal(active, true);
        return scenario === 'unknown' ? [] : [
          node('title', scenario === 'add' ? 'Add an account' : 'Welcome to WhatsApp'),
          node('eula_accept', 'Agree and continue', { pkg: scenario === 'other-app' ? 'com.whatsapp.w4b' : 'com.whatsapp' })
        ];
      }
    };
    const check = new WhatsAppJourneys(ui as unknown as Ui).confirmEmptyInFront(10);
    if (scenario === 'empty') await check;
    else await assert.rejects(check, JourneyError);
  }
});

test("settings are reached from a page that reads as home, such as a community's page the app was left on", async () => {
  // 12-07: an operator left MAG's Business on a community's page (chat rows and a menu of its own); every Primary
  // open then failed "Could not reach WhatsApp settings; it shows home", opening that page's menu over and over.
  type State = 'community' | 'community-menu' | 'home' | 'home-menu' | 'settings';
  let state: State = 'community';
  const steps: string[] = [];
  const w = (id: string, text = '', extra: Partial<UiNode> = {}) => node(`com.whatsapp.w4b:id/${id}`, text, { pkg: 'com.whatsapp.w4b', ...extra });
  const pages: Record<State, () => UiNode[]> = {
    community: () => [w('community_navigation_app_bar'), w('community_navigation_communityName', 'Community A'),
      w('conversations_row_contact_name', 'Group A'), w('menuitem_overflow', '', { desc: 'More options', clickable: true })],
    'community-menu': () => [w('title', 'Community info', { clickable: true }), w('title', 'Invite members', { clickable: true })],
    home: () => [w('fab', '', { clickable: true }), w('conversations_row_contact_name', 'Chat A'),
      w('menuitem_overflow', '', { desc: 'More options', clickable: true })],
    'home-menu': () => [w('title', 'New group', { clickable: true }), w('title', 'Settings', { clickable: true })],
    settings: () => [w('profile_info', '', { clickable: true }), w('profile_info_name', 'Test Bot 1'), w('settings_account_info', 'Account')]
  };
  const back: Partial<Record<State, State>> = { 'community-menu': 'community', community: 'home', 'home-menu': 'home' };
  const ui = {
    startApp: async () => undefined,
    pause: async () => undefined,
    key: async (key: string) => {
      steps.push(key);
      const next = back[state];
      assert.ok(next, `BACK from ${state} would leave the app`);
      state = next;
    },
    topActivity: async () => ({ user: 0, component: 'com.whatsapp.w4b/com.whatsapp.community.product.CommunityNavigationActivity' }),
    waitFor: async <T>(probe: (all: UiNode[]) => T | null | undefined): Promise<T> => {
      const value = probe(pages[state]());
      if (value === null || value === undefined) throw new Error('timed out');
      return value;
    },
    act: async (_pkg: string, kind: string, value: string, action: string) => {
      assert.equal(action, 'click');
      steps.push(`${kind}:${value.split('/').pop()}`);
      if (kind === 'id' && value.endsWith('/menuitem_overflow') && (state === 'community' || state === 'home')) state = state === 'community' ? 'community-menu' : 'home-menu';
      else if (kind === 'id' && value.endsWith('/menuitem_settings') && state === 'home-menu') state = 'settings';
      else return 'no-match';
      return 'done';
    }
  };
  const journeys = new WhatsAppJourneys(ui as unknown as Ui, undefined, undefined, APPS.business);
  const settings = await journeys.toSettings(0);
  assert.deepEqual(settings, { kind: 'settings', activeName: 'Test Bot 1' });
  assert.deepEqual(steps, ['id:menuitem_overflow', 'KEYCODE_BACK', 'KEYCODE_BACK', 'id:menuitem_overflow', 'id:menuitem_settings']);
});

// `dumpsys window policy` on the primary (Android 13, 12-08), around the keyguard's section.
const WINDOW_POLICY = `      mSensor=null
    KeyguardServiceDelegate
      showing=false
      showingAndNotOccluded=true
      inputRestricted=false
      occluded=false
      secure=false
      dreaming=false
      systemIsReady=true
      deviceHasKeyguard=true
      enabled=true
      KeyguardStateMonitor
        mIsShowing=false
        mSimSecure=false
    Looper state:
      showing=true
      secure=true
`;

test("the lock screen is read from the keyguard's own section of the window policy", () => {
  assert.deepEqual(parseLockScreen(WINDOW_POLICY), { showing: false, secure: false });
  const shown = WINDOW_POLICY.replace('      showing=false', '      showing=true');
  assert.deepEqual(parseLockScreen(shown), { showing: true, secure: false });
  assert.deepEqual(parseLockScreen(shown.replace('      secure=false', '      secure=true')), { showing: true, secure: true });
  assert.equal(parseLockScreen(WINDOW_POLICY.replace('KeyguardServiceDelegate', 'SomethingElse')), null);
  assert.equal(parseLockScreen(WINDOW_POLICY.replace('      secure=false\n', '')), null);
});

test('a lock screen that asks for nothing is dismissed so WhatsApp can come to the front; one with a PIN is not', async () => {
  // 12-08 19:16Z: a graphics allocator crash took SystemUI down; it came back with the lock screen up although the lock
  // screen is off, and every Primary open failed "WhatsApp of Android user 0 did not come to the front".
  const run = async (secure: boolean) => {
    let locked = true;
    const steps: string[] = [];
    const notes: string[] = [];
    const ui = {
      startApp: async () => { steps.push('start'); },
      pause: async () => undefined,
      topActivity: async () => (locked ? null : { user: 0, component: 'com.whatsapp/.home.ui.HomeActivity' }),
      lockScreen: async () => ({ showing: locked, secure }),
      dismissLockScreen: async () => {
        steps.push('dismiss');
        if (!secure) locked = false;
      },
      waitFor: async <T>(probe: (all: UiNode[]) => T | null | undefined): Promise<T> => {
        const value = probe([node('fab', '', { clickable: true }), node('conversations_row_contact_name', 'Chat A'),
          node('menuitem_overflow', '', { desc: 'More options', clickable: true })]);
        if (value === null || value === undefined) throw new Error('timed out');
        return value;
      }
    };
    const journeys = new WhatsAppJourneys(ui as unknown as Ui, undefined, (line) => notes.push(line));
    const outcome = await journeys.open(0).then((screen) => screen.kind, (error: Error) => error.message);
    return { outcome, steps, notes };
  };
  const swipe = await run(false);
  assert.equal(swipe.outcome, 'home');
  assert.deepEqual(swipe.steps, ['start', 'dismiss', 'start']);
  assert.equal(swipe.notes.length, 1);
  const pin = await run(true);
  assert.match(pin.outcome, /did not come to the front: Android's lock screen asks for its PIN/);
  assert.deepEqual(pin.steps, ['start']);
});

test("Business's offer to take over WhatsApp's account names its number; the transfer is progress; its permission asks read as such", () => {
  const b = (id: string, text = '', extra: Partial<UiNode> = {}) => node(`com.whatsapp.w4b:id/${id}`, text, { pkg: 'com.whatsapp.w4b', ...extra });
  assert.deepEqual(classify([
    b('active_consumer_app_found_title', 'Use +351 911 111 111 for WhatsApp Business?'),
    b('use_consumer_app_info_button', 'Use +351 911 111 111', { clickable: true, cls: 'android.widget.Button', bounds: [80, 846, 640, 942] }),
    b('use_a_different_number', 'Use a different number', { clickable: true, cls: 'android.widget.Button', bounds: [80, 942, 640, 1038] })
  ]), { kind: 'other-app-found', digits: '351911111111' });
  assert.deepEqual(classify([b('', 'Check your username', { bounds: [96, 224, 624, 379] }), b('', 'someone27', { bounds: [176, 568, 377, 606] }),
    b('', '', { desc: 'Edit', clickable: true, bounds: [568, 539, 664, 635] }), b('next_button', '', { clickable: true, cls: 'android.view.View', bounds: [32, 1400, 688, 1496] })]),
  { kind: 'business-setup', action: 'next' });
  assert.equal(classify([b('restore_from_consumer_title', 'Transfer in progress'), b('restore_from_consumer_bottom_info', 'Transferring your chats and media…')]).kind,
    'transition');
  const ask = classify([
    b('permission_message', 'To show contacts information in your chats, allow WhatsApp Business access to your contacts.'),
    b('cancel', 'Not now', { clickable: true, cls: 'android.widget.Button', bounds: [214, 947, 391, 1043] }),
    b('submit', 'Continue', { clickable: true, cls: 'android.widget.Button', bounds: [391, 947, 576, 1043] })
  ]);
  assert.equal(ask.kind, 'app-permission');
});

test("Business registering the number WhatsApp holds on its Android user takes the account over, after granting what the move needs", async () => {
  // 12-06, GIZ: Business verifies that number only by taking WhatsApp's account over; typed, the number brings the offer back.
  let state: 'eula' | 'offer' | 'profile' = 'eula';
  const clicks: string[] = [];
  const grants: string[] = [];
  const b = (id: string, text = '', extra: Partial<UiNode> = {}) => node(`com.whatsapp.w4b:id/${id}`, text, { pkg: 'com.whatsapp.w4b', ...extra });
  const nodes = (): UiNode[] => state === 'eula'
    ? [b('eula_accept', 'Agree and continue', { clickable: true })]
    : state === 'offer'
      ? [b('use_consumer_app_info_button', 'Use +351 911 111 111', { clickable: true, cls: 'android.widget.Button', bounds: [80, 846, 640, 942] }),
        b('use_a_different_number', 'Use a different number', { clickable: true, cls: 'android.widget.Button', bounds: [80, 942, 640, 1038] })]
      : [b('', 'Business name', { bounds: [64, 773, 238, 805] }), b('biz_name_field', 'Giz', { editable: true, clickable: true, bounds: [32, 773, 688, 941] })];
  const ui = {
    startApp: async () => undefined,
    pause: async () => undefined,
    key: async () => undefined,
    topActivity: async () => ({ user: 10, component: 'com.whatsapp.w4b/com.whatsapp.Main' }),
    grant: async (user: number, app: { pkg: string }, permissions: string[]) => { grants.push(`${user} ${app.pkg} ${permissions.join(',')}`); },
    waitFor: async <T>(probe: (all: UiNode[]) => T | null | undefined): Promise<T> => {
      const value = probe(nodes());
      if (value === null || value === undefined) throw new Error('timed out');
      return value;
    },
    act: async (_pkg: string, kind: string, value: string, action: string) => {
      assert.equal(action, 'click');
      clicks.push(`${kind}:${value.split('/').pop()}`);
      if (state === 'eula' && value.endsWith('/eula_accept')) state = 'offer';
      else if (state === 'offer' && value.endsWith('/use_consumer_app_info_button')) {
        // Without both grants Business returns to its offer (12-06).
        if (grants.length < 2) return 'no-match';
        state = 'profile';
      } else return 'no-match';
      return 'done';
    }
  };
  const journeys = new WhatsAppJourneys(ui as unknown as Ui, undefined, undefined, APPS.business);
  assert.deepEqual(await journeys.startRegistration(10, false, '351911111111'), { kind: 'migrated' });
  assert.deepEqual(clicks, ['id:eula_accept', 'id:use_consumer_app_info_button']);
  assert.deepEqual(grants, [
    '10 com.whatsapp READ_MEDIA_IMAGES,READ_MEDIA_VIDEO,READ_MEDIA_AUDIO,READ_EXTERNAL_STORAGE',
    '10 com.whatsapp.w4b READ_MEDIA_IMAGES,READ_MEDIA_VIDEO,READ_MEDIA_AUDIO,READ_EXTERNAL_STORAGE,READ_CONTACTS,WRITE_CONTACTS'
  ]);
});

test("the app a move took the number from is restarted first: until it talks to the server it shows the account as before", async () => {
  // 12-06: WhatsApp kept showing GIZ's settings after Business took the account over; restarted, it showed the logout.
  let state: 'stale' | 'logout' | 'sheet' | 'eula' = 'stale';
  let acknowledged = false;
  const stops: string[] = [];
  const w = (id: string, text = '', extra: Partial<UiNode> = {}) => node(id, text, extra);
  const nodes = (): UiNode[] => state === 'stale'
    ? [w('fab', '', { desc: 'New chat', clickable: true }), w('conversations_row_contact_name', 'Someone')]
    : state === 'logout'
      ? [w('headline_text', "You've been logged out"), w('description_text', 'Your phone number is no longer registered with WhatsApp on this phone.'),
        w('re_login_button', 'Log back in', { clickable: true }), w('', '', { id: '', desc: 'Delete chats', clickable: true })]
      : state === 'sheet'
        ? [w('delete_chat_acknowledgement_container', 'I understand', { clickable: true, checked: acknowledged }),
          w('delete_chat_primary_button', 'Delete chats', { clickable: true, enabled: acknowledged })]
        : [w('eula_accept', 'Agree and continue', { clickable: true })];
  const ui = {
    startApp: async () => undefined,
    stopApp: async (user: number, app: { pkg: string }) => { stops.push(`${user} ${app.pkg}`); state = 'logout'; },
    pause: async () => undefined,
    key: async () => undefined,
    topActivity: async () => ({ user: 10, component: 'com.whatsapp/.Main' }),
    waitFor: async <T>(probe: (all: UiNode[]) => T | null | undefined): Promise<T> => {
      const value = probe(nodes());
      if (value === null || value === undefined) throw new Error('timed out');
      return value;
    },
    act: async (_pkg: string, kind: string, value: string) => {
      if (state === 'logout' && kind === 'desc' && value === 'Delete chats') state = 'sheet';
      else if (state === 'sheet' && value.endsWith('/delete_chat_acknowledgement_container')) acknowledged = true;
      else if (state === 'sheet' && value.endsWith('/delete_chat_primary_button') && acknowledged) state = 'eula';
      else return 'no-match';
      return 'done';
    }
  };
  const journeys = new WhatsAppJourneys(ui as unknown as Ui, undefined, undefined, APPS.whatsapp);
  assert.equal(await journeys.removeLoggedOutAccount(10, '351911111111', 'move'), 'removed');
  assert.deepEqual(stops, ['10 com.whatsapp']);
});

test("a multi-account app's logged-out account asks to be removed, naming its number", () => {
  const dialog = classify([
    node('dialog_title', 'Remove account from this device?'),
    node('dialog_message', '\u202a+49 151 2345 6789\u202c has been logged out of WhatsApp on this device. This might be because you registered it on another phone.'),
    node('remove_account_button', 'Remove account', { clickable: true }),
    node('log_back_in_button', 'Log back in', { clickable: true })
  ]);
  assert.deepEqual(dialog, { kind: 'account-logged-out', digits: '4915123456789' });
  const business = classify(['remove_account_button', 'log_back_in_button'].map((id) => node(`com.whatsapp.w4b:id/${id}`, '', { pkg: 'com.whatsapp.w4b' })));
  assert.deepEqual(business, { kind: 'account-logged-out', digits: '' });
});

test('an unknown screen summary carries no number', () => {
  const screen = classify([node('mystery', 'Call +49 151 2345 6789 now')]);
  assert.equal(screen.kind, 'unknown');
  assert.ok(screen.kind === 'unknown' && !/\d{5}/.test(screen.summary));
});

test('calling codes split numbers and redaction hides them', () => {
  assert.deepEqual(splitCallingCode('491511234567'), { countryCode: '49', nationalNumber: '1511234567' });
  assert.deepEqual(splitCallingCode('351912345678'), { countryCode: '351', nationalNumber: '912345678' });
  assert.equal(splitCallingCode('999123'), null);
  assert.ok(!/\d{6}/.test(redactNumbers('call +351 912 345 678 or ⁦+49 151 2345678⁩')));
});

test('inventory: slots, free-slot rules and what the device reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-inventory-'));
  try {
    const file = join(dir, 'inventory.json');
    const inventory = new Inventory(file, [0, 10]);
    assert.deepEqual(inventory.list().map((s) => s.key), ['u0a1', 'u0a2', 'u10a1', 'u10a2']);
    assert.equal(inventory.freeSlot(), undefined, 'nothing is free before the device was read');
    inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [{ name: 'Account B', digits: '492222222222' }] });
    inventory.recordApp({ androidUser: 10, app: 'whatsapp' }, { kind: 'fresh' });
    assert.equal(inventory.get('u0a1')?.number, '492222222222');
    assert.equal(inventory.freeSlot()?.key, 'u0a2', 'a second account needs a registered first one');
    assert.equal(inventory.freeSlot('u10a2'), undefined, 'a2 of a fresh app is not usable');
    assert.equal(inventory.freeSlot('u10a1')?.key, 'u10a1');
    // The number disappears from the app: logged out, not forgotten.
    inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [] });
    assert.equal(inventory.get('u0a1')?.state, 'logged-out');
    assert.equal(inventory.holding('492222222222')?.key, 'u0a1');
    // The app no longer holds it, so the slot can take a number again, as the app's only account.
    assert.equal(inventory.freeSlot('u0a1')?.key, 'u0a1');
    assert.notEqual(inventory.freeSlot()?.key, 'u0a1', 'only when asked for by key');
    assert.equal(inventory.otherRegistered({ key: 'u0a1', androidUser: 0, app: 'whatsapp' }), false);
    assert.equal(inventory.freeSlot('u0a2'), undefined, 'a2 needs another account in its app');
    // A restart forgets running jobs.
    inventory.update('u10a1', { state: 'registering', number: '491111111111' });
    assert.equal(new Inventory(file, [0, 10]).get('u10a1')?.state, 'unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inventory: WhatsApp Business slots come first, and a moved number is found where it is registered', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-inventory-'));
  try {
    const file = join(dir, 'inventory.json');
    const inventory = new Inventory(file, [0, 10], [0]);
    assert.deepEqual(inventory.list().map((s) => s.key), ['u0a1', 'u0a2', 'u0b1', 'u0b2', 'u10a1', 'u10a2']);
    assert.deepEqual(inventory.apps(), [{ androidUser: 0, app: 'whatsapp' }, { androidUser: 0, app: 'business' }, { androidUser: 10, app: 'whatsapp' }]);
    inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [
      { name: 'Account A', digits: '491111111111' }, { name: 'Account B', digits: '492222222222' }] });
    inventory.recordApp({ androidUser: 0, app: 'business' }, { kind: 'fresh' });
    inventory.recordApp({ androidUser: 10, app: 'whatsapp' }, { kind: 'fresh' });
    assert.equal(inventory.freeSlot()?.key, 'u0b1', 'Business first for a new account');
    assert.equal(inventory.freeSlot(undefined, 'whatsapp')?.key, 'u10a1');
    assert.equal(inventory.freeSlot('u0b2'), undefined, 'b2 needs a registered b1');
    assert.equal(inventory.otherRegistered({ key: 'u0b1', androidUser: 0, app: 'business' }), false, 'the other app does not count');
    // Only a full scan can confirm the other registration. A stored Business record alone cannot prove a move.
    inventory.update('u0b1', { state: 'registered', number: '492222222222', profileName: 'Account B' });
    inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [{ name: 'Account A', digits: '491111111111' }] });
    assert.deepEqual([inventory.get('u0a2')?.state, inventory.get('u0a2')?.number], ['logged-out', '492222222222']);
    assert.equal(inventory.holding('492222222222')?.key, 'u0b1');
    // A number gone without being registered elsewhere here stays on record as logged out.
    inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [] });
    assert.deepEqual([inventory.get('u0a1')?.state, inventory.get('u0a1')?.number], ['logged-out', '491111111111']);
    assert.equal(inventory.get('u0b1')?.app, 'business');
    // Without PRIMARY_DEVICE_BUSINESS_USERS the recorded Business slots stay: the record says the app is there (12-07).
    const again = new Inventory(file, [0, 10]);
    assert.deepEqual([again.get('u0b1')?.app, again.get('u0b1')?.number], ['business', '492222222222']);
    assert.equal(again.get('u10b1'), undefined);
    // The device shows Business on user 10 too (a hello): its slots are added, and nothing else changes.
    again.addApps([{ androidUser: 10, app: 'business' }, { androidUser: 0, app: 'business' }, { androidUser: 12, app: 'business' }]);
    assert.deepEqual(again.list().map((s) => s.key), ['u0a1', 'u0a2', 'u0b1', 'u0b2', 'u10a1', 'u10a2', 'u10b1', 'u10b2']);
    assert.equal(new Inventory(file, [0, 10]).get('u10b2')?.state, 'unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('screens: WhatsApp Business reads like WhatsApp under its own package', () => {
  const b = (id: string, text = '', extra: Partial<UiNode> = {}) => node(`com.whatsapp.w4b:id/${id}`, text, { pkg: 'com.whatsapp.w4b', ...extra });
  assert.equal(classify([b('eula_accept', 'Agree and continue', { clickable: true })]).kind, 'eula');
  assert.equal(classify([b('registration_qr'), b('menuitem_overflow', '', { desc: 'More options', clickable: true })]).kind, 'companion');
  // Business's popup rows are not clickable; they still read as a menu.
  const menu = classify([b('title', 'Help', { bounds: [352, 211, 680, 254] }), b('title', 'Register new account', { bounds: [352, 307, 680, 350] })]);
  assert.deepEqual(menu, { kind: 'menu', items: ['Help', 'Register new account'] });
  assert.equal(classify([b('registration_cc', 'Country code, none selected', { editable: true }), b('registration_phone', 'Phone number', { editable: true })]).kind, 'phone-entry');
  assert.deepEqual(classify([
    b('', 'Business name', { editable: true, bounds: [40, 400, 680, 460] }),
    b('', 'Choose a category', { clickable: true, bounds: [40, 500, 680, 560] }),
    b('button_view', 'Next', { clickable: true, bounds: [32, 1376, 688, 1472] })
  ]), { kind: 'business-profile', category: 'Choose a category' });
  assert.deepEqual(classify([b('', 'Grow your business with a catalogue', { bounds: [40, 300, 680, 360] }),
    b('', 'Not now', { clickable: true, cls: 'android.widget.Button', bounds: [40, 1300, 680, 1380] })]), { kind: 'offer', skip: 'Not now' });
  // The chat list's own "Not now" banner leaves it the chat list.
  assert.equal(classify([b('fab', '', { clickable: true }), b('', 'Not now', { clickable: true, bounds: [40, 900, 300, 960] })]).kind, 'home');
});

function call(socket: string, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const movedDigits = '491511234567';
const previousCheck = '2026-12-08T17:26:00.366Z';
const reclaim = { source: 'u10a1', destination: 'u10b1', number: movedDigits, checkedAt: previousCheck, deleteLocalChats: true } as const;

function moveFixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pd-moved-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'inventory.json');
  const inventory = new Inventory(file, [10], [10]);
  inventory.update('u10a1', { state: 'logged-out', number: movedDigits, profileName: 'Moved', checkedAt: previousCheck });
  inventory.update('u10a2', { state: 'free' });
  inventory.update('u10b1', { state: 'registered', number: movedDigits, profileName: 'Moved' });
  const calls: string[] = [];
  const source = {
    confirmEmptyInFront: async (user: number) => { assert.equal(user, 10); calls.push('empty'); },
    accounts: async (): Promise<Array<{ name: string; digits: string }>> => { throw new JourneyError('Logged out', 'logged-out'); },
    removeLoggedOutAccount: async (user: number, number: string, mode: string) => {
      assert.equal(user, 10);
      assert.equal(number, movedDigits);
      calls.push(mode);
      return 'removed';
    }
  };
  const target = {
    activeProfile: async () => { calls.push('profile'); return { phoneDigits: movedDigits }; },
    accounts: async () => [{ name: 'Moved', digits: movedDigits }]
  };
  const adb = { ensureConnected: async () => 'device' };
  const journeys = { forApp: (app: string) => app === 'business' ? target : source };
  const service = new PrimaryDeviceService(adb as never, journeys as never, inventory, 'test', join(dir, 'journal.log'));
  return { service, inventory, file, source, target, calls, dir };
}

test('reclaim only the approved old copy after reading the destination profile, and persist the vacancy', async t => {
  const { service, inventory, file, calls } = moveFixture(t);
  const destination = inventory.get(reclaim.destination);
  assert.deepEqual(await service.reclaimMoved(reclaim), { state: 'free', source: reclaim.source, outcome: 'removed' });
  assert.deepEqual(calls, ['profile', 'single']);
  const restarted = new Inventory(file, [10], [10]);
  assert.equal(restarted.freeSlot()?.key, reclaim.source);
  assert.equal(restarted.get(reclaim.source)?.number, null);
  assert.equal(restarted.get(reclaim.source)?.profileName, null);
  assert.deepEqual(restarted.holding(movedDigits), destination);
  await assert.rejects(service.reclaimMoved(reclaim), /isolated/);
  assert.deepEqual(calls, ['profile', 'single']);
});

test('an interrupted removal can only be reconciled after read-only foreground verification', async t => {
  const { service, inventory, calls, dir, source } = moveFixture(t);
  const server = createPrimaryDeviceServer(service);
  const socket = join(dir, 'device.sock');
  await listen(server, socket);
  t.after(() => { server.close(); });
  const post = (body: object) => call(socket, 'POST', '/inventory/reclaim-moved', JSON.stringify(body));
  const { source: old, destination, checkedAt, number } = reclaim;
  const input = { source: old, destination, checkedAt, number, confirmEmptyOnly: true };
  assert.equal((await post({ ...input, deleteLocalChats: true })).status, 400);
  const check = source.confirmEmptyInFront;
  source.confirmEmptyInFront = async () => { throw new JourneyError('Other app', 'identity'); };
  assert.equal((await post(input)).status, 409);
  assert.equal(inventory.get(old)?.state, 'logged-out');
  source.confirmEmptyInFront = check;
  assert.equal((await post(input)).status, 200);
  assert.equal(inventory.get(old)?.state, 'free');
  assert.equal(inventory.get(destination)?.state, 'registered');
  assert.deepEqual(calls, ['empty']);
});

test('reject stale, shared, uncertain or incomplete cleanup requests without touching Android', async t => {
  const { service, inventory, calls, dir } = moveFixture(t);
  const server = createPrimaryDeviceServer(service);
  const socket = join(dir, 'device.sock');
  await listen(server, socket);
  t.after(() => { server.close(); });
  for (const deleteLocalChats of [undefined, false, 'true']) {
    const response = await call(socket, 'POST', '/inventory/reclaim-moved', JSON.stringify({ ...reclaim, deleteLocalChats }));
    assert.equal(response.status, 400);
    assert.ok(!response.text.includes(movedDigits));
  }
  await assert.rejects(service.reclaimMoved({ ...reclaim, checkedAt: new Date().toISOString() }), /isolated/);
  await assert.rejects(service.reclaimMoved({ ...reclaim, number: '491511234568' }), /isolated/);
  for (const state of ['registered', 'unknown', 'banned', 'registering', 'logged-out'] as const) {
    inventory.update('u10a2', { state });
    await assert.rejects(service.reclaimMoved(reclaim), /isolated/);
  }
  inventory.update('u10a2', { state: 'free' });
  inventory.update('u10b1', { state: 'logged-out' });
  await assert.rejects(service.reclaimMoved(reclaim), /isolated/);
  assert.deepEqual(calls, []);
});

test('refuse a different active number, an unreadable profile or an unconfirmed removal', async t => {
  const { service, inventory, calls, source, target } = moveFixture(t);
  target.activeProfile = async () => ({ phoneDigits: '491511234568' });
  await assert.rejects(service.reclaimMoved(reclaim), /does not match/);
  target.activeProfile = async () => { throw new JourneyError('Not reachable'); };
  await assert.rejects(service.reclaimMoved(reclaim), /Could not verify/);
  assert.deepEqual(calls, []);
  target.activeProfile = async () => ({ phoneDigits: movedDigits });
  source.removeLoggedOutAccount = async () => { throw new JourneyError('Still present'); };
  await assert.rejects(service.reclaimMoved(reclaim), /Could not verify/);
  assert.equal(inventory.get(reclaim.source)?.state, 'logged-out');
  assert.equal(inventory.get(reclaim.destination)?.state, 'registered');
});

test('the lock prevents registration or a second deletion between profile proof and cleanup', async t => {
  const { service, target, calls } = moveFixture(t);
  target.activeProfile = async () => {
    await assert.rejects(service.reclaimMoved(reclaim), /busy/);
    assert.throws(() => service.register(movedDigits, 'Moved', reclaim.source), /being cleared/);
    return { phoneDigits: movedDigits };
  };
  await service.reclaimMoved(reclaim);
  assert.deepEqual(calls, ['single']);
});

test('a ban survives even if a different app shows the same number', async t => {
  const { service, inventory, source } = moveFixture(t);
  inventory.update(reclaim.source, { state: 'banned' });
  await service.verifyInventory();
  source.accounts = async () => [];
  await service.verifyInventory();
  assert.equal(inventory.get(reclaim.source)?.state, 'banned');
  await assert.rejects(service.reclaimMoved(reclaim), /isolated/);
});

test('ordinary scans never authorize deleting local chats, and registration cannot take another number’s recovery slot', async t => {
  const { service, inventory, calls } = moveFixture(t);
  await service.verifyInventory();
  assert.equal(inventory.get(reclaim.source)?.state, 'logged-out');
  assert.throws(() => service.register('491511234568', 'Other', reclaim.source), /not free/);
  assert.deepEqual(calls, []);
});

test('scan releases a moved, absent number only after reading both apps, in either order', async t => {
  for (const reversed of [false, true]) {
    const { service, inventory, source, target, calls } = moveFixture(t);
    if (reversed) {
      const apps = inventory.apps();
      inventory.apps = () => [...apps].reverse();
    }
    source.accounts = async () => [];
    const read = target.accounts;
    target.accounts = async () => { throw new JourneyError('Destination offline'); };
    await service.verifyInventory();
    assert.equal(inventory.get(reclaim.source)?.state, 'logged-out');
    target.accounts = read;
    await service.verifyInventory();
    assert.equal(inventory.get(reclaim.source)?.state, 'free');
    assert.equal(inventory.get(reclaim.destination)?.state, 'registered');
    assert.deepEqual(calls, []);
  }
});

test('a numbered logout dialog waits for a verified destination and a successful source reread', async t => {
  const { service, inventory, source, target, calls } = moveFixture(t);
  source.accounts = async () => {
    if (!calls.length) throw new JourneyError('Remove account', 'account-logged-out', movedDigits);
    return [];
  };
  const read = target.accounts;
  target.accounts = async () => { throw new JourneyError('Destination offline'); };
  await service.verifyInventory();
  assert.deepEqual(calls, []);
  target.accounts = read;
  await service.verifyInventory();
  assert.deepEqual(calls, ['numbered']);
  assert.equal(inventory.get(reclaim.source)?.state, 'free');
});

test('server: validates input without echoing it, refuses numbers it does not hold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-server-'));
  const adb = { ensureConnected: async () => 'device' as const };
  const journeys = {};
  const inventory = new Inventory(join(dir, 'inventory.json'), [0]);
  const service = new PrimaryDeviceService(adb as never, journeys as never, inventory, 'test', join(dir, 'journal.log'));
  const server = createPrimaryDeviceServer(service);
  const socket = join(dir, 'pd.sock');
  await listen(server, socket);
  try {
    const secret = '491511234567';
    const invalid = await call(socket, 'POST', '/link-code', JSON.stringify({ number: secret, code: 'short!' }));
    assert.equal(invalid.status, 400);
    assert.ok(!invalid.text.includes(secret) && !invalid.text.includes('short!'));
    assert.equal((await call(socket, 'POST', '/link-code', '{not json')).status, 400);
    assert.equal((await call(socket, 'POST', '/link-code', JSON.stringify({ pad: 'x'.repeat(20_000) }))).status, 413);
    const refused = await call(socket, 'POST', '/link-code', JSON.stringify({ number: secret, code: 'ABCD-EFGH' }));
    assert.equal(refused.status, 200);
    assert.deepEqual(JSON.parse(refused.text), { result: 'refused', reason: 'not-held', message: 'No slot on the primary device holds this number.' });
    const missing = await call(socket, 'GET', `/nothing/${secret}`);
    assert.equal(missing.status, 404);
    assert.ok(!missing.text.includes(secret));
    const slots = JSON.parse((await call(socket, 'GET', '/inventory')).text).slots as Array<{ key: string }>;
    assert.deepEqual(slots.map((s) => s.key), ['u0a1', 'u0a2']);
    // No free slot is known until the device was read.
    assert.equal((await call(socket, 'POST', '/registrations', JSON.stringify({ number: secret, displayName: 'New bot' }))).status, 409);
    const journal = existsSync(join(dir, 'journal.log')) ? readFileSync(join(dir, 'journal.log'), 'utf8') : '';
    assert.ok(!journal.includes(secret));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("showing an account turns Android's on-screen keyboard off on every Android user, once", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-keyboard-'));
  const calls: string[] = [];
  const adb = {
    ensureConnected: async () => 'device' as const,
    shell: async (args: string[]) => ({
      code: 0, stderr: '',
      stdout: args.join(' ') === 'pm list users' ? 'Users:\n\tUserInfo{0:Owner:c13} running\n\tUserInfo{10:Second:1030} running\n' : ''
    }),
    shellOk: async (args: string[]) => {
      calls.push(args.join(' '));
      if (args[0] === 'ime') return 'com.android.inputmethod.latin/.LatinIME\n';
      if (args.join(' ') === 'settings put --user 10 secure show_ime_with_hard_keyboard 0' && calls.filter((c) => c === args.join(' ')).length === 1) throw new Error('adb shell settings exited 1');
      return '';
    }
  };
  const shown: number[] = [];
  const journeys = { forApp: () => ({ present: async (androidUser: number) => { shown.push(androidUser); } }) };
  const inventory = new Inventory(join(dir, 'inventory.json'), [0, 10]);
  inventory.update('u0a1', { number: '491511234567', state: 'registered' });
  const service = new PrimaryDeviceService(adb as never, journeys as never, inventory, 'test', join(dir, 'journal.log'));
  try {
    await service.showAccount('491511234567');
    await service.showAccount('491511234567');
    const once = (user: number) => [
      `settings put --user ${user} secure show_ime_with_hard_keyboard 0`,
      `ime list -s -a --user ${user}`,
      `pm disable-user --user ${user} com.android.inputmethod.latin`
    ];
    // User 10 failed the first time (journaled, the account still showed) and is tried again on the next show.
    assert.deepEqual(calls, [...once(0), `settings put --user 10 secure show_ime_with_hard_keyboard 0`, ...once(10)]);
    assert.deepEqual(shown, [0, 0]);
    const journal = readFileSync(join(dir, 'journal.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { op: string; outcome: string });
    assert.deepEqual(journal.map((entry) => `${entry.op} ${entry.outcome}`), ['soft-keyboard omitted', 'soft-keyboard failed', 'soft-keyboard omitted']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// `logcat -v epoch` as the primary device writes it (12-08); the failure is the one every new buffer hit from
// 19:32Z after the GPU hang at 19:16Z.
const FAILED = (epoch: number) => `         ${epoch}.017   163   163 E GraphicBufferAllocator: Failed to allocate (720 x 1600) layerCount 1 format 1 usage 1b00: 5`;
const graphicsOut = (androidSeconds: number, failures: number[]) =>
  [`graphics-check up=${460000 + androidSeconds}.77 init=${460000}000000000`, ...failures.map(FAILED)].join('\n') + '\n';

test('graphics: reads Android\'s age and the allocator\'s failures from the check', () => {
  assert.deepEqual(parseGraphicsReading(graphicsOut(777, [])), { androidSeconds: 777, failures: [] });
  const reading = parseGraphicsReading(graphicsOut(4000, [1796772813, 1796772873])
    + '         1796772880.100   163   163 E GraphicBufferAllocator: something else\n');
  assert.deepEqual(reading, { androidSeconds: 4000, failures: [1796772813, 1796772873] });
  assert.throws(() => parseGraphicsReading('sh: logcat: not found\n'), /did not answer/);
  // One shell command for adb (it joins its arguments); the window is the watch's.
  assert.match(GRAPHICS_SCRIPT, /-s GraphicBufferAllocator:E/);
  assert.match(GRAPHICS_SCRIPT, /\$\(\(\$\(date \+%s\) - 300\)\)/);
});

test('graphics: failing after two checks in a row, never in the first minutes of an Android start, ok at the first clean check', async () => {
  const outputs: Array<string | Error> = [];
  const commands: string[][] = [];
  const adb = {
    shell: async (args: string[]) => {
      commands.push(args);
      const next = outputs.shift();
      if (next instanceof Error) throw next;
      return { code: 0, stdout: next ?? '', stderr: '' };
    }
  };
  const journal: string[] = [];
  const changes: Array<string | null> = [];
  const watch = new GraphicsWatch(adb as never, (outcome, detail) => journal.push(`${outcome}: ${detail}`), (problem) => changes.push(problem), () => Date.UTC(2026, 11, 8, 19, 40));
  const failing = [1796766720, 1796766780, 1796766840];
  assert.equal(watch.status().state, 'unknown');

  // A young Android fails a buffer or more while its display comes up: not judged.
  outputs.push(graphicsOut(120, failing), graphicsOut(200, failing));
  await watch.check();
  assert.equal((await watch.check()).state, 'ok');

  // One failing check is not enough; the second in a row is.
  outputs.push(graphicsOut(4000, failing), graphicsOut(4060, [...failing, 1796766900]));
  assert.equal((await watch.check()).state, 'ok');
  const status = await watch.check();
  assert.equal(status.state, 'failing');
  assert.equal(status.failures, 4);
  assert.equal(status.since, new Date(1796766720 * 1000).toISOString());
  assert.equal(changes.length, 1);
  assert.match(changes[0]!, /^Android cannot draw its screen: its graphics buffers keep failing since \d\d:\d\d UTC\. The host restarts Android/);
  assert.equal(watch.problem(), changes[0]);
  assert.equal(journal.length, 1);
  assert.match(journal[0]!, /^failing: 4 graphics buffers failed in 300 s, since /);

  // adb gone (Android restarting): the state stays; the error is kept.
  outputs.push(new Error('adb shell timed out after 20000 ms'));
  const unread = await watch.check();
  assert.equal(unread.state, 'failing');
  assert.equal(unread.error, 'adb shell timed out after 20000 ms');
  assert.equal(unread.since, status.since);

  // Still failing: no new report; then the first clean check.
  outputs.push(graphicsOut(4180, failing), graphicsOut(4240, [1796766900]));
  assert.equal((await watch.check()).state, 'failing');
  assert.equal(changes.length, 1);
  const clean = await watch.check();
  assert.equal(clean.state, 'ok');
  assert.equal(clean.since, null);
  assert.deepEqual(changes, [changes[0], null]);
  assert.match(journal.at(-1)!, /^recovered: /);
  assert.equal(watch.problem(), null);
  assert.ok(commands.every((c) => c.length === 1 && c[0] === GRAPHICS_SCRIPT));
});

test('server: GET /graphics answers the watch\'s status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-graphics-'));
  const inventory = new Inventory(join(dir, 'inventory.json'), [0]);
  const service = new PrimaryDeviceService({} as never, {} as never, inventory, 'test', join(dir, 'journal.log'));
  const status = { state: 'failing' as const, since: '2026-12-08T19:32:11.000Z', failures: 5, androidSeconds: 9000, checkedAt: '2026-12-08T22:00:00.000Z', error: null };
  const server = createPrimaryDeviceServer(service, undefined, { status: () => status });
  const socket = join(dir, 'pd.sock');
  await listen(server, socket);
  try {
    const answer = await new Promise<{ status: number; json: unknown }>((resolve, reject) => {
      const req = request({ socketPath: socket, path: '/graphics', method: 'GET' }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.deepEqual(answer, { status: 200, json: status });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
