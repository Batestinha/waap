import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { APP_KEY_LETTER, inventorySchema, slotHolding, type App, type Slot } from '../../primary-device-protocol/src';

/** Where a slot's account lives: one app of one Android user. */
export interface AppInstance {
  androidUser: number;
  app: App;
}

/**
 * Which number each slot holds. WhatsApp and WhatsApp Business each keep two accounts, and
 * every Android user has its own copy of each app, so slots are `u<user>a1`, `u<user>a2`
 * (WhatsApp) and `u<user>b1`, `u<user>b2` (Business, for users that have it). A second account
 * can only be added to an app that already has a first one, so index 2 is usable only when the
 * same app's index 1 is registered. The file is the sidecar's memory between restarts; `verify`
 * re-reads the truth from the device.
 */
export class Inventory {
  private slots: Slot[];
  private instances: AppInstance[];

  /**
   * Every Android user's WhatsApp, and the apps the device showed before (the stored slots) or shows now
   * (`addApps`, from each hello). `businessUsers` (PRIMARY_DEVICE_BUSINESS_USERS) is only a first guess for a
   * sidecar that has not read the device yet.
   */
  constructor(private readonly file: string, private readonly androidUsers: number[], businessUsers: number[] = []) {
    const stored = this.stored();
    const wanted = (androidUser: number, app: App) => app === 'whatsapp' || businessUsers.includes(androidUser)
      || stored.some((slot) => slot.androidUser === androidUser && slot.app === app);
    this.instances = androidUsers.flatMap((androidUser) => (['whatsapp', 'business'] as const)
      .filter((app) => wanted(androidUser, app)).map((app) => ({ androidUser, app })));
    this.slots = this.load(stored);
  }

  /**
   * Adds the apps the device has installed for its users that hold no slots yet (WhatsApp Business installed for
   * a user). Slots are never taken away here: an app that is gone keeps its record until the device is checked.
   */
  addApps(installed: AppInstance[]): void {
    const added = installed.filter((where) => this.androidUsers.includes(where.androidUser)
      && !this.instances.some((known) => known.androidUser === where.androidUser && known.app === where.app));
    if (!added.length) return;
    this.instances = [...this.instances, ...added]
      .sort((a, b) => a.androidUser - b.androidUser || (a.app === b.app ? 0 : a.app === 'whatsapp' ? -1 : 1));
    this.slots = [...this.slots, ...added.flatMap((where) => this.freshSlots(where))];
    this.save();
  }

  /** Every app that holds slots, WhatsApp before Business per user. */
  apps(): AppInstance[] {
    return this.instances.map((instance) => ({ ...instance }));
  }

  private freshSlots({ androidUser, app }: AppInstance): Slot[] {
    return ([1, 2] as const).map((index) => ({
      key: `u${androidUser}${APP_KEY_LETTER[app]}${index}`,
      androidUser,
      app,
      index,
      number: null,
      profileName: null,
      state: 'unknown' as const,
      checkedAt: null
    }));
  }

  private stored(): Slot[] {
    try {
      return inventorySchema.parse(JSON.parse(readFileSync(this.file, 'utf8'))).slots;
    } catch {
      return [];
    }
  }

  private load(stored: Slot[]): Slot[] {
    const fresh: Slot[] = this.instances.flatMap((where) => this.freshSlots(where));
    return fresh.map((slot) => {
      const known = stored.find((s) => s.key === slot.key);
      // A job does not survive a restart: a slot left "registering" must be verified again.
      return known ? { ...known, state: known.state === 'registering' ? 'unknown' : known.state } : slot;
    });
  }

  private save(): void {
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ slots: this.slots }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  list(): Slot[] {
    return this.slots.map((s) => ({ ...s }));
  }

  get(key: string): Slot | undefined {
    const slot = this.slots.find((s) => s.key === key);
    return slot ? { ...slot } : undefined;
  }

  /** The slot that holds `number` (see `slotHolding`: after a move, where it is registered now). */
  holding(number: string): Slot | undefined {
    const slot = slotHolding(this.slots, number);
    return slot ? { ...slot } : undefined;
  }

  /**
   * The requested slot when it is usable, else the first slot a new account can go into. Consoles with a placement
   * policy (12-07) always name the slot; without a request WhatsApp Business slots come first, as before, unless
   * `app` says.
   */
  freeSlot(requested?: string, app?: App, nearUser?: number): Slot | undefined {
    // A logged-out slot can take a number again when asked for by key (its app no longer holds that
    // account); otherwise it keeps the record of the account WhatsApp logged out.
    const usable = (slot: Slot) => {
      if (slot.state !== 'free' && !(slot.state === 'logged-out' && slot.key === requested)) return false;
      if (slot.index === 1) return true;
      return this.otherRegistered(slot);
    };
    // Then the Android user of `nearUser` (a move: WhatsApp shows the code in the app the number leaves).
    const rank = (slot: Slot) => (slot.app === 'business' ? 0 : 2) + (nearUser === undefined || slot.androidUser === nearUser ? 0 : 1);
    const candidates = requested
      ? this.slots.filter((s) => s.key === requested)
      : this.slots.filter((s) => !app || s.app === app).sort((a, b) => rank(a) - rank(b));
    const slot = candidates.find(usable);
    return slot ? { ...slot } : undefined;
  }

  /** Whether the slot's app already holds another account, so a new one is added as its second. */
  otherRegistered(slot: Pick<Slot, 'key' | 'androidUser' | 'app'>): boolean {
    return this.slots.some((s) => s.androidUser === slot.androidUser && s.app === slot.app && s.key !== slot.key && s.state === 'registered');
  }

  update(key: string, patch: Partial<Omit<Slot, 'key' | 'androidUser' | 'app' | 'index'>>): Slot {
    const index = this.slots.findIndex((s) => s.key === key);
    if (index < 0) throw new Error(`Unknown slot ${key}.`);
    const previous = this.slots[index]!;
    this.slots[index] = { ...previous, ...patch };
    if (previous.number !== this.slots[index]!.number) delete this.slots[index]!.notice;
    this.save();
    return { ...this.slots[index]! };
  }

  release(key: string): void {
    this.update(key, { number: null, profileName: null, state: 'free', checkedAt: new Date().toISOString() });
  }

  /**
   * Records what one app of one Android user holds now. Known numbers keep their slot; a new
   * number takes the first free index; a recorded number that is gone stays `logged-out` until the scan confirms a move.
   */
  recordApp(where: AppInstance, observed: { kind: 'accounts'; accounts: Array<{ name: string; digits: string }> } | { kind: 'fresh' } | { kind: 'state'; state: Slot['state'] }): void {
    const now = new Date().toISOString();
    const inApp = (s: Slot) => s.androidUser === where.androidUser && s.app === where.app;
    const mine = this.slots.filter(inApp);
    if (observed.kind === 'fresh') {
      for (const slot of mine) {
        if (slot.state !== 'registering') this.update(slot.key, { number: null, profileName: null, state: 'free', checkedAt: now });
      }
      return;
    }
    if (observed.kind === 'state') {
      for (const slot of mine) {
        if (!slot.number || slot.state === 'registering') continue;
        if (observed.state === 'logged-out' && slot.state === 'banned') continue;
        this.update(slot.key, { state: observed.state, checkedAt: now });
      }
      return;
    }
    const seen = new Set<string>();
    for (const account of observed.accounts) {
      seen.add(account.digits);
      const existing = mine.find((s) => s.number === account.digits);
      if (existing) {
        this.update(existing.key, { profileName: account.name, state: 'registered', checkedAt: now });
        continue;
      }
      const open = this.slots.find((s) => inApp(s) && !s.number && s.state !== 'registering');
      if (open) this.update(open.key, { number: account.digits, profileName: account.name, state: 'registered', checkedAt: now });
    }
    for (const slot of this.slots.filter(inApp)) {
      if (slot.state === 'registering') continue;
      if (slot.number && !seen.has(slot.number)) {
        if (slot.state === 'banned') continue;
        this.update(slot.key, { state: 'logged-out', checkedAt: now });
        continue;
      }
      if (!slot.number) this.update(slot.key, { state: 'free', checkedAt: now });
    }
  }
}
