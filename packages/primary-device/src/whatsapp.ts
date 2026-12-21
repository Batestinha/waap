import { splitCallingCode, digitsOf, type App } from '../../primary-device-protocol/src';
import { classify, ownNodes, sameIds, type Display, type Screen } from './screens';
import { APPS, onScreen, Ui, UiError, type AppSpec, type SelectorKind, type UiNode } from './ui';

export class JourneyError extends Error {
  constructor(
    message: string,
    readonly reason: 'identity' | 'blocked' | 'ui' | 'not-registered' | 'banned' | 'logged-out' | 'account-logged-out' = 'ui',
    /** For `account-logged-out`: the number of the account the app logged out. */
    readonly digits: string | null = null,
    readonly restriction?: ScreenOf<'restriction'>
  ) {
    super(message);
  }
}

/** The name Business asks for a newly linked device; it shows only to the account's own team. */
export const LINKED_DEVICE_NAME = 'Bot platform';
/**
 * Business keeps Save disabled while another linked device of the account has the name (12-06), and one account links
 * up to three bot devices: the next ones are numbered. Business links at most four devices.
 */
export const LINKED_DEVICE_NAMES = [LINKED_DEVICE_NAME, ...[2, 3, 4, 5, 6].map((n) => `${LINKED_DEVICE_NAME} ${n}`)];

type Kind = Screen['kind'];
type ScreenOf<K extends Kind> = Extract<Screen, { kind: K }>;

/**
 * WhatsApp journeys on one Android device, in one of the two apps (WhatsApp or WhatsApp
 * Business; `forApp` gives the other). Every journey starts by bringing the app of the right
 * Android user to the front and finding where it is, so a journey can begin from any screen a
 * previous one (or a person) left behind.
 */
/** Business took the number over from WhatsApp on the same Android user: registered, before its profile setup. */
export type Migrated = { kind: 'migrated' };

export class WhatsAppJourneys {
  private readonly others = new Map<App, WhatsAppJourneys>();

  constructor(
    private readonly ui: Ui,
    private readonly display: Display = { width: 720, height: 1600 },
    private readonly log: (line: string) => void = () => undefined,
    readonly app: AppSpec = APPS.whatsapp
  ) {}

  /** The same journeys in the given app. */
  forApp(app: App): WhatsAppJourneys {
    if (app === this.app.app) return this;
    let journeys = this.others.get(app);
    if (!journeys) {
      journeys = new WhatsAppJourneys(this.ui, this.display, this.log, APPS[app]);
      this.others.set(app, journeys);
    }
    return journeys;
  }

  /**
   * Clicks a node; when Android says it is not clickable, taps its middle instead. WhatsApp
   * Business marks no row of its popup menus clickable (12-06), WhatsApp does.
   */
  private async clickItem(kind: SelectorKind, value: string): Promise<void> {
    const outcome = await this.ui.act(this.app.pkg, kind, value, 'click');
    if (outcome === 'done') return;
    if (outcome === 'refused') {
      const { nodes } = await this.screen();
      const node = nodes.find((n) => (kind === 'id' ? n.id : kind === 'desc' ? n.desc : n.text) === value
        && onScreen(n, this.display.width, this.display.height));
      if (node) {
        await this.ui.tap(node);
        return;
      }
    }
    throw new UiError(`Could not click ${kind} "${value.split(':id/').pop()}": ${outcome}.`);
  }

  /** The current screen once WhatsApp has stopped animating. */
  async screen(timeoutMs = 10_000): Promise<{ screen: Screen; nodes: UiNode[] }> {
    return this.ui.waitFor((nodes) => {
      const screen = classify(ownNodes(nodes, this.app.pkg), this.display);
      return screen.kind === 'transition' ? null : { screen, nodes };
    }, timeoutMs, 'WhatsApp to settle');
  }

  private async expect<K extends Kind>(kinds: K[], timeoutMs: number, what: string): Promise<ScreenOf<K>> {
    const found = await this.ui.waitFor((nodes) => {
      const screen = classify(ownNodes(nodes, this.app.pkg), this.display);
      return (kinds as Kind[]).includes(screen.kind) ? screen : null;
    }, timeoutMs, what).catch(async (error: unknown) => {
      const now = await this.screen(3_000).catch(() => null);
      const detail = now ? describe(now.screen) : 'no readable screen';
      throw new JourneyError(`${(error as Error).message} The screen shows ${detail}.`, failureReason(now?.screen));
    });
    return found as ScreenOf<K>;
  }

  /** Starts the user's WhatsApp and reports whether it came to the front. */
  private async startInFront(androidUser: number): Promise<boolean> {
    await this.ui.startApp(androidUser, this.app);
    await this.ui.pause(1_500);
    const top = await this.ui.topActivity();
    return !!top && top.user === androidUser && top.component.startsWith(`${this.app.pkg}/`);
  }

  /** Brings the user's WhatsApp to the front and clears the overlays every fresh install shows. */
  async open(androidUser: number): Promise<Screen> {
    if (!(await this.startInFront(androidUser))) {
      // 12-08: a graphics crash took SystemUI down, and it came back with the lock screen up although the lock screen is
      // off. Nothing comes to the front while it shows. One that asks for nothing is dismissed, as a person would swipe it.
      const lock = await this.ui.lockScreen();
      if (lock?.showing && lock.secure) {
        throw new JourneyError(`${this.app.label} of Android user ${androidUser} did not come to the front: Android's lock screen asks for its PIN.`);
      }
      if (!lock?.showing || !(await this.dismissLockScreen())) {
        throw new JourneyError(`${this.app.label} of Android user ${androidUser} did not come to the front.`);
      }
      if (!(await this.startInFront(androidUser))) {
        throw new JourneyError(`${this.app.label} of Android user ${androidUser} did not come to the front after the lock screen went.`);
      }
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

  /** Dismisses a lock screen that asks for nothing; true once it is gone. */
  private async dismissLockScreen(): Promise<boolean> {
    await this.ui.dismissLockScreen();
    for (let i = 0; i < 5; i++) {
      await this.ui.pause(600);
      if ((await this.ui.lockScreen())?.showing === false) {
        this.log("Dismissed Android's lock screen, which asked for nothing, to bring WhatsApp to the front.");
        return true;
      }
    }
    return false;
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
    // A page inside the app can read as home: a community's page has chat rows and a menu of its own (12-07, the app
    // left there by an operator). When the menu it opens has no Settings, close it and go back from that page.
    let leavePage = false;
    for (let step = 0; step < 14; step++) {
      switch (screen.kind) {
        case 'settings':
          return screen;
        case 'home':
          if (leavePage) {
            leavePage = false;
            await this.ui.key('KEYCODE_BACK');
          } else {
            await this.clickItem('id', this.app.ids + 'menuitem_overflow');
          }
          break;
        case 'menu':
          if (!screen.items.some((item) => item.startsWith('Settings'))) {
            leavePage = true;
            await this.ui.key('KEYCODE_BACK');
          } else {
            // Business's menu rows may carry no id to click: then the row's text.
            await this.clickItem('id', this.app.ids + 'menuitem_settings').catch(() => this.clickItem('text', 'Settings'));
          }
          break;
        case 'eula':
        case 'companion':
        case 'other-app-found':
        case 'number-hint':
        case 'verified':
        case 'phone-entry':
        case 'verify':
        case 'verifying':
        case 'pin':
        case 'allow-access':
        case 'profile-name':
        case 'business-profile':
        case 'email':
          throw new JourneyError(`${this.app.label} of Android user ${androidUser} is in registration (${screen.kind}).`, 'not-registered');
        case 'restriction':
          throw new JourneyError('WhatsApp is showing an account notice.', 'blocked', null, screen);
        case 'banned':
          throw new JourneyError(screen.message, 'banned');
        case 'logged-out':
          throw new JourneyError(screen.message, 'logged-out');
        case 'account-logged-out':
          throw new JourneyError(`${this.app.label} of Android user ${androidUser} shows an account WhatsApp logged out.`, 'account-logged-out', screen.digits || null);
        case 'rom-alert':
          await this.ui.actOk('*', 'id', 'android:id/button2', 'click');
          break;
        default: {
          // BACK from this app's first screen closes it and shows whatever is underneath: start it again.
          const top = await this.ui.topActivity();
          if (!top || top.user !== androidUser || !top.component.startsWith(`${this.app.pkg}/`)) {
            screen = await this.open(androidUser);
            continue;
          }
          await this.ui.key('KEYCODE_BACK');
        }
      }
      await this.ui.pause(900);
      screen = (await this.screen()).screen;
    }
    throw new JourneyError(`Could not reach WhatsApp settings; it shows ${describe(screen)}.`, failureReason(screen));
  }

  /** The active account's profile name and phone digits (from its own profile page). */
  async activeProfile(androidUser: number): Promise<{ name: string | null; phoneDigits: string | null }> {
    await this.toSettings(androidUser);
    if (this.app.app === 'business') return this.businessProfile();
    await this.clickItem('id', this.app.ids + 'menuitem_edit_profile');
    const profile = await this.expect(['profile'], 12_000, 'the profile page');
    await this.ui.key('KEYCODE_BACK');
    await this.expect(['settings'], 10_000, 'settings after the profile page');
    return { name: profile.name, phoneDigits: profile.phoneDigits };
  }

  /**
   * Business: its settings' profile row opens the business profile editor, which shows the number
   * in a "business_phone_number" row near its end. One-time sheets over it close with Not now.
   */
  private async businessProfile(): Promise<{ name: string | null; phoneDigits: string | null }> {
    await this.clickItem('id', this.app.ids + 'profile_info');
    let name: string | null = null;
    let phoneDigits: string | null = null;
    for (let step = 0; step < 10 && !phoneDigits; step++) {
      await this.ui.pause(1_200);
      const own = ownNodes((await this.screen()).nodes, this.app.pkg);
      const byId = (id: string) => own.find((n) => n.id === this.app.ids + id);
      const later = byId('secondary_button');
      if (later?.text === 'Not now' && byId('primary_button')) {
        await this.clickItem('id', this.app.ids + 'secondary_button');
        continue;
      }
      name = byId('profile_header_business_name')?.text || name;
      const row = byId('business_phone_number');
      if (row) {
        const index = own.indexOf(row);
        const text = own.slice(index + 1, index + 6).find((n) => n.id === this.app.ids + 'row_text')?.text ?? '';
        phoneDigits = digitsOf(row.desc) || digitsOf(text) || null;
        break;
      }
      await this.ui.swipe(Math.floor(this.display.width / 2), Math.floor(this.display.height * 0.8), Math.floor(this.display.height * 0.3));
    }
    if (!phoneDigits) throw new JourneyError('The business profile shows no phone number.');
    await this.ui.key('KEYCODE_BACK');
    await this.expect(['settings'], 10_000, 'settings after the business profile');
    return { name, phoneDigits };
  }

  /** The accounts WhatsApp of this user holds, from the account switcher. */
  async accounts(androidUser: number): Promise<Array<{ name: string; digits: string }>> {
    if (this.app.app === 'business') {
      // One account per Business slot so far: the active profile is the whole list.
      const profile = await this.activeProfile(androidUser);
      return profile.phoneDigits ? [{ name: profile.name ?? '', digits: profile.phoneDigits }] : [];
    }
    await this.toSettings(androidUser);
    await this.clickItem('id', this.app.ids + 'me_tab_profile_info_name_area');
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
    // Business slots hold one account each so far; its account switcher is not mapped.
    if (this.app.app === 'business') throw new JourneyError(`${this.app.label} of Android user ${androidUser} holds another account.`, 'identity');
    await this.clickItem('id', this.app.ids + 'me_tab_profile_info_name_area');
    const switcher = await this.expect(['account-switcher'], 10_000, 'the account switcher');
    const row = switcher.accounts.find((a) => a.digits === number);
    if (!row) {
      await this.ui.key('KEYCODE_BACK');
      throw new JourneyError(`${this.app.label} of Android user ${androidUser} does not hold this number.`, 'identity');
    }
    if (switcher.accounts.filter((a) => a.name === row.name).length > 1) {
      await this.ui.key('KEYCODE_BACK');
      throw new JourneyError('Two accounts in one app share a profile name; rename one before switching.', 'identity');
    }
    await this.clickItem('desc', row.name);
    await this.ui.pause(3_000);
    const after = await this.activeProfile(androidUser);
    if (after.phoneDigits !== number) throw new JourneyError('Switching accounts did not make this number active.', 'identity');
    this.log(`Switched Android user ${androidUser} to another WhatsApp account.`);
  }

  /** Some releases follow "Delete chats" with a numbered Remove account sheet.
   * Check its active window and exact title before touching its confirmation. */
  private matchesRemoval(nodes: UiNode[], number: string): boolean {
    const own = nodes.filter(n => n.pkg === this.app.pkg);
    const titles = own.filter(n => n.id === this.app.ids + 'remove_account_bottomsheet_title');
    const buttons = own.filter(n => n.id === this.app.ids + 'remove_account_bottomsheet_confirm');
    if (!titles.length && !buttons.length) return false;
    const title = titles[0]?.text.trim().replace(/[\u200e\u200f]/g, '') ?? '';
    if (titles.length !== 1 || !/^Remove\s+\+[\d\s()-]+\?$/.test(title) || digitsOf(title) !== number ||
        buttons.length !== 1 || buttons[0]?.text !== 'Remove account' || !buttons[0].enabled || !buttons[0].clickable) {
      throw new JourneyError('The removal sheet does not confirm the expected number.', 'identity');
    }
    return true;
  }

  private async confirmLocalRemoval(androidUser: number, number: string): Promise<void> {
    const acknowledgement = this.app.ids + 'delete_chat_acknowledgement_container';
    const numbered = await this.ui.waitFor(nodes => {
      if (this.matchesRemoval(nodes, number)) return true;
      return nodes.some(n => n.pkg === this.app.pkg && n.id === acknowledgement) ? false : null;
    }, 10_000, 'the removal confirmation', true);
    const confirm = this.app.ids + (numbered ? 'remove_account_bottomsheet_confirm' : 'delete_chat_primary_button');
    if (!numbered) await this.clickItem('id', acknowledgement);
    const top = await this.ui.topActivity();
    if (top?.user !== androidUser || !top.component.startsWith(this.app.pkg + '/')) {
      throw new JourneyError('The active Android app changed during cleanup.', 'identity');
    }
    await this.ui.waitFor(nodes => {
      if (numbered !== this.matchesRemoval(nodes, number)) throw new JourneyError('The removal sheet changed.', 'identity');
      return nodes.some(n => n.pkg === this.app.pkg && n.id === confirm && n.enabled) || null;
    }, 5_000, 'the confirmation to enable', true);
    if (await this.ui.act(this.app.pkg, 'id', confirm, 'click', undefined, true) !== 'done') {
      throw new JourneyError('Could not confirm removal in the active app.', 'identity');
    }
    if (numbered) await this.confirmDeviceRemoval(androidUser, number);
  }

  /** Some Android versions show a second numbered confirmation over LogoutMessageActivity.
   * A generic Android positive button is never enough to authorize this click. */
  private async confirmDeviceRemoval(androidUser: number, number: string): Promise<void> {
    const matches = (nodes: UiNode[]) => {
      const own = nodes.filter(n => n.pkg === this.app.pkg);
      const single = (id: string) => {
        const found = own.filter(n => n.id === id);
        return found.length === 1 ? found[0] : undefined;
      };
      const title = single('android:id/alertTitle') ?? single(this.app.ids + 'alertTitle');
      const message = single('android:id/message')?.text.trim().replace(/[\u200e\u200f]/g, '') ?? '';
      const button = single('android:id/button1');
      return title?.text === 'Remove this account?' && /^\+[\d ()-]+ will be removed from this device\.$/.test(message)
        && digitsOf(message) === number && button?.text === 'Remove' && button.enabled && button.clickable
        && single('android:id/button2')?.text === 'Cancel' && own.filter(n => n.clickable).length === 2;
    };
    const dialog = await this.ui.waitFor(nodes => {
      if (matches(nodes)) return true;
      if (nodes.some(n => n.pkg === this.app.pkg && n.id === 'android:id/button1')) {
        throw new JourneyError('Unexpected final removal dialog.', 'identity');
      }
      const screen = classify(ownNodes(nodes, this.app.pkg), this.display);
      return ['eula', 'phone-entry', 'other-app-found', 'number-hint'].includes(screen.kind) ? false : null;
    }, 15_000, 'an empty app or the final removal dialog', true);
    if (!dialog) return;
    const top = await this.ui.topActivity();
    if (top?.user !== androidUser || top.component.replace(/\}$/, '') !== this.app.pkg + '/.loginfailure.LogoutMessageActivity' ||
        !matches(await this.ui.snapshot(true))) {
      throw new JourneyError('The final removal dialog changed.', 'identity');
    }
    if (await this.ui.act(this.app.pkg, 'id', 'android:id/button1', 'click', undefined, true) !== 'done') {
      throw new JourneyError('Could not confirm removal from this device.', 'identity');
    }
  }

  /** Reconcile an interrupted removal without starting either app or performing any UI action. */
  async confirmEmptyInFront(androidUser: number): Promise<void> {
    const inFront = async () => {
      const top = await this.ui.topActivity();
      return top?.user === androidUser && top.component.replace(/\}$/, '') === this.app.pkg + '/.registration.app.EULA';
    };
    if (await inFront()) {
      const nodes = ownNodes(await this.ui.snapshot(true), this.app.pkg);
      const screen = classify(nodes, this.display);
      if (screen.kind === 'eula' && !screen.addAccount &&
          nodes.some(n => n.id === this.app.ids + 'title' && n.text === 'Welcome to WhatsApp') &&
          nodes.some(n => n.id === this.app.ids + 'eula_accept' && n.text === 'Agree and continue') && await inFront()) return;
    }
    throw new JourneyError('The original app is not on its empty welcome screen.', 'identity');
  }

  /**
   * Takes an account WhatsApp logged out (its number registered elsewhere, e.g. moved to the other app) out of this app,
   * so the app can hold another: its "Remove account from this device?" dialog, Remove account. The dialog shows when
   * that account is the active one, so another active account is switched away from first. Removing starts an activity
   * Android lets an app start without a visible window only within ~10 s of its last activity launch (background
   * activity start, 12-06: a later click is aborted and the dialog returns), so each attempt opens the app afresh and
   * clicks at once. `absent`: the app does not hold the number.
   */
  async removeLoggedOutAccount(androidUser: number, number: string, mode: 'numbered' | 'single' | 'move'): Promise<'removed' | 'absent'> {
    if (mode === 'move') {
      // The app a move took the number from learns so only when it next talks to the server: until then it shows the
      // account as before (12-06, WhatsApp after GIZ moved to Business). Restarted, it shows the logout within seconds.
      await this.ui.stopApp(androidUser, this.app);
      await this.open(androidUser);
      await this.ui.waitFor((nodes) => ['logged-out', 'account-logged-out'].includes(classify(ownNodes(nodes, this.app.pkg), this.display).kind) || null,
        30_000, 'the app to show the logout').catch(() => null);
    }
    let removing = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      let screen = await this.open(androidUser);
      if (mode === 'single') {
        // A previous attempt can leave the numbered sheet open. Cancel it and prove isolation again.
        if (!removing && this.matchesRemoval((await this.screen()).nodes, number)) {
          await this.clickItem('id', this.app.ids + 'remove_account_bottomsheet_cancel');
          screen = await this.expect(['logged-out'], 5_000, 'the single-account logout');
        }
        if (removing && (screen.kind === 'unknown' || screen.kind === 'logged-out')) {
          // A slow reset must not cause another removal click. Wait only for evidence of an empty app.
          screen = await this.expect(['eula', 'phone-entry', 'other-app-found', 'number-hint'], 15_000, 'the empty app after removal');
        }
        if (screen.kind === 'eula' && screen.addAccount) throw new JourneyError('Another account is present.', 'identity');
        if (['eula', 'phone-entry', 'other-app-found', 'number-hint'].includes(screen.kind)) return removing ? 'removed' : 'absent';
        if (screen.kind !== 'logged-out') throw new JourneyError('Could not confirm an isolated, logged-out app.', 'identity');
      }
      if (mode === 'numbered' && !removing && screen.kind !== 'account-logged-out') {
        throw new JourneyError('The numbered logout prompt changed.', 'identity');
      }
      if (screen.kind === 'account-logged-out') {
        if (removing || screen.digits !== number) {
          throw new JourneyError(`${this.app.label} of Android user ${androidUser} shows another account WhatsApp logged out.`, 'identity');
        }
        await this.clickItem('id', this.app.ids + 'remove_account_button');
        removing = true;
        await this.ui.pause(4_000);
        continue;
      }
      if (screen.kind === 'logged-out') {
        if (mode === 'numbered' || removing) throw new JourneyError('Refusing to delete local chats during an inventory scan.', 'identity');
        if (mode === 'single') {
          const { nodes } = await this.screen();
          const own = nodes.filter(node => node.pkg === this.app.pkg);
          if (!own.some(node => node.id === this.app.ids + 're_login_button') ||
              !own.some(node => node.desc === 'Delete chats') ||
              own.some(node => node.id === this.app.ids + 'remove_account_button')) {
            throw new JourneyError('The app did not show the single-account logout controls.', 'identity');
          }
        }
        await this.clickItem('desc', 'Delete chats');
        await this.confirmLocalRemoval(androidUser, number);
        removing = true;
        await this.ui.pause(4_000);
        continue;
      }
      // An app left with no account starts over at registration.
      if (['eula', 'companion', 'phone-entry', 'other-app-found', 'number-hint'].includes(screen.kind)) return removing ? 'removed' : 'absent';
      const accounts = await this.accounts(androidUser);
      const row = accounts.find((a) => a.digits === number);
      if (!row) return removing ? 'removed' : 'absent';
      if (this.app.app === 'business' || accounts.filter((a) => a.name === row.name).length > 1) {
        throw new JourneyError(`${this.app.label} of Android user ${androidUser} still lists the account; it cannot be switched to here.`, 'identity');
      }
      // Another account is active: switching to the logged-out one shows its dialog.
      await this.toSettings(androidUser);
      await this.clickItem('id', this.app.ids + 'me_tab_profile_info_name_area');
      await this.expect(['account-switcher'], 10_000, 'the account switcher');
      await this.clickItem('desc', row.name);
      await this.ui.pause(4_000);
    }
    throw new JourneyError(`${this.app.label} of Android user ${androidUser} kept the logged-out account.`);
  }

  /** For the viewport: the account of `number` active and proved, ending on its chat list. */
  async present(androidUser: number, number: string): Promise<void> {
    await this.activate(androidUser, number);
    // activate() ends in settings, proved; Back returns to the chats.
    await this.ui.key('KEYCODE_BACK');
    await this.ui.pause(700);
  }

  async linkedDevices(androidUser: number, number: string): Promise<Array<{ name: string; status: string }>> {
    await this.activate(androidUser, number);
    await this.clickItem('id', this.app.ids + 'settings_linked_devices_row');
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
    await this.clickItem('id', this.app.ids + 'settings_linked_devices_row');
    await this.expect(['linked-devices'], 15_000, 'the linked devices list');
    await this.clickItem('id', this.app.ids + 'link_device_button');
    for (let step = 0; step < 4; step++) {
      // The scanner activity draws an empty frame before its views; wait for a known screen.
      const screen = await this.expect(['enter-link-code', 'permission', 'link-scanner', 'dialog'], 20_000, 'the device-linking screen');
      if (screen.kind === 'enter-link-code') break;
      if (screen.kind === 'permission') {
        // The QR scanner asks for the camera; the code path never needs it.
        await this.clickPermission('deny');
      } else if (screen.kind === 'link-scanner') {
        const viaBanner = await this.ui.act(this.app.pkg, 'id', this.app.ids + 'bottom_banner', 'click');
        if (viaBanner !== 'done') await this.clickItem('text', 'Link with phone number instead');
      } else {
        throw new JourneyError(`WhatsApp refused to link a device: ${screen.title} ${screen.message}`.trim(), 'blocked');
      }
      await this.ui.pause(1_200);
    }
    const entry = await this.expect(['enter-link-code'], 10_000, 'the eight code fields');
    if (entry.filled.some(Boolean)) throw new JourneyError('The code fields are not empty; nothing was typed.');
    for (let i = 1; i <= 8; i++) {
      const character = code[i - 1]!;
      await this.ui.actOk(this.app.pkg, 'desc', `Enter 8-character code, ${i} of 8`, 'set', character);
      if (i === 8) break;
      // WhatsApp moves focus between fields; confirm this one took before the next.
      await this.ui.waitFor((nodes) => {
        const screen = classify(ownNodes(nodes, this.app.pkg), this.display);
        if (screen.kind !== 'enter-link-code') return null;
        const ok = screen.filled.slice(0, i).join('') === code.slice(0, i) && !screen.filled.slice(i).some(Boolean);
        return ok ? true : null;
      }, 4_000, `code field ${i}`).catch(() => {
        throw new JourneyError(`WhatsApp did not accept code position ${i}; stopped without retrying.`);
      });
    }
    // "Logging in…" lasts until the new device has finished its first sync (under 45 s in Business while that device
    // stays online, 12-06; offline, Business gives up after ~2 min with "Couldn't link device"). Business then asks for
    // a name. The console waits 150 s for the whole request, so this wait stays well below it.
    let done = await this.expect(['linked-devices', 'dialog', 'device-name'], 90_000, 'WhatsApp to finish linking');
    if (done.kind === 'device-name') {
      if (!done.fieldText) throw new JourneyError('The device name field cannot be found.');
      await this.nameLinkedDevice(done.fieldText);
      done = await this.expect(['linked-devices', 'dialog'], 15_000, 'the linked devices list after naming the device');
    }
    if (done.kind === 'dialog') {
      throw new JourneyError(`WhatsApp did not link the device: ${done.title} ${done.message}`.trim(), 'blocked');
    }
    const count = done.devices.length;
    await this.ui.key('KEYCODE_BACK');
    return { linkedDevices: count };
  }

  /**
   * On Business's device-name screen, whose field shows `fieldText`: gives the first of `LINKED_DEVICE_NAMES` that
   * WhatsApp accepts and saves it. A click on the disabled Save does nothing, so the button's state decides. Business
   * also refuses the names of devices removed lately (12-06: after three were removed by hand, only "Bot platform 4" was
   * left). The device is linked already: when no name is accepted it keeps the one WhatsApp gave it (null).
   */
  async nameLinkedDevice(fieldText: string): Promise<string | null> {
    const save = this.app.ids + 'save_device_name_btn';
    let current = fieldText;
    for (const name of LINKED_DEVICE_NAMES) {
      await this.ui.actOk(this.app.pkg, 'text', current, 'set', name);
      current = name;
      const accepted = await this.ui.waitFor((nodes) => nodes.some((n) => n.id === save && n.enabled) || null, 2_000, 'Save to accept the name')
        .catch(() => false);
      if (accepted) {
        await this.clickItem('id', save);
        return name;
      }
    }
    await this.ui.key('KEYCODE_BACK');
    return null;
  }

  // ---- Registration -------------------------------------------------------------------

  /**
   * Starts registering `number` in WhatsApp of `androidUser`: as its first account when the
   * app is fresh, or through "Add account" as its second. Ends on the verification screen, or `migrated` when Business
   * took the number over from WhatsApp on the same Android user (see `migrateFromWhatsApp`).
   */
  async startRegistration(androidUser: number, asSecondAccount: boolean, number: string): Promise<ScreenOf<'verify'> | ScreenOf<'verified'> | Migrated> {
    const parts = splitCallingCode(number);
    if (!parts) throw new JourneyError('The number has no known country calling code.');
    const fresh: Kind[] = ['eula', 'companion', 'phone-entry', 'other-app-found', 'number-hint'];
    let first: Screen | null = asSecondAccount ? null : await this.open(androidUser);
    if (asSecondAccount) {
      // An "Add account" that stopped before the number form (12-06) leaves the new account's registration in front of
      // the registered account: continue it. That screen has no Settings to start from.
      const now = await this.open(androidUser);
      if ([...fresh, 'verify', 'confirm-number', 'verified'].includes(now.kind)) {
        first = now;
      } else {
        await this.toSettings(androidUser);
        await this.clickItem('id', this.app.ids + 'settings_account_info');
        await this.expect(['account-settings'], 10_000, 'account settings');
        await this.clickItem('id', this.app.ids + 'add_account');
        await this.expect(['account-switcher'], 10_000, 'the add-account sheet');
        await this.clickItem('desc', 'Add WhatsApp account');
      }
    }
    if (first) {
      // A registration that failed or was canceled leaves its verification screen behind (or the missed-call screen, or a
      // takeover's permission ask).
      for (let back = 0; back < 3 && ['verify', 'confirm-number', 'allow-access', 'app-permission'].includes(first.kind); back++) {
        // The missed-call screen ignores the Back key; its toolbar's Back returns to the number form (12-06).
        if (first.kind === 'allow-access') await this.clickItem('desc', 'Back');
        // A permission ask left by a takeover that stopped: Not now returns to Business's offer (12-06).
        else if (first.kind === 'app-permission') await this.clickItem('id', this.app.ids + 'cancel');
        else await this.ui.key('KEYCODE_BACK');
        await this.ui.pause(1_200);
        first = (await this.screen()).screen;
      }
      // An earlier try that submitted the number may have left Business's "Verified" dialog: finishing proves the account.
      if (first.kind === 'verified') return first;
      if (!fresh.includes(first.kind)) {
        throw new JourneyError(`${this.app.label} of Android user ${androidUser} is not fresh (${describe(first)}).`);
      }
    }
    for (let step = 0; step < 8; step++) {
      const { screen } = await this.screen(15_000);
      if (screen.kind === 'phone-entry') break;
      if (screen.kind === 'rom-alert') await this.ui.actOk('*', 'id', 'android:id/button2', 'click');
      else if (screen.kind === 'eula') await this.clickItem('id', this.app.ids + 'eula_accept');
      else if (screen.kind === 'companion') await this.clickItem('desc', 'More options');
      else if (screen.kind === 'other-app-found' && screen.digits === number) return this.migrateFromWhatsApp(androidUser);
      else if (screen.kind === 'other-app-found') await this.clickItem('id', this.app.ids + 'use_a_different_number');
      else if (screen.kind === 'number-hint') await this.ui.actOk('*', 'id', 'android:id/button2', 'click');
      else if (screen.kind === 'menu' && screen.items.includes('Register new account')) {
        await this.clickItem('text', 'Register new account');
      } else if (screen.kind === 'permission') await this.clickPermission('allow');
      else throw new JourneyError(`Unexpected screen before the number form: ${describe(screen)}.`, failureReason(screen));
      await this.ui.pause(1_500);
    }
    await this.expect(['phone-entry'], 10_000, 'the number form');
    await this.ui.actOk(this.app.pkg, 'id', this.app.ids + 'registration_cc', 'set', parts.countryCode);
    await this.ui.pause(800);
    await this.ui.actOk(this.app.pkg, 'id', this.app.ids + 'registration_phone', 'set', parts.nationalNumber);
    await this.ui.pause(800);
    const { nodes } = await this.screen();
    const typed = digitsOf(nodes.find((n) => n.id === this.app.ids + 'registration_cc')?.text ?? '')
      + digitsOf(nodes.find((n) => n.id === this.app.ids + 'registration_phone')?.text ?? '');
    if (typed !== number) throw new JourneyError('The number form does not hold the number; nothing was submitted.');
    // A tap on Next does not always submit; the accessibility click does.
    await this.clickItem('id', this.app.ids + 'button_view');
    for (let step = 0; step < 4; step++) {
      const next = await this.expect(['confirm-number', 'verify', 'verified', 'dialog', 'banned', 'allow-access', 'other-app-found'], 30_000, 'WhatsApp to ask for the code');
      if (next.kind === 'verify' || next.kind === 'verified') return next;
      // Typed, a number WhatsApp here holds as its active account brings Business's offer back (12-06, GIZ).
      if (next.kind === 'other-app-found' && next.digits === number) return this.migrateFromWhatsApp(androidUser);
      if (next.kind === 'other-app-found') throw new JourneyError(`${this.app.label} offers to take over another number of WhatsApp on this device.`, 'blocked');
      // "Allow access" to verify with a missed call: the only other ways are an SMS or a call to the number's own phone,
      // and nothing on this device receives them (12-06). Nothing was sent; the next try backs out of it.
      if (next.kind === 'allow-access') {
        throw new JourneyError(`${this.app.label} offers only a missed call, an SMS or a call to verify the number: no WhatsApp on this device holds it as its active account.`, 'blocked');
      }
      if (next.kind === 'banned') throw new JourneyError(next.message, 'banned');
      if (next.kind === 'dialog') throw new JourneyError(`WhatsApp refused the number: ${next.title} ${next.message}`.trim(), 'blocked');
      await this.ui.actOk('*', 'id', 'android:id/button1', 'click');
      await this.ui.pause(2_000);
    }
    throw new JourneyError('WhatsApp did not reach the verification screen.');
  }

  /**
   * Business takes over the account WhatsApp holds on the same Android user ("Use <number>"), with its chats and media:
   * no code, and the only way Business verifies that number here (12-06, GIZ: typing it brings the offer back, and a
   * number WhatsApp holds behind its active account gets the missed-call screen). Both apps need media access to hand the
   * chats and media over, and Business contacts access; without them it asks, and the offer comes back. Ends on the
   * profile setup.
   */
  private async migrateFromWhatsApp(androidUser: number): Promise<Migrated> {
    if (this.app.app !== 'business') throw new JourneyError('Only WhatsApp Business takes an account over from WhatsApp.');
    const media = ['READ_MEDIA_IMAGES', 'READ_MEDIA_VIDEO', 'READ_MEDIA_AUDIO', 'READ_EXTERNAL_STORAGE'];
    await this.ui.grant(androidUser, APPS.whatsapp, media);
    await this.ui.grant(androidUser, this.app, [...media, 'READ_CONTACTS', 'WRITE_CONTACTS']);
    await this.clickItem('id', this.app.ids + 'use_consumer_app_info_button');
    await this.ui.waitFor((nodes) => classify(ownNodes(nodes, this.app.pkg), this.display).kind !== 'other-app-found' || null, 15_000, 'the move to start');
    const next = await this.expect(['business-profile', 'business-setup', 'profile-name', 'email', 'offer', 'home', 'app-permission', 'other-app-found', 'dialog', 'banned'],
      180_000, 'WhatsApp Business to take the account over');
    if (next.kind === 'banned') throw new JourneyError(next.message, 'banned');
    if (next.kind === 'app-permission') throw new JourneyError(`${this.app.label} asks for a permission to take the account over: ${next.message}`, 'blocked');
    if (next.kind === 'other-app-found') throw new JourneyError(`${this.app.label} came back to its offer without taking the account over.`, 'blocked');
    if (next.kind === 'dialog') throw new JourneyError(`${this.app.label} did not take the account over: ${next.title} ${next.message}`.trim(), 'blocked');
    return { kind: 'migrated' };
  }

  /** One step of Business's profile setup (see the `business-setup` screen). */
  private async businessSetupStep(action: 'category' | 'hours' | 'next' | 'skip' | 'done'): Promise<void> {
    if (action === 'category') {
      const { nodes } = await this.screen();
      const other = nodes.find((n) => n.desc === 'Other Business' && n.checkable);
      if (!other) throw new JourneyError('The business category step has no "Other Business" choice.');
      if (!other.checked) await this.clickItem('desc', 'Other Business');
      await this.ui.pause(600);
    }
    if (action === 'hours') {
      await this.clickItem('id', this.app.ids + 'biz_hours_always_open_option');
      await this.ui.pause(600);
    }
    const button = action === 'skip' ? 'skip_button' : action === 'done' ? 'done_button' : 'next_button';
    await this.clickItem('id', this.app.ids + button);
  }

  /** After Business verified the number on this device without a code: Continue, then `pin` or `profile` as after a code. */
  async continueVerified(): Promise<'pin' | 'profile'> {
    await this.expect(['verified'], 10_000, 'the verified dialog');
    await this.clickItem('id', this.app.ids + 'continue_button');
    const next = await this.expect(['pin', 'allow-access', 'profile-name', 'business-profile', 'offer', 'permission', 'email', 'home', 'dialog', 'banned'],
      60_000, 'WhatsApp to finish the verification');
    if (next.kind === 'pin') return 'pin';
    if (next.kind === 'banned') throw new JourneyError(next.message, 'banned');
    if (next.kind === 'dialog') throw new JourneyError(`WhatsApp did not finish the verification: ${next.title} ${next.message}`.trim(), 'blocked');
    return 'profile';
  }

  /** After the 6-digit code: `pin` when WhatsApp asks for the two-step PIN, else `profile`. */
  async submitVerificationCode(code: string): Promise<'pin' | 'profile'> {
    if (!/^\d{6}$/.test(code)) throw new JourneyError('A verification code has six digits.');
    await this.expect(['verify'], 10_000, 'the verification screen');
    await this.ui.actOk(this.app.pkg, 'id', this.app.ids + 'verify_sms_code_input', 'set', code);
    const next = await this.expect(['pin', 'allow-access', 'profile-name', 'business-profile', 'offer', 'permission', 'email', 'home', 'dialog', 'banned'],
      60_000, 'WhatsApp to accept the code');
    if (next.kind === 'pin') return 'pin';
    if (next.kind === 'banned') throw new JourneyError(next.message, 'banned');
    if (next.kind === 'dialog') throw new JourneyError(`WhatsApp did not accept the code: ${next.title} ${next.message}`.trim(), 'blocked');
    return 'profile';
  }

  async submitPin(pin: string): Promise<void> {
    if (!/^\d{6}$/.test(pin)) throw new JourneyError('A two-step PIN has six digits.');
    const { nodes } = await this.screen();
    const fields = nodes.filter((n) => n.editable && n.pkg === this.app.pkg);
    if (fields.length !== 1 || !fields[0]!.id) throw new JourneyError('The PIN screen has no single PIN field.');
    await this.ui.actOk(this.app.pkg, 'id', fields[0]!.id, 'set', pin);
    const next = await this.expect(['allow-access', 'profile-name', 'business-profile', 'offer', 'permission', 'email', 'home', 'pin', 'dialog'],
      60_000, 'WhatsApp to accept the PIN');
    if (next.kind === 'pin' || next.kind === 'dialog') throw new JourneyError('WhatsApp did not accept the PIN.', 'blocked');
  }

  /** Permissions, profile name (Business: business name and category), email and offers: then the chat list. */
  async finishRegistration(profileName: string): Promise<void> {
    // Business's profile setup alone takes about ten screens.
    for (let step = 0; step < 20; step++) {
      const { screen } = await this.screen(30_000);
      switch (screen.kind) {
        case 'home':
          return;
        case 'allow-access':
          await this.clickItem('id', this.app.ids + 'secondary_button');
          break;
        case 'permission':
          await this.clickPermission('deny');
          break;
        case 'profile-name':
          await this.ui.actOk(this.app.pkg, 'id', this.app.ids + 'registration_name', 'set', profileName);
          await this.ui.pause(600);
          await this.clickItem('id', this.app.ids + 'button_view');
          break;
        case 'business-profile':
          await this.fillBusinessProfile(profileName, screen.category);
          break;
        case 'offer':
          await this.clickItem('text', screen.skip);
          break;
        case 'app-permission':
          await this.clickItem('id', this.app.ids + 'cancel');
          break;
        case 'business-setup':
          await this.businessSetupStep(screen.action);
          break;
        case 'email':
          await this.clickItem('id', this.app.ids + 'register_email_skip');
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
   * Business, after the code: the business name (the bot's display name) and, when the form asks
   * for one, the first category offered whose name starts with "Other". Then Next.
   */
  private async fillBusinessProfile(name: string, category: string | null): Promise<void> {
    const { nodes } = await this.screen();
    const fields = nodes.filter((n) => n.editable && n.pkg === this.app.pkg && onScreen(n, this.display.width, this.display.height));
    const field = fields.length === 1 ? fields[0] : fields.find((n) => /business name/i.test(`${n.text} ${n.desc}`));
    if (!field?.id) throw new JourneyError('The business profile form has no single business-name field.');
    await this.ui.actOk(this.app.pkg, 'id', field.id, 'set', name);
    await this.ui.pause(600);
    if (category) {
      await this.clickItem('text', category);
      const other = await this.ui.waitFor((all) => sameIds(all).find((n) => /^Other\b/.test(n.text) && onScreen(n, this.display.width, this.display.height)) ?? null,
        10_000, 'the business categories');
      await this.ui.tap(other);
      await this.ui.pause(1_200);
      const after = await this.screen();
      // Some forms take the category on a list screen with its own Done or Save.
      const done = after.nodes.find((n) => ['Done', 'Save', 'OK'].includes(n.text.trim()) && onScreen(n, this.display.width, this.display.height));
      if (done && after.screen.kind !== 'business-profile') await this.ui.tap(done);
      await this.ui.pause(800);
    }
    await this.clickItem('text', 'Next');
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
  if (screen?.kind === 'account-logged-out') return 'account-logged-out';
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
