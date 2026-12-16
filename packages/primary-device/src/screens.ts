import { digitsOf, redactNumbers } from '../../primary-device-protocol/src';
import type { UiNode } from './ui';

/**
 * What WhatsApp for Android (or WhatsApp Business) is showing, read from one snapshot. Pure, so
 * recorded snapshots test it. Ids and wording come from WhatsApp 2.26 on Android 13 (12-05) and
 * Business 2.26.48 (12-06, same ids under its own package); when WhatsApp changes them, the
 * screen becomes `unknown` and journeys stop instead of guessing.
 */
export type Screen =
  | { kind: 'transition' }
  | { kind: 'rom-alert' }
  | { kind: 'permission' }
  | { kind: 'code-sheet'; code: string | null }
  | { kind: 'confirm-number' }
  | { kind: 'dialog'; title: string; message: string; buttons: string[] }
  | { kind: 'restriction'; type: 'warning' | 'linked' | 'temporary'; active: boolean; remainingSeconds?: number }
  | { kind: 'banned'; message: string }
  | { kind: 'logged-out'; message: string }
  /**
   * A multi-account app whose active account WhatsApp logged out, e.g. after the number was registered in the other app:
   * "Remove account from this device?" with Remove account / Log back in (12-06). `digits`: the number its message names.
   */
  | { kind: 'account-logged-out'; digits: string }
  | { kind: 'menu'; items: string[] }
  | { kind: 'eula'; addAccount: boolean }
  | { kind: 'companion' }
  /** Registration found the other WhatsApp on this device and offers its number ("Use … for WhatsApp Business?"). */
  | { kind: 'other-app-found'; digits: string }
  | { kind: 'app-permission'; message: string }
  /** The number form's "Continue with" dialog, offering a number it found; Cancel leaves the form empty. */
  | { kind: 'number-hint' }
  /** "Verified: your number has been securely verified on this device": no code is needed; Continue goes on. */
  | { kind: 'verified' }
  | { kind: 'phone-entry' }
  | { kind: 'verify'; channel: 'whatsapp-other-device' | 'sms' | 'voice' | 'unknown'; destination: string | null }
  | { kind: 'verifying' }
  | { kind: 'pin' }
  | { kind: 'allow-access' }
  | { kind: 'profile-name' }
  /** Business only, after the code: the business name, and a category when `category` names its field. */
  | { kind: 'business-profile'; category: string | null }
  /**
   * A step of Business's profile setup after verification (12-06): `category` ticks Other Business, `hours` chooses
   * Always open (a bot answers at any hour), `next` confirms, `skip` leaves the picture, address or description empty,
   * `done` closes the preview. Each step ends with the button its action names.
   */
  | { kind: 'business-setup'; action: 'category' | 'hours' | 'next' | 'skip' | 'done' }
  /** A full screen that offers something optional (Business tools, a catalogue, a backup): `skip` is its way past. */
  | { kind: 'offer'; skip: string }
  | { kind: 'email' }
  | { kind: 'home'; restricted: boolean }
  | { kind: 'settings'; activeName: string }
  | { kind: 'account-settings' }
  | { kind: 'account-switcher'; accounts: Array<{ name: string; digits: string }> }
  | { kind: 'profile'; name: string | null; phoneDigits: string | null }
  | { kind: 'linked-devices'; devices: Array<{ name: string; status: string }> }
  /**
   * Business, once a new linked device has logged in (12-06): it asks for the device's name ("Customers won't see it").
   * `fieldText`: the text its field shows now (its hint while empty), which selects the field.
   */
  | { kind: 'device-name'; fieldText: string }
  | { kind: 'link-scanner' }
  | { kind: 'enter-link-code'; filled: string[] }
  | { kind: 'unknown'; summary: string };

const W = 'com.whatsapp:id/';
const BUSINESS_IDS = 'com.whatsapp.w4b:id/';
const SKIP_WORDS = ['Not now', 'Skip', 'Maybe later', 'Later', 'No thanks'];

/**
 * The nodes of one WhatsApp app and of the system (permission dialogs). Both apps share view ids once
 * `sameIds` maps them, so without this a journey in one app would read the other app's screen as its own
 * when that app is in front (12-06: Business closed by BACK showed WhatsApp's Settings underneath).
 */
export function ownNodes(nodes: UiNode[], pkg: string): UiNode[] {
  return nodes.filter((n) => n.pkg === pkg || !n.pkg.startsWith('com.whatsapp'));
}

/** WhatsApp Business uses WhatsApp's view ids under its own package: read both the same way. */
export function sameIds(nodes: UiNode[]): UiNode[] {
  return nodes.map((n) => (n.id.startsWith(BUSINESS_IDS) ? { ...n, id: W + n.id.slice(BUSINESS_IDS.length) } : n));
}

export interface Display {
  width: number;
  height: number;
}

export function classify(raw: UiNode[], display: Display = { width: 720, height: 1600 }): Screen {
  const all = sameIds(raw);
  const visible = all.filter((n) => onDisplay(n, display));
  const has = (id: string) => visible.some((n) => n.id === W + id);
  const hidden = (id: string) => !has(id) && all.some((n) => n.id === W + id);
  const text = (pattern: RegExp) => visible.find((n) => pattern.test(n.text));

  // Key elements that exist but are not yet on the display: WhatsApp is still animating.
  if (['me_tab_profile_info_name', 'profile_settings_row_text', 'link_device_button', 'verify_sms_code_input', 'registration_phone']
    .some(hidden)) {
    return { kind: 'transition' };
  }

  // "Logging in…" while a new linked device finishes its first sync: progress, not a screen of its own (12-06).
  if (visible.some((n) => n.id === W + 'progress_dialog_message' && /(…|\.\.\.)\s*$/.test(n.text.trim()))) return { kind: 'transition' };
  // Business copying the chats of the account it takes over from WhatsApp ("Transfer in progress", 12-06).
  if (has('restore_from_consumer_title')) return { kind: 'transition' };
  // Switching to an account, or to the one "Add account" creates, shows a placeholder chat list first (12-06).
  if (has('conversation_list_shimmer') || visible.some((n) => n.id.startsWith(W + 'account_switching_shimmer'))) return { kind: 'transition' };

  // The number form opens a "Continue with <number> / Enter different number" dialog with no alert title (12-06).
  if (visible.some((n) => n.id.startsWith(W + 'phone_number_prefill_hint'))) return { kind: 'number-hint' };

  // Overlays first: they sit above whatever screen is underneath. WhatsApp titles its dialogs with
  // android:id/alertTitle, Business with its own alertTitle id (12-06); the ROM alert is known by its message.
  const alertTitle = visible.find((n) => n.id === 'android:id/alertTitle' || n.id === W + 'alertTitle');
  const alertMessage = visible.find((n) => n.id === 'android:id/message');
  if (alertMessage && /custom ROM/i.test(alertMessage.text)) return { kind: 'rom-alert' };
  if (has('remove_account_button') && has('log_back_in_button')) {
    const message = visible.find((n) => n.id === W + 'dialog_message')?.text ?? '';
    return { kind: 'account-logged-out', digits: digitsOf(/\+?\d(?:[\W_]{0,3}\d){7,}/.exec(message)?.[0] ?? '') };
  }
  if (visible.some((n) => /:id\/permission_allow_button$/.test(n.id))) return { kind: 'permission' };
  const sheet = visible.findIndex((n) => n.text.startsWith('Enter this verification code on your new phone'));
  if (sheet >= 0) {
    const digits = visible.slice(sheet + 1, sheet + 14).filter((n) => /^\d$/.test(n.text)).map((n) => n.text);
    return { kind: 'code-sheet', code: digits.length >= 6 ? digits.slice(0, 6).join('') : null };
  }
  if (has('confirm_phone_number_text_view')) return { kind: 'confirm-number' };
  // Business verifies a number that WhatsApp on this device holds without any code (12-06).
  if (has('secure_verification_image') || (has('continue_button') && visible.some((n) => n.id === W + 'dialog_title' && n.text === 'Verified'))) {
    return { kind: 'verified' };
  }

  // Never interpret a chat message or a conversation preview as enforcement.
  const conversation = visible.some(n => /:id\/(?:message_text|entry|conversations_row_message|conversation_contact_name)$/.test(n.id));
  const title = visible.find(n => /^(?:your account (?:is restricted right now|may be restricted soon|is no longer restricted)|temporarily banned)$/i.test(n.text.trim()));
  if (title && !conversation) {
    const type = /soon/i.test(title.text) ? 'warning' : /banned/i.test(title.text) ? 'temporary' : 'linked';
    const active = !/no longer/i.test(title.text);
    const clock = visible.map(n => /^(\d{1,3}):([0-5]\d):([0-5]\d)$/.exec(n.text.trim())).find(Boolean);
    const seconds = clock ? Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]) : 0;
    if (seconds || !active || text(/spam|bulk messaging|start new chats|restriction (?:ends|is lifted)/i)) {
      return { kind: 'restriction', type, active, ...(seconds && active ? { remainingSeconds: seconds } : {}) };
    }
  }
  const banned = !conversation && text(/(?:this (?:account|phone number) can['’]t use WhatsApp)|not allowed to use WhatsApp|can no longer use WhatsApp|account (has been|is) banned/i);
  if (banned) return { kind: 'banned', message: redactNumbers(banned.text).slice(0, 200) };
  const loggedOut = text(/no longer registered with WhatsApp on this phone|logged out of this phone/i);
  if (loggedOut) return { kind: 'logged-out', message: redactNumbers(loggedOut.text).slice(0, 200) };

  if (alertMessage) {
    const buttons = visible.filter((n) => /^android:id\/button[123]$/.test(n.id)).map((n) => n.text);
    // A progress dialog ("Connecting…", "Please wait…") has no buttons: WhatsApp is working, it refused nothing (12-06).
    if (!buttons.length && !alertTitle && /(…|\.\.\.)\s*$/.test(alertMessage.text.trim())) return { kind: 'transition' };
    return {
      kind: 'dialog',
      title: redactNumbers(alertTitle?.text ?? ''),
      message: redactNumbers(alertMessage.text).slice(0, 300),
      buttons
    };
  }

  // A popup menu: plain `title` rows without the screen's toolbar ids.
  const menuItems = visible.filter((n) => n.id === W + 'title').map((n) => n.text);
  if (menuItems.length >= 2 && !has('toolbar_title_text_v2') && !has('register_phone_toolbar_title')) {
    return { kind: 'menu', items: menuItems };
  }

  if (has('eula_accept')) return { kind: 'eula', addAccount: visible.some((n) => n.text === 'Add an account') };
  // Business, after its EULA or after the number, when WhatsApp on the same Android user holds a number as its active
  // account (12-06): "Use <number> for WhatsApp Business?" moves that account over with its chats. `digits` is the
  // number it offers; a journey registering that number has to take it (typing it brings the offer back).
  if (has('use_a_different_number')) {
    return { kind: 'other-app-found', digits: digitsOf(visible.find((n) => n.id === W + 'use_consumer_app_info_button')?.text ?? '') };
  }
  if (has('registration_qr') || visible.some((n) => n.text === 'Link as companion device')) return { kind: 'companion' };
  if (has('registration_phone')) return { kind: 'phone-entry' };
  if (has('verify_sms_code_input')) return verifyScreen(visible);
  if (visible.some((n) => n.text === 'Verifying…' || n.text === 'Verifying...')) return { kind: 'verifying' };
  if (text(/two-step verification|enter your PIN/i) && visible.some((n) => n.editable)) return { kind: 'pin' };
  if (has('secondary_button') && visible.some((n) => n.text === 'Allow access')) return { kind: 'allow-access' };
  // Business's profile setup after verification (Compose screens under RegisterName, 12-06).
  const idStarts = (prefix: string) => visible.some((n) => n.id.startsWith(W + prefix));
  if (idStarts('smb_profile_biz_category_creation')) return { kind: 'business-setup', action: 'category' };
  if (has('biz_hours_always_open_option')) return { kind: 'business-setup', action: 'hours' };
  if (idStarts('profile_creation_select_hours') && has('next_button')) return { kind: 'business-setup', action: 'next' };
  if (has('done_button') && visible.some((n) => n.text === 'Preview your profile')) return { kind: 'business-setup', action: 'done' };
  // An account with a WhatsApp username: Business shows it to keep or edit (12-06, MAG). Next keeps it.
  if (has('next_button') && visible.some((n) => n.text === 'Check your username')) return { kind: 'business-setup', action: 'next' };
  if (has('skip_button') && has('next_button')) return { kind: 'business-setup', action: 'skip' };
  const businessName = visible.find((n) => /business name/i.test(n.text) || /business name/i.test(n.desc));
  // Settings and the profile page of a registered Business show its name too, never as a form.
  const registered = ['me_tab_profile_info_name', 'profile_info_name', 'profile_settings_row_text', 'fab', 'conversations_row_contact_name'].some(has);
  if (businessName && !registered && visible.some((n) => n.editable)) {
    const category = visible.find((n) => n.clickable && /categor/i.test(`${n.text} ${n.desc}`));
    return { kind: 'business-profile', category: category ? (category.text || category.desc) : null };
  }
  if (has('registration_name')) return { kind: 'profile-name' };
  if (has('register_email_skip')) return { kind: 'email' };

  // The account sheet: "Add WhatsApp account" shows only while the app holds one account; a
  // full app shows its two account rows (name plus number) under a Dismiss handle.
  const accounts = switcherAccounts(visible);
  if (visible.some((n) => n.desc === 'Add WhatsApp account') || (accounts.length && visible.some((n) => n.desc === 'Dismiss'))) {
    return { kind: 'account-switcher', accounts };
  }
  if (has('me_tab_profile_info_name')) {
    return { kind: 'settings', activeName: visible.find((n) => n.id === W + 'me_tab_profile_info_name')?.text ?? '' };
  }
  // Business's settings head the list with a profile row of its own ids (2.26.48, 12-06).
  if (has('profile_info_name') && has('settings_account_info')) {
    return { kind: 'settings', activeName: visible.find((n) => n.id === W + 'profile_info_name')?.text ?? '' };
  }
  if (has('add_account') || has('two_step_verification_preference')) return { kind: 'account-settings' };
  if (has('profile_settings_row_text')) return profileScreen(visible);
  if (has('save_device_name_btn')) return { kind: 'device-name', fieldText: visible.find((n) => n.editable)?.text ?? '' };
  if (has('link_device_button')) return { kind: 'linked-devices', devices: linkedDevices(visible) };
  if (visible.some((n) => /^Enter 8-character code, 1 of 8$/.test(n.desc))) {
    const filled: string[] = [];
    for (let i = 1; i <= 8; i++) filled.push(visible.find((n) => n.desc === `Enter 8-character code, ${i} of 8`)?.text.trim() ?? '');
    return { kind: 'enter-link-code', filled };
  }
  if (has('bottom_banner') || visible.some((n) => /Link with phone number/i.test(n.text))) return { kind: 'link-scanner' };
  if (has('fab') || has('conversations_row_contact_name') || has('search_bar_inner_layout')) {
    return { kind: 'home', restricted: Boolean(text(/account (is )?restricted|restricted from/i)) };
  }
  // The app's own request for a permission ("To show contacts information in your chats, allow…", or, before a move from
  // WhatsApp, WhatsApp's storage): Not now and Continue or Settings. Not the system's permission dialog (12-06).
  const permissionMessage = visible.find((n) => n.id === W + 'permission_message');
  if (permissionMessage && has('submit') && has('cancel')) return { kind: 'app-permission', message: redactNumbers(permissionMessage.text).slice(0, 200) };
  // Only after the chat list: its banners say "Not now" too, and the chat list is no offer screen.
  const skip = visible.find((n) => SKIP_WORDS.includes(n.text.trim()) && (n.clickable || n.cls.endsWith('Button')));
  if (skip && !visible.some((n) => n.editable)) return { kind: 'offer', skip: skip.text.trim() };

  const summary = visible
    .filter((n) => n.text || n.id)
    .slice(0, 12)
    .map((n) => `${n.id.split('/').pop() ?? ''}:${redactNumbers(n.text).slice(0, 40)}`)
    .join(' | ');
  return { kind: 'unknown', summary };
}

function onDisplay(node: UiNode, display: Display): boolean {
  const [x1, y1, x2, y2] = node.bounds;
  return x2 > x1 && y2 > y1 && x1 >= 0 && y1 >= 0 && x2 <= display.width && y2 <= display.height;
}

function verifyScreen(visible: UiNode[]): Screen {
  const words = visible.map((n) => n.text).filter(Boolean).join(' \n ');
  const onDevice = /sent to WhatsApp on your (.+?)\./i.exec(words);
  if (onDevice) return { kind: 'verify', channel: 'whatsapp-other-device', destination: redactNumbers(onDevice[1] ?? '').slice(0, 60) };
  if (/registered on another phone|open WhatsApp on your other phone/i.test(words)) {
    return { kind: 'verify', channel: 'whatsapp-other-device', destination: null };
  }
  if (/\bSMS\b|text message/i.test(words)) return { kind: 'verify', channel: 'sms', destination: null };
  if (/\bcall(ed|ing)?\b/i.test(words)) return { kind: 'verify', channel: 'voice', destination: null };
  return { kind: 'verify', channel: 'unknown', destination: null };
}

function within(inner: UiNode, outer: UiNode): boolean {
  const [a1, b1, a2, b2] = inner.bounds;
  const [c1, d1, c2, d2] = outer.bounds;
  return a1 >= c1 && b1 >= d1 && a2 <= c2 && b2 <= d2;
}

function switcherAccounts(visible: UiNode[]): Array<{ name: string; digits: string }> {
  const rows = visible.filter((n) => n.clickable && n.desc && n.desc !== 'Add WhatsApp account' && n.desc !== 'Dismiss');
  const accounts: Array<{ name: string; digits: string }> = [];
  for (const row of rows) {
    const number = visible.find((n) => n !== row && within(n, row) && digitsOf(n.text).length >= 8);
    if (number) accounts.push({ name: row.desc, digits: digitsOf(number.text) });
  }
  return accounts;
}

function profileScreen(visible: UiNode[]): Screen {
  let name: string | null = null;
  let phoneDigits: string | null = null;
  for (let i = 0; i < visible.length; i++) {
    const node = visible[i]!;
    if (node.id !== W + 'profile_settings_row_text') continue;
    const value = visible.slice(i + 1, i + 4).find((n) => n.id === W + 'profile_settings_row_subtext');
    if (!value) continue;
    if (node.text === 'Name') name = value.text;
    if (node.text === 'Phone') phoneDigits = digitsOf(value.text) || null;
  }
  return { kind: 'profile', name, phoneDigits };
}

function linkedDevices(visible: UiNode[]): Array<{ name: string; status: string }> {
  const devices: Array<{ name: string; status: string }> = [];
  for (let i = 0; i < visible.length; i++) {
    const node = visible[i]!;
    if (node.id !== W + 'name') continue;
    const status = visible.slice(i + 1, i + 4).find((n) => n.id === W + 'status');
    devices.push({ name: redactNumbers(node.text).slice(0, 80), status: redactNumbers(status?.text ?? '').slice(0, 80) });
  }
  return devices;
}
