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
import { Inventory } from '../../../packages/primary-device/src/inventory';
import { classify } from '../../../packages/primary-device/src/screens';
import { createPrimaryDeviceServer, listen } from '../../../packages/primary-device/src/server';
import { PrimaryDeviceService } from '../../../packages/primary-device/src/service';
import type { UiNode } from '../../../packages/primary-device/src/ui';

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

test('ban and logout texts are recognised and redacted', () => {
  const banned = classify([node('', 'This account +49 151 2345 6789 is not allowed to use WhatsApp.')]);
  assert.equal(banned.kind, 'banned');
  assert.ok(banned.kind === 'banned' && !/\d{4}/.test(banned.message));
  assert.equal(classify([node('', 'Your phone number is no longer registered with WhatsApp on this phone.')]).kind, 'logged-out');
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
    inventory.recordUser(0, { kind: 'accounts', accounts: [{ name: 'Account B', digits: '492222222222' }] });
    inventory.recordUser(10, { kind: 'fresh' });
    assert.equal(inventory.get('u0a1')?.number, '492222222222');
    assert.equal(inventory.freeSlot()?.key, 'u0a2', 'a second account needs a registered first one');
    assert.equal(inventory.freeSlot('u10a2'), undefined, 'a2 of a fresh app is not usable');
    assert.equal(inventory.freeSlot('u10a1')?.key, 'u10a1');
    // The number disappears from the app: logged out, not forgotten.
    inventory.recordUser(0, { kind: 'accounts', accounts: [] });
    assert.equal(inventory.get('u0a1')?.state, 'logged-out');
    assert.equal(inventory.holding('492222222222')?.key, 'u0a1');
    // The app no longer holds it, so the slot can take a number again, as the app's only account.
    assert.equal(inventory.freeSlot('u0a1')?.key, 'u0a1');
    assert.notEqual(inventory.freeSlot()?.key, 'u0a1', 'only when asked for by key');
    assert.equal(inventory.otherRegistered({ key: 'u0a1', androidUser: 0 }), false);
    assert.equal(inventory.freeSlot('u0a2'), undefined, 'a2 needs another account in its app');
    // A restart forgets running jobs.
    inventory.update('u10a1', { state: 'registering', number: '491111111111' });
    assert.equal(new Inventory(file, [0, 10]).get('u10a1')?.state, 'unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
