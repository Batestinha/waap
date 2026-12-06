import { splitCallingCode, digitsOf } from '../../primary-device-protocol/src';
import { classify, type Display, type Screen } from './screens';
import { Ui, UiError, WHATSAPP, type UiNode } from './ui';

const W = 'com.whatsapp:id/';

export class JourneyError extends Error {
  constructor(message: string, readonly reason: 'identity' | 'blocked' | 'ui' | 'not-registered' | 'banned' | 'logged-out' = 'ui') {
    super(message);
  }
}

type Kind = Screen['kind'];
type ScreenOf<K extends Kind> = Extract<Screen, { kind: K }>;

/**
 * WhatsApp journeys on one Android device. Every journey starts by bringing the app of the
 * right Android user to the front and finding where it is, so a journey can begin from any
 * screen a previous one (or a person) left behind.
 */
export class WhatsAppJourneys {
  constructor(
    private readonly ui: Ui,
    private readonly display: Display = { width: 720, height: 1600 },
    private readonly log: (line: string) => void = () => undefined
  ) {}

  /** The current screen once WhatsApp has stopped animating. */
  async screen(timeoutMs = 10_000): Promise<{ screen: Screen; nodes: UiNode[] }> {
    return this.ui.waitFor((nodes) => {
      const screen = classify(nodes, this.display);
      return screen.kind === 'transition' ? null : { screen, nodes };
    }, timeoutMs, 'WhatsApp to settle');
  }

  private async expect<K extends Kind>(kinds: K[], timeoutMs: number, what: string): Promise<ScreenOf<K>> {
    const found = await this.ui.waitFor((nodes) => {
      const screen = classify(nodes, this.display);
      return (kinds as Kind[]).includes(screen.kind) ? screen : null;
    }, timeoutMs, what).catch(async (error: unknown) => {
      const now = await this.screen(3_000).catch(() => null);
      const detail = now ? describe(now.screen) : 'no readable screen';
      throw new JourneyError(`${(error as Error).message} The screen shows ${detail}.`, failureReason(now?.screen));
    });
    return found as ScreenOf<K>;
  }

  /** Brings the user's WhatsApp to the front and clears the overlays every fresh install shows. */
  async open(androidUser: number): Promise<Screen> {
    await this.ui.startWhatsApp(androidUser);
    await this.ui.pause(1_500);
    const top = await this.ui.topActivity();
    if (!top || top.user !== androidUser || !top.component.startsWith(`${WHATSAPP}/`)) {
      throw new JourneyError(`WhatsApp of Android user ${androidUser} did not come to the front.`);
    }
    for (let i = 0; i < 4; i++) {
      const { screen } = await this.screen();
      if (screen.kind === 'rom-alert') {
        await this.ui.actOk('*', 'id', 'android:id/button2', 'click');
      } else if (screen.kind === 'permission') {
        await this.clickPermission('allow');
      } else {
        return screen;
      }
      await this.ui.pause(800);
    }
    return (await this.screen()).screen;
  }

  private async clickPermission(choice: 'allow' | 'deny'): Promise<void> {
    const { nodes } = await this.screen();
    const wanted = choice === 'allow' ? /:id\/permission_allow(_foreground_only)?_button$/ : /:id\/permission_deny(_and_dont_ask_again)?_button$/;
    const button = nodes.find((n) => wanted.test(n.id));
    if (!button) throw new JourneyError('The permission dialog has no expected button.');
    await this.ui.actOk('*', 'id', button.id, 'click');
  }

  /** Settings of the active account. Refuses on registration or ban screens. */
  async toSettings(androidUser: number): Promise<ScreenOf<'settings'>> {
    let screen = await this.open(androidUser);
    for (let step = 0; step < 10; step++) {
      switch (screen.kind) {
        case 'settings':
          return screen;
        case 'home':
          await this.ui.actOk(WHATSAPP, 'id', W + 'menuitem_overflow', 'click');
          break;
        case 'menu':
          if (!screen.items.some((item) => item.startsWith('Settings'))) {
            await this.ui.key('KEYCODE_BACK');
          } else {
            await this.ui.actOk(WHATSAPP, 'id', W + 'menuitem_settings', 'click');
          }
          break;
        case 'eula':
        case 'companion':
        case 'phone-entry':
        case 'verify':
        case 'verifying':
        case 'pin':
        case 'allow-access':
        case 'profile-name':
        case 'email':
          throw new JourneyError(`WhatsApp of Android user ${androidUser} is in registration (${screen.kind}).`, 'not-registered');
        case 'banned':
          throw new JourneyError(screen.message, 'banned');
        case 'logged-out':
          throw new JourneyError(screen.message, 'logged-out');
        case 'rom-alert':
          await this.ui.actOk('*', 'id', 'android:id/button2', 'click');
          break;
        default:
          await this.ui.key('KEYCODE_BACK');
      }
      await this.ui.pause(900);
      screen = (await this.screen()).screen;
    }
    throw new JourneyError(`Could not reach WhatsApp settings; it shows ${describe(screen)}.`, failureReason(screen));
  }

  /** The active account's profile name and phone digits (from its own profile page). */
  async activeProfile(androidUser: number): Promise<{ name: string | null; phoneDigits: string | null }> {
    await this.toSettings(androidUser);
    await this.ui.actOk(WHATSAPP, 'id', W + 'menuitem_edit_profile', 'click');
    const profile = await this.expect(['profile'], 12_000, 'the profile page');
    await this.ui.key('KEYCODE_BACK');
    await this.expect(['settings'], 10_000, 'settings after the profile page');
    return { name: profile.name, phoneDigits: profile.phoneDigits };
  }

  /** The accounts WhatsApp of this user holds, from the account switcher. */
  async accounts(androidUser: number): Promise<Array<{ name: string; digits: string }>> {
    await this.toSettings(androidUser);
    await this.ui.actOk(WHATSAPP, 'id', W + 'me_tab_profile_info_name_area', 'click');
    const switcher = await this.expect(['account-switcher'], 10_000, 'the account switcher');
    await this.ui.key('KEYCODE_BACK');
    await this.ui.pause(700);
    return switcher.accounts;
  }

  /**
   * Makes `number` the active account of the user's WhatsApp, then proves it from the profile
   * page. Throws `identity` when the app does not hold that number.
   */
  async activate(androidUser: number, number: string): Promise<void> {
    const before = await this.activeProfile(androidUser);
    if (before.phoneDigits === number) return;
    await this.ui.actOk(WHATSAPP, 'id', W + 'me_tab_profile_info_name_area', 'click');
    const switcher = await this.expect(['account-switcher'], 10_000, 'the account switcher');
    const row = switcher.accounts.find((a) => a.digits === number);
    if (!row) {
      await this.ui.key('KEYCODE_BACK');
      throw new JourneyError(`WhatsApp of Android user ${androidUser} does not hold this number.`, 'identity');
    }
    if (switcher.accounts.filter((a) => a.name === row.name).length > 1) {
      await this.ui.key('KEYCODE_BACK');
      throw new JourneyError('Two accounts in one app share a profile name; rename one before switching.', 'identity');
    }
    await this.ui.actOk(WHATSAPP, 'desc', row.name, 'click');
    await this.ui.pause(3_000);
    const after = await this.activeProfile(androidUser);
    if (after.phoneDigits !== number) throw new JourneyError('Switching accounts did not make this number active.', 'identity');
    this.log(`Switched Android user ${androidUser} to another WhatsApp account.`);
  }

  async linkedDevices(androidUser: number, number: string): Promise<Array<{ name: string; status: string }>> {
    await this.activate(androidUser, number);
    await this.ui.actOk(WHATSAPP, 'id', W + 'settings_linked_devices_row', 'click');
    const screen = await this.expect(['linked-devices'], 15_000, 'the linked devices list');
    await this.ui.key('KEYCODE_BACK');
    return screen.devices;
  }

  /**
   * Types a pairing code that one of this account's providers requested. Proves the account
   * first; stops at the first field WhatsApp does not accept, without retrying.
   */
  async enterLinkCode(androidUser: number, number: string, code: string): Promise<{ linkedDevices: number }> {
    if (!/^[A-Z0-9]{8}$/.test(code)) throw new JourneyError('A pairing code has eight letters or digits.');
    await this.activate(androidUser, number);
    await this.ui.actOk(WHATSAPP, 'id', W + 'settings_linked_devices_row', 'click');
    await this.expect(['linked-devices'], 15_000, 'the linked devices list');
    await this.ui.actOk(WHATSAPP, 'id', W + 'link_device_button', 'click');
    for (let step = 0; step < 4; step++) {
      // The scanner activity draws an empty frame before its views; wait for a known screen.
      const screen = await this.expect(['enter-link-code', 'permission', 'link-scanner', 'dialog'], 20_000, 'the device-linking screen');
      if (screen.kind === 'enter-link-code') break;
      if (screen.kind === 'permission') {
        // The QR scanner asks for the camera; the code path never needs it.
        await this.clickPermission('deny');
      } else if (screen.kind === 'link-scanner') {
        const viaBanner = await this.ui.act(WHATSAPP, 'id', W + 'bottom_banner', 'click');
        if (viaBanner !== 'done') await this.ui.actOk(WHATSAPP, 'text', 'Link with phone number instead', 'click');
      } else {
        throw new JourneyError(`WhatsApp refused to link a device: ${screen.title} ${screen.message}`.trim(), 'blocked');
      }
      await this.ui.pause(1_200);
    }
    const entry = await this.expect(['enter-link-code'], 10_000, 'the eight code fields');
    if (entry.filled.some(Boolean)) throw new JourneyError('The code fields are not empty; nothing was typed.');
    for (let i = 1; i <= 8; i++) {
      const character = code[i - 1]!;
      await this.ui.actOk(WHATSAPP, 'desc', `Enter 8-character code, ${i} of 8`, 'set', character);
      if (i === 8) break;
      // WhatsApp moves focus between fields; confirm this one took before the next.
      await this.ui.waitFor((nodes) => {
        const screen = classify(nodes, this.display);
        if (screen.kind !== 'enter-link-code') return null;
        const ok = screen.filled.slice(0, i).join('') === code.slice(0, i) && !screen.filled.slice(i).some(Boolean);
        return ok ? true : null;
      }, 4_000, `code field ${i}`).catch(() => {
        throw new JourneyError(`WhatsApp did not accept code position ${i}; stopped without retrying.`);
      });
    }
    const done = await this.expect(['linked-devices', 'dialog'], 45_000, 'WhatsApp to finish linking');
    if (done.kind === 'dialog') {
      throw new JourneyError(`WhatsApp did not link the device: ${done.title} ${done.message}`.trim(), 'blocked');
    }
    const count = done.devices.length;
    await this.ui.key('KEYCODE_BACK');
    return { linkedDevices: count };
  }

  // ---- Registration -------------------------------------------------------------------

  /**
   * Starts registering `number` in WhatsApp of `androidUser`: as its first account when the
   * app is fresh, or through "Add account" as its second. Ends on the verification screen.
   */
  async startRegistration(androidUser: number, asSecondAccount: boolean, number: string): Promise<ScreenOf<'verify'>> {
    const parts = splitCallingCode(number);
    if (!parts) throw new JourneyError('The number has no known country calling code.');
    if (asSecondAccount) {
      await this.toSettings(androidUser);
      await this.ui.actOk(WHATSAPP, 'id', W + 'settings_account_info', 'click');
      await this.expect(['account-settings'], 10_000, 'account settings');
      await this.ui.actOk(WHATSAPP, 'id', W + 'add_account', 'click');
      await this.expect(['account-switcher'], 10_000, 'the add-account sheet');
      await this.ui.actOk(WHATSAPP, 'desc', 'Add WhatsApp account', 'click');
    } else {
      let first = await this.open(androidUser);
      // A registration that failed or was canceled leaves its verification screen behind.
      for (let back = 0; back < 3 && (first.kind === 'verify' || first.kind === 'confirm-number'); back++) {
        await this.ui.key('KEYCODE_BACK');
        await this.ui.pause(1_200);
        first = (await this.screen()).screen;
      }
      if (!['eula', 'companion', 'phone-entry'].includes(first.kind)) {
        throw new JourneyError(`WhatsApp of Android user ${androidUser} is not fresh (${describe(first)}).`);
      }
    }
    for (let step = 0; step < 8; step++) {
      const { screen } = await this.screen(15_000);
      if (screen.kind === 'phone-entry') break;
      if (screen.kind === 'rom-alert') await this.ui.actOk('*', 'id', 'android:id/button2', 'click');
      else if (screen.kind === 'eula') await this.ui.actOk(WHATSAPP, 'id', W + 'eula_accept', 'click');
      else if (screen.kind === 'companion') await this.ui.actOk(WHATSAPP, 'desc', 'More options', 'click');
      else if (screen.kind === 'menu' && screen.items.includes('Register new account')) {
        await this.ui.actOk(WHATSAPP, 'text', 'Register new account', 'click');
      } else if (screen.kind === 'permission') await this.clickPermission('allow');
      else throw new JourneyError(`Unexpected screen before the number form: ${describe(screen)}.`, failureReason(screen));
      await this.ui.pause(1_500);
    }
    await this.expect(['phone-entry'], 10_000, 'the number form');
    await this.ui.actOk(WHATSAPP, 'id', W + 'registration_cc', 'set', parts.countryCode);
    await this.ui.pause(800);
    await this.ui.actOk(WHATSAPP, 'id', W + 'registration_phone', 'set', parts.nationalNumber);
    await this.ui.pause(800);
    const { nodes } = await this.screen();
    const typed = digitsOf(nodes.find((n) => n.id === W + 'registration_cc')?.text ?? '')
      + digitsOf(nodes.find((n) => n.id === W + 'registration_phone')?.text ?? '');
    if (typed !== number) throw new JourneyError('The number form does not hold the number; nothing was submitted.');
    // A tap on Next does not always submit; the accessibility click does.
    await this.ui.actOk(WHATSAPP, 'id', W + 'button_view', 'click');
    for (let step = 0; step < 4; step++) {
      const next = await this.expect(['confirm-number', 'verify', 'dialog', 'banned'], 30_000, 'WhatsApp to ask for the code');
      if (next.kind === 'verify') return next;
      if (next.kind === 'banned') throw new JourneyError(next.message, 'banned');
      if (next.kind === 'dialog') throw new JourneyError(`WhatsApp refused the number: ${next.title} ${next.message}`.trim(), 'blocked');
      await this.ui.actOk('*', 'id', 'android:id/button1', 'click');
      await this.ui.pause(2_000);
    }
    throw new JourneyError('WhatsApp did not reach the verification screen.');
  }

  /** After the 6-digit code: `pin` when WhatsApp asks for the two-step PIN, else `profile`. */
  async submitVerificationCode(code: string): Promise<'pin' | 'profile'> {
    if (!/^\d{6}$/.test(code)) throw new JourneyError('A verification code has six digits.');
    await this.expect(['verify'], 10_000, 'the verification screen');
    await this.ui.actOk(WHATSAPP, 'id', W + 'verify_sms_code_input', 'set', code);
    const next = await this.expect(['pin', 'allow-access', 'profile-name', 'email', 'home', 'dialog', 'banned'], 60_000, 'WhatsApp to accept the code');
    if (next.kind === 'pin') return 'pin';
    if (next.kind === 'banned') throw new JourneyError(next.message, 'banned');
    if (next.kind === 'dialog') throw new JourneyError(`WhatsApp did not accept the code: ${next.title} ${next.message}`.trim(), 'blocked');
    return 'profile';
  }

  async submitPin(pin: string): Promise<void> {
    if (!/^\d{6}$/.test(pin)) throw new JourneyError('A two-step PIN has six digits.');
    const { nodes } = await this.screen();
    const fields = nodes.filter((n) => n.editable && n.pkg === WHATSAPP);
    if (fields.length !== 1 || !fields[0]!.id) throw new JourneyError('The PIN screen has no single PIN field.');
    await this.ui.actOk(WHATSAPP, 'id', fields[0]!.id, 'set', pin);
    const next = await this.expect(['allow-access', 'profile-name', 'email', 'home', 'pin', 'dialog'], 60_000, 'WhatsApp to accept the PIN');
    if (next.kind === 'pin' || next.kind === 'dialog') throw new JourneyError('WhatsApp did not accept the PIN.', 'blocked');
  }

  /** Permissions, profile name and email: then the chat list. */
  async finishRegistration(profileName: string): Promise<void> {
    for (let step = 0; step < 8; step++) {
      const { screen } = await this.screen(30_000);
      switch (screen.kind) {
        case 'home':
          return;
        case 'allow-access':
          await this.ui.actOk(WHATSAPP, 'id', W + 'secondary_button', 'click');
          break;
        case 'permission':
          await this.clickPermission('deny');
          break;
        case 'profile-name':
          await this.ui.actOk(WHATSAPP, 'id', W + 'registration_name', 'set', profileName);
          await this.ui.pause(600);
          await this.ui.actOk(WHATSAPP, 'id', W + 'button_view', 'click');
          break;
        case 'email':
          await this.ui.actOk(WHATSAPP, 'id', W + 'register_email_skip', 'click');
          break;
        case 'verifying':
          break;
        default:
          throw new JourneyError(`Unexpected screen after verification: ${describe(screen)}.`, failureReason(screen));
      }
      await this.ui.pause(2_500);
    }
    throw new JourneyError('WhatsApp did not reach the chat list after registration.');
  }

  /**
   * Reads a verification code that WhatsApp shows to `number` on this device ("Enter this
   * verification code on your new phone"), for moving that number to another slot here.
   */
  async readMoveCode(androidUser: number, number: string, timeoutMs = 60_000): Promise<string | null> {
    await this.activate(androidUser, number).catch(() => undefined);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { screen } = await this.screen(5_000).catch(() => ({ screen: null }));
      if (screen?.kind === 'code-sheet' && screen.code) return screen.code;
      await this.ui.pause(1_500);
    }
    return null;
  }

  async back(): Promise<void> {
    await this.ui.key('KEYCODE_BACK');
  }
}

function failureReason(screen: Screen | null | undefined): JourneyError['reason'] {
  if (screen?.kind === 'banned') return 'banned';
  if (screen?.kind === 'logged-out') return 'logged-out';
  return 'ui';
}

export function describe(screen: Screen): string {
  switch (screen.kind) {
    case 'unknown':
      return `an unknown screen (${screen.summary})`;
    case 'dialog':
      return `a dialog "${screen.title}: ${screen.message}"`;
    case 'menu':
      return `a menu (${screen.items.join(', ')})`;
    default:
      return `"${screen.kind}"`;
  }
}

export { UiError };
