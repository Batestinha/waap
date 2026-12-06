import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { inventorySchema, type Slot } from '../../primary-device-protocol/src';

/**
 * Which number each slot holds. WhatsApp keeps two accounts per app and Android one app per
 * user, so slots are `u<user>a1` and `u<user>a2`. A second account can only be added to an
 * app that already has a first one, so `a2` is free for use only when `a1` is registered.
 * The file is the sidecar's memory between restarts; `verify` re-reads the truth from the device.
 */
export class Inventory {
  private slots: Slot[];

  constructor(private readonly file: string, private readonly androidUsers: number[]) {
    this.slots = this.load();
  }

  private load(): Slot[] {
    const fresh: Slot[] = this.androidUsers.flatMap((user) => ([1, 2] as const).map((index) => ({
      key: `u${user}a${index}`,
      androidUser: user,
      index,
      number: null,
      profileName: null,
      state: 'unknown' as const,
      checkedAt: null
    })));
    let stored: Slot[] = [];
    try {
      stored = inventorySchema.parse(JSON.parse(readFileSync(this.file, 'utf8'))).slots;
    } catch {
      stored = [];
    }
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

  /** The slot that holds `number` (registered, or being registered). */
  holding(number: string): Slot | undefined {
    const slot = this.slots.find((s) => s.number === number && ['registered', 'registering', 'logged-out', 'banned', 'unknown'].includes(s.state));
    return slot ? { ...slot } : undefined;
  }

  /** The first slot a new account can go into, or the requested one when it is usable. */
  freeSlot(requested?: string): Slot | undefined {
    // A logged-out slot can take a number again when asked for by key (its app no longer holds that
    // account); otherwise it keeps the record of the account WhatsApp logged out.
    const usable = (slot: Slot) => {
      if (slot.state !== 'free' && !(slot.state === 'logged-out' && slot.key === requested)) return false;
      if (slot.index === 1) return true;
      return this.otherRegistered(slot);
    };
    const candidates = requested ? this.slots.filter((s) => s.key === requested) : this.slots;
    const slot = candidates.find(usable);
    return slot ? { ...slot } : undefined;
  }

  /** Whether the slot's app already holds another account, so a new one is added as its second. */
  otherRegistered(slot: Pick<Slot, 'key' | 'androidUser'>): boolean {
    return this.slots.some((s) => s.androidUser === slot.androidUser && s.key !== slot.key && s.state === 'registered');
  }

  update(key: string, patch: Partial<Omit<Slot, 'key' | 'androidUser' | 'index'>>): Slot {
    const index = this.slots.findIndex((s) => s.key === key);
    if (index < 0) throw new Error(`Unknown slot ${key}.`);
    this.slots[index] = { ...this.slots[index]!, ...patch };
    this.save();
    return { ...this.slots[index]! };
  }

  /**
   * Records what one Android user's WhatsApp holds now. Known numbers keep their slot; a new
   * number takes the first free index; a recorded number that is gone becomes `logged-out`.
   */
  recordUser(androidUser: number, observed: { kind: 'accounts'; accounts: Array<{ name: string; digits: string }> } | { kind: 'fresh' } | { kind: 'state'; state: Slot['state'] }): void {
    const now = new Date().toISOString();
    const mine = this.slots.filter((s) => s.androidUser === androidUser);
    if (observed.kind === 'fresh') {
      for (const slot of mine) {
        if (slot.state !== 'registering') this.update(slot.key, { number: null, profileName: null, state: 'free', checkedAt: now });
      }
      return;
    }
    if (observed.kind === 'state') {
      for (const slot of mine) {
        if (slot.number && slot.state !== 'registering') this.update(slot.key, { state: observed.state, checkedAt: now });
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
      const open = this.slots.find((s) => s.androidUser === androidUser && !s.number && s.state !== 'registering');
      if (open) this.update(open.key, { number: account.digits, profileName: account.name, state: 'registered', checkedAt: now });
    }
    for (const slot of this.slots.filter((s) => s.androidUser === androidUser)) {
      if (slot.state === 'registering') continue;
      if (slot.number && !seen.has(slot.number)) this.update(slot.key, { state: 'logged-out', checkedAt: now });
      if (!slot.number) this.update(slot.key, { state: 'free', checkedAt: now });
    }
  }
}
