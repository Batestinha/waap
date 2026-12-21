import { randomUUID } from 'node:crypto';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import {
  androidUserKind,
  redactNumbers,
  type App,
  type Hello,
  type LinkCodeResult,
  type Registration,
  type Slot
} from '../../primary-device-protocol/src';
import { Adb } from './adb';
import { AppLock } from './appLock';
import { Inventory, type AppInstance } from './inventory';
import { JourneyError, WhatsAppJourneys } from './whatsapp';
import type { DisplayDensity } from './viewport';

export class ServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** Who holds the device: a UI journey of this sidecar, or the viewport (showing an account, or a person in control). */
export type DeviceHolder = 'journey' | 'viewport-show' | 'viewport-control';

/**
 * One device, one UI journey at a time. Waiting is bounded: pairing codes expire. A journey that has
 * to wait for a person in the viewport takes the device from them (user 12-06: background steps move
 * the operators to WhatsApp Web, and the screen stays theirs until the step ends).
 */
class DeviceLock {
  private tail: Promise<void> = Promise.resolve();
  private held: DeviceHolder | null = null;
  private readonly listeners = new Set<(holder: DeviceHolder | null) => void>();
  private readonly preempters = new Set<() => void>();
  /** Journeys waiting for the device now. */
  private waiting = 0;

  /** Journeys wait for the device: a person's control must end. */
  get journeyWaiting(): boolean {
    return this.waiting > 0;
  }

  onPreempt(preempt: () => void): () => void {
    this.preempters.add(preempt);
    return () => this.preempters.delete(preempt);
  }

  private preempt(): void {
    for (const preempt of this.preempters) {
      try {
        preempt();
      } catch {
        // A preempter never decides whether the journey runs.
      }
    }
  }

  get busy(): boolean {
    return this.held !== null;
  }

  get holder(): DeviceHolder | null {
    return this.held;
  }

  onChange(listener: (holder: DeviceHolder | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(holder: DeviceHolder | null): void {
    this.held = holder;
    for (const listener of this.listeners) {
      try {
        listener(holder);
      } catch {
        // A listener never decides whether the device step runs.
      }
    }
  }

  async run<T>(waitMs: number, task: () => Promise<T>, holder: DeviceHolder = 'journey'): Promise<T> {
    let release!: () => void;
    const previous = this.tail;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    let timer: NodeJS.Timeout | undefined;
    if (holder === 'journey') {
      this.waiting += 1;
      if (this.held === 'viewport-control') this.preempt();
    }
    const acquired = await Promise.race([
      previous.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); })
    ]).finally(() => {
      if (holder === 'journey') this.waiting -= 1;
    });
    clearTimeout(timer);
    if (!acquired) {
      // Keep the queue order: this slot releases as soon as the previous holder does.
      void previous.then(release);
      throw new ServiceError(409, 'busy', 'The primary device is busy with another step.');
    }
    this.set(holder);
    try {
      return await task();
    } finally {
      this.set(null);
      release();
    }
  }
}

interface Job extends Registration {
  displayName: string;
  /** Another slot here that holds the same number (a move: another Android user, or the other app), if any. */
  sourceSlot: string | null;
  expiresAt: number;
}

const CODE_WAIT_MS = 20 * 60 * 1000;
const LINK_LOCK_WAIT_MS = 60 * 1000;

export class PrimaryDeviceService {
  private readonly lock = new DeviceLock();
  private readonly jobs = new Map<string, Job>();
  private stepGuard: (() => Promise<void>) | null = null;
  /** Keeps the display inside one WhatsApp app while a person controls it (the viewport's). */
  readonly appLock: AppLock;
  /** Android users whose on-screen keyboard is off (omitSoftKeyboard). */
  private readonly keyboardOnly = new Set<number>();

  private reclaiming = false;

  constructor(
    private readonly adb: Adb,
    private readonly journeys: WhatsAppJourneys,
    private readonly inventory: Inventory,
    private readonly revision: string,
    private readonly journalFile: string
  ) {
    this.appLock = new AppLock(adb);
  }

  /** Holds the device for one step, after making sure adb reaches it and the display is as steps expect. */
  private device<T>(waitMs: number, task: () => Promise<T>, holder: DeviceHolder = 'journey'): Promise<T> {
    return this.lock.run(waitMs, async () => {
      const state = await this.adb.ensureConnected().catch(() => 'offline' as const);
      if (state !== 'device') throw new ServiceError(503, 'device-unreachable', `The primary device is ${state}.`);
      await this.stepGuard?.();
      return task();
    }, holder);
  }

  /**
   * Runs `guard` before every step (after adb answers, inside the lock): the viewport puts the display
   * back to the size and density the journeys read. A person's control (holdForViewport) skips it.
   */
  guardSteps(guard: () => Promise<void>): void {
    this.stepGuard = guard;
  }

  /** Android's display density, for the viewport: never set, only read and reset (DeviceDisplay). */
  readonly displayDensity: DisplayDensity = {
    read: async () => {
      const said = await this.adb.shellOk(['wm', 'density'], { timeoutMs: 15_000 });
      const physical = /Physical density: (\d+)/.exec(said);
      if (!physical) throw new Error(`wm density said: ${said.trim().slice(0, 80)}`);
      const override = /Override density: (\d+)/.exec(said);
      return { own: Number(physical[1]), override: override ? Number(override[1]) : null };
    },
    reset: async () => {
      await this.adb.shellOk(['wm', 'density', 'reset'], { timeoutMs: 15_000 });
    }
  };

  /** Who holds the device now, and when that changes (the viewport stops frames during other steps). */
  deviceHolder(): DeviceHolder | null {
    return this.lock.holder;
  }

  onDeviceHolder(listener: (holder: DeviceHolder | null) => void): () => void {
    return this.lock.onChange(listener);
  }

  /** A journey needs the device while a person controls it in the viewport: the viewport ends that control. */
  onJourneyWaiting(preempt: () => void): () => void {
    return this.lock.onPreempt(preempt);
  }

  /**
   * Brings the account of `number` to the front for the viewport and proves it on its profile page,
   * ending on its chat list. Returns the slot that holds it.
   */
  async showAccount(number: string, waitMs = LINK_LOCK_WAIT_MS): Promise<Slot> {
    const slot = this.inventory.holding(number);
    if (!slot || slot.state !== 'registered') throw new ServiceError(404, 'not-held', 'No slot on the primary device holds this number.');
    if (this.waitingJobFor(slot)) throw new ServiceError(409, 'busy', 'A registration is waiting in the same WhatsApp app.');
    await this.device(waitMs, async () => {
      await this.omitSoftKeyboard();
      return this.journeys.forApp(slot.app).present(slot.androidUser, number);
    }, 'viewport-show');
    return slot;
  }

  /**
   * The console types through the display's keyboard, so Android's on-screen keyboard would only cover
   * half of WhatsApp. On every Android user each input method's package is disabled (`pm disable-user`
   * lasts across reboots; Android enables a default again after `ime disable` leaves none), and Android
   * is told not to show one beside a hardware keyboard. Once per user while the sidecar runs; a failure
   * is journaled and never stops the viewer (`pm enable --user N <package>` undoes it).
   */
  private async omitSoftKeyboard(): Promise<void> {
    const users = parseAndroidUsers((await this.adb.shell(['pm', 'list', 'users']).catch(() => null))?.stdout ?? '');
    for (const { id } of users) {
      if (this.keyboardOnly.has(id)) continue;
      const user = String(id);
      try {
        await this.adb.shellOk(['settings', 'put', '--user', user, 'secure', 'show_ime_with_hard_keyboard', '0'], { timeoutMs: 15_000 });
        const listed = await this.adb.shellOk(['ime', 'list', '-s', '-a', '--user', user], { timeoutMs: 15_000 });
        const packages = [...new Set(listed.split('\n').map((line) => line.trim().split('/')[0] ?? '').filter((p) => /^[A-Za-z][\w.]*$/.test(p)))];
        for (const pkg of packages) await this.adb.shellOk(['pm', 'disable-user', '--user', user, pkg], { timeoutMs: 15_000 });
        this.keyboardOnly.add(id);
        if (packages.length) this.journal('soft-keyboard', 'omitted', `user ${user}: ${packages.join(', ')}`);
      } catch (error) {
        this.journal('soft-keyboard', 'failed', `user ${user}: ${(error as Error).message}`);
      }
    }
  }

  /**
   * Holds the device for a person in the viewport until `released` settles. Resolves once held;
   * refuses with `busy` when another step keeps it past `waitMs`, or when a journey waits for it:
   * the device's own steps come first.
   */
  async holdForViewport(waitMs: number, released: Promise<void>): Promise<void> {
    let acquired!: () => void;
    const held = new Promise<void>((resolve) => { acquired = resolve; });
    const run = this.lock.run(waitMs, async () => {
      if (this.lock.journeyWaiting) throw new ServiceError(409, 'busy', 'A background step needs the primary device.');
      acquired();
      await released;
    }, 'viewport-control');
    run.catch(() => undefined);
    await Promise.race([held, run]);
  }

  journal(op: string, outcome: string, detail = ''): void {
    const line = JSON.stringify({ at: new Date().toISOString(), op, outcome, detail: redactNumbers(detail).slice(0, 400) });
    try {
      if ((statSync(this.journalFile, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024) {
        renameSync(this.journalFile, `${this.journalFile}.1`);
      }
      appendFileSync(this.journalFile, `${line}\n`, { mode: 0o600 });
    } catch {
      // The journal is evidence, never a reason to fail a step.
    }
  }

  async hello(): Promise<Hello> {
    const connection = await this.adb.ensureConnected().catch(() => 'offline' as const);
    const reachable = connection === 'device';
    let booted = false;
    let androidUsers: Hello['device']['androidUsers'] = [];
    let whatsappVersion: string | null = null;
    let businessVersion: string | null = null;
    if (reachable) {
      booted = (await this.adb.shell(['getprop', 'sys.boot_completed']).catch(() => null))?.stdout.trim() === '1';
      const users = (await this.adb.shell(['pm', 'list', 'users']).catch(() => null))?.stdout ?? '';
      const packages = {
        whatsapp: (await this.adb.shell(['dumpsys', 'package', 'com.whatsapp']).catch(() => null))?.stdout ?? null,
        business: (await this.adb.shell(['dumpsys', 'package', 'com.whatsapp.w4b']).catch(() => null))?.stdout ?? null
      };
      const version = (dump: string | null) => /versionName=(\S+)/.exec(dump ?? '')?.[1] ?? null;
      whatsappVersion = version(packages.whatsapp);
      businessVersion = version(packages.business);
      const installed = installedApps(packages);
      androidUsers = parseAndroidUsers(users).map((user) => ({ ...user, ...(installed ? { apps: installed.get(user.id) ?? [] } : {}) }));
      // A user the device shows with WhatsApp Business (or WhatsApp) installed gets its slots.
      if (installed) this.inventory.addApps([...installed].flatMap(([androidUser, apps]) => apps.map((app) => ({ androidUser, app }))));
    }
    return {
      protocols: [1],
      revision: this.revision,
      device: { reachable, booted, androidUsers, whatsappVersion, businessVersion },
      busy: this.lock.busy,
      holder: this.lock.holder
    };
  }

  inventorySlots(): Slot[] {
    return this.inventory.list();
  }

  /** Verify both ends of a move in this scan. A stored registration can itself be stale. */
  async verifyInventory(): Promise<Slot[]> {
    return this.device(LINK_LOCK_WAIT_MS, async () => {
      const confirmed = new Set<string>();
      const absent: Slot[] = [];
      const dialogs: Slot[] = [];
      const record = (where: AppInstance, accounts: Array<{ name: string; digits: string }>) => {
        this.inventory.recordApp(where, { kind: 'accounts', accounts });
        for (const slot of this.inventory.list()) {
          if (slot.androidUser !== where.androidUser || slot.app !== where.app || !slot.number) continue;
          if (slot.state === 'registered' && accounts.some(a => a.digits === slot.number)) confirmed.add(slot.key);
          if (slot.state === 'logged-out' && !accounts.some(a => a.digits === slot.number)) absent.push(slot);
        }
      };
      for (const where of this.inventory.apps()) {
        if (this.waitingJobFor(where)) continue;
        const journeys = this.journeys.forApp(where.app);
        try {
          record(where, await journeys.accounts(where.androidUser));
        } catch (error) {
          const reason = error instanceof JourneyError ? error.reason : 'ui';
          const occupants = this.inventory.list().filter(s => s.androidUser === where.androidUser && s.app === where.app &&
            s.number && (s.state === 'registered' || s.state === 'banned'));
          const notice = error instanceof JourneyError ? error.restriction : undefined;
          if (occupants.length === 1 && (notice || reason === 'banned')) {
            const observedAt = Date.now();
            this.inventory.update(occupants[0]!.key, { notice: { kind: notice?.type ?? 'ban', active: notice?.active ?? true,
              observedAt, ...(notice?.remainingSeconds ? { endsAt: observedAt + notice.remainingSeconds * 1000 } : {}) } });
          }
          if (reason === 'not-registered') this.inventory.recordApp(where, { kind: 'fresh' });
          else if (reason === 'banned' || reason === 'logged-out') this.inventory.recordApp(where, { kind: 'state', state: reason });
          else if (error instanceof JourneyError && reason === 'account-logged-out' && error.digits) {
            const slot = this.inventory.list().find(s => s.androidUser === where.androidUser && s.app === where.app && s.number === error.digits);
            if (slot && slot.state !== 'banned' && slot.state !== 'registering') {
              dialogs.push(this.inventory.update(slot.key, { state: 'logged-out', checkedAt: new Date().toISOString() }));
              continue;
            }
          }
          this.journal('verify-inventory', 'failed', `user ${where.androidUser} ${where.app}: ${(error as Error).message}`);
        }
      }
      const moved = (source: Slot) => {
        const current = this.inventory.get(source.key);
        return current?.state === 'logged-out' && current.number === source.number && !this.waitingJobFor(source)
          && this.inventory.list().some(s => confirmed.has(s.key) && s.state === 'registered' && s.number === source.number
            && (s.androidUser !== source.androidUser || s.app !== source.app));
      };
      // Only a matching, numbered Remove account prompt is eligible during an ordinary scan.
      for (const slot of dialogs) {
        if (!slot.number || !moved(slot)) continue;
        const journeys = this.journeys.forApp(slot.app);
        try {
          await journeys.removeLoggedOutAccount(slot.androidUser, slot.number, 'numbered');
          const remaining = await journeys.accounts(slot.androidUser);
          record(slot, remaining);
          if (!remaining.some(a => a.digits === slot.number)) this.journal('verify-inventory', 'removed-moved-account', `slot ${slot.key}`);
        } catch (error) {
          this.journal('verify-inventory', 'failed', `slot ${slot.key}: ${(error as Error).message}`);
        }
      }
      for (const slot of absent) {
        if (moved(slot)) this.inventory.release(slot.key);
      }
      this.journal('verify-inventory', 'done');
      return this.inventory.list();
    });
  }

  /** A single-account logout does not name its number. Require explicit, slot-specific approval
   * and the other app's live profile before deleting any local chats. Never run from a scan. */
  async reclaimMoved(input: { source: string; destination: string; number: string; checkedAt: string } & (
    { deleteLocalChats: true } | { confirmEmptyOnly: true }
  )) {
    if (this.lock.busy || this.reclaiming) throw new ServiceError(409, 'busy', 'The primary device is busy.');
    this.reclaiming = true;
    try {
      return await this.device(LINK_LOCK_WAIT_MS, async () => {
        const source = this.inventory.get(input.source);
        const destination = this.inventory.get(input.destination);
        const verifyOnly = 'confirmEmptyOnly' in input && input.confirmEmptyOnly === true;
        const authorized = 'deleteLocalChats' in input && input.deleteLocalChats === true;
        if (verifyOnly === authorized || source?.state !== 'logged-out' || source.number !== input.number ||
            source.checkedAt !== input.checkedAt || destination?.state !== 'registered' || destination.number !== source.number ||
            source.androidUser !== destination.androidUser || source.app === destination.app ||
            (source.notice?.active && source.notice.kind === 'ban') ||
            this.inventory.list().some(s => s.androidUser === source.androidUser && s.app === source.app &&
              s.key !== source.key && (s.state !== 'free' || s.number !== null))) {
          throw new ServiceError(409, 'conflict', 'The old copy is not an isolated, moved registration.');
        }
        if (this.waitingJobFor(source) || this.waitingJobFor(destination)) {
          throw new ServiceError(409, 'busy', 'A registration is in progress.');
        }
        if (verifyOnly) {
          await this.journeys.forApp(source.app).confirmEmptyInFront(source.androidUser);
          this.inventory.release(source.key);
          this.journal('move-source', 'absent', 'slot ' + source.key);
          return { source: source.key, state: 'free', outcome: 'absent' };
        }
        const profile = await this.journeys.forApp(destination.app).activeProfile(destination.androidUser);
        if (profile.phoneDigits !== source.number) {
          throw new ServiceError(409, 'identity', 'The active profile does not match the moved account.');
        }
        const outcome = await this.journeys.forApp(source.app).removeLoggedOutAccount(source.androidUser, source.number, 'single');
        this.inventory.release(source.key);
        this.journal('move-source', outcome, `slot ${source.key}`);
        return { source: source.key, state: 'free', outcome };
      });
    } catch (error) {
      this.journal('move-source', 'failed', `slot ${input.source}: ${(error as Error).message}`);
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(409, 'unconfirmed', 'Could not verify the moved account and confirm that the old app is empty.');
    } finally {
      this.reclaiming = false;
    }
  }

  /**
   * After a move: takes the account WhatsApp logged out of the app the number left, so that slot is free for another.
   * A failure here leaves the slot recorded as logged out and never fails the move.
   */
  private async clearSource(key: string, number: string): Promise<void> {
    const source = this.inventory.list().find((s) => s.key === key);
    if (!source) return;
    try {
      const outcome = await this.device(LINK_LOCK_WAIT_MS, () => this.journeys.forApp(source.app).removeLoggedOutAccount(source.androidUser, number, 'move'));
      this.inventory.release(key);
      this.journal('move-source', outcome, `slot ${key}`);
    } catch (error) {
      this.journal('move-source', 'failed', `slot ${key}: ${redactNumbers((error as Error).message)}`);
    }
  }

  async linkCode(number: string, code: string): Promise<LinkCodeResult> {
    const slot = this.inventory.holding(number);
    if (!slot || slot.state === 'registering') {
      return { result: 'refused', reason: 'not-held', message: 'No slot on the primary device holds this number.' };
    }
    if (this.waitingJobFor(slot)) {
      return { result: 'refused', reason: 'busy', message: 'A registration is waiting for its code in the same WhatsApp app.' };
    }
    try {
      return await this.device(LINK_LOCK_WAIT_MS, async () => {
        try {
          const done = await this.journeys.forApp(slot.app).enterLinkCode(slot.androidUser, number, code);
          this.inventory.update(slot.key, { state: 'registered', checkedAt: new Date().toISOString() });
          this.journal('link-code', 'entered', `slot ${slot.key}, ${done.linkedDevices} linked devices`);
          return { result: 'entered' as const, linkedDevices: done.linkedDevices };
        } catch (error) {
          if (!(error instanceof JourneyError)) throw error;
          if (error.reason === 'banned' || error.reason === 'logged-out') this.inventory.update(slot.key, { state: error.reason });
          const reason = error.reason === 'identity' ? 'identity'
            : error.reason === 'blocked' ? 'blocked'
              : error.reason === 'ui' ? 'ui' : 'not-held';
          this.journal('link-code', `refused:${reason}`, error.message);
          return { result: 'refused' as const, reason, message: redactNumbers(error.message) };
        }
      });
    } catch (error) {
      if (error instanceof ServiceError && error.code === 'busy') return { result: 'refused', reason: 'busy', message: error.message };
      throw error;
    }
  }

  async linkedDevices(number: string): Promise<Array<{ name: string; status: string }>> {
    const slot = this.inventory.holding(number);
    if (!slot) throw new ServiceError(404, 'not-held', 'No slot on the primary device holds this number.');
    if (this.waitingJobFor(slot)) throw new ServiceError(409, 'busy', 'A registration is waiting in the same WhatsApp app.');
    return this.device(LINK_LOCK_WAIT_MS, () => this.journeys.forApp(slot.app).linkedDevices(slot.androidUser, number));
  }

  // ---- Registration jobs ----------------------------------------------------------------

  /** A registration that holds the UI of this app of this Android user. */
  private waitingJobFor(where: AppInstance): Job | undefined {
    this.expireJobs();
    return [...this.jobs.values()].find((job) => {
      const slot = this.inventory.get(job.slot);
      return ['starting', 'code-required', 'pin-required', 'finishing'].includes(job.state)
        && slot?.androidUser === where.androidUser && slot.app === where.app;
    });
  }

  private expireJobs(): void {
    for (const job of this.jobs.values()) {
      if ((job.state === 'code-required' || job.state === 'pin-required') && Date.now() > job.expiresAt) {
        this.fail(job, 'Nobody sent the code in time. Start again to get a new one.');
      }
    }
  }

  private view(job: Job): Registration {
    return {
      id: job.id,
      number: job.number,
      slot: job.slot,
      state: job.state,
      channel: job.channel,
      destination: job.destination,
      automatic: job.automatic,
      error: job.error,
      updatedAt: job.updatedAt
    };
  }

  private set(job: Job, patch: Partial<Job>): void {
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
  }

  private fail(job: Job, message: string): void {
    this.set(job, { state: 'failed', error: redactNumbers(message) });
    const slot = this.inventory.get(job.slot);
    // Nothing was registered: the slot is free again (a half-done form is backed out next time).
    if (slot?.state === 'registering') this.inventory.update(job.slot, { state: 'free', number: null, profileName: null });
    this.journal('registration', 'failed', `slot ${job.slot}: ${message}`);
  }

  registration(id: string): Registration {
    this.expireJobs();
    const job = this.jobs.get(id);
    if (!job) throw new ServiceError(404, 'not-found', 'No such registration.');
    return this.view(job);
  }

  register(number: string, displayName: string, requestedSlot?: string, app?: App): Registration {
    if (this.reclaiming) throw new ServiceError(409, 'busy', 'A moved account is being cleared.');
    this.expireJobs();
    const holder = this.inventory.holding(number);
    // Asking for a slot, or for the other app, moves a registered number: that is how a bot goes to WhatsApp Business.
    if (holder && holder.state === 'registered' && !requestedSlot && (!app || holder.app === app)) {
      throw new ServiceError(409, 'already-held', `Slot ${holder.key} already holds this number.`);
    }
    if ([...this.jobs.values()].some((j) => j.number === number && !['registered', 'failed', 'canceled'].includes(j.state))) {
      throw new ServiceError(409, 'in-progress', 'A registration for this number is already running.');
    }
    const slot = this.inventory.freeSlot(requestedSlot, app, holder?.state === 'registered' ? holder.androidUser : undefined);
    if (!slot || (slot.state === 'logged-out' && slot.number !== number)) throw new ServiceError(409, 'no-slot', requestedSlot ? 'That slot is not free.' : 'Every slot on the primary device is in use.');
    if (this.waitingJobFor(slot)) throw new ServiceError(409, 'busy', 'Another registration is running in the same WhatsApp app.');
    const now = new Date().toISOString();
    const job: Job = {
      id: randomUUID(),
      number,
      slot: slot.key,
      state: 'starting',
      channel: null,
      destination: null,
      automatic: false,
      error: null,
      updatedAt: now,
      displayName,
      sourceSlot: holder && holder.state === 'registered' && holder.key !== slot.key ? holder.key : null,
      expiresAt: Date.now() + CODE_WAIT_MS
    };
    this.jobs.set(job.id, job);
    this.inventory.update(slot.key, { state: 'registering', number, profileName: displayName });
    this.journal('registration', 'started', `slot ${slot.key}`);
    void this.runStart(job, slot);
    return this.view(job);
  }

  private async runStart(job: Job, slot: Slot): Promise<void> {
    try {
      const source = job.sourceSlot ? this.inventory.get(job.sourceSlot) : undefined;
      const verify = await this.device(5 * 60 * 1000, async () => {
        // The app a number leaves lets the other app verify it on this device only while it is that app's active account:
        // MAG, behind TB1 in WhatsApp, got Business's missed-call screen instead (12-06).
        if (source) await this.journeys.forApp(source.app).activate(source.androidUser, job.number);
        return this.journeys.forApp(slot.app).startRegistration(slot.androidUser, this.inventory.otherRegistered(slot), job.number);
      });
      if (verify.kind === 'verified') {
        await this.continueVerified(job, slot);
        return;
      }
      if (verify.kind === 'migrated') {
        this.set(job, { state: 'finishing', automatic: true });
        this.journal('registration', 'taken-over-on-device', `slot ${job.slot}`);
        await this.finish(job, slot);
        return;
      }
      this.set(job, { state: 'code-required', channel: verify.channel, destination: verify.destination, expiresAt: Date.now() + CODE_WAIT_MS });
      this.journal('registration', 'code-required', `slot ${job.slot}, channel ${verify.channel}`);
      if (verify.channel === 'whatsapp-other-device' && job.sourceSlot) await this.readCodeAutomatically(job);
    } catch (error) {
      this.fail(job, (error as Error).message);
    }
  }

  /** Business verified the number on this device (WhatsApp here holds it): no code, straight on to the PIN or the profile. */
  private async continueVerified(job: Job, slot: Slot): Promise<void> {
    this.set(job, { state: 'finishing', automatic: true });
    this.journal('registration', 'verified-on-device', `slot ${job.slot}`);
    const journeys = this.journeys.forApp(slot.app);
    const next = await this.device(LINK_LOCK_WAIT_MS, () => journeys.continueVerified());
    if (next === 'pin') {
      this.set(job, { state: 'pin-required', expiresAt: Date.now() + CODE_WAIT_MS });
      this.journal('registration', 'pin-required', `slot ${job.slot}`);
      return;
    }
    await this.finish(job, slot);
  }

  /** The number moves between slots here: read the code where WhatsApp shows it. */
  private async readCodeAutomatically(job: Job): Promise<void> {
    const source = job.sourceSlot ? this.inventory.get(job.sourceSlot) : undefined;
    const target = this.inventory.get(job.slot);
    if (!source || !target) return;
    const code = await this.device(LINK_LOCK_WAIT_MS, () => this.journeys.forApp(source.app).readMoveCode(source.androidUser, job.number)).catch(() => null);
    if (!code) {
      this.journal('registration', 'automatic-code-missing', `slot ${job.slot}`);
      return;
    }
    this.set(job, { automatic: true });
    await this.device(LINK_LOCK_WAIT_MS, async () => {
      await this.journeys.forApp(target.app).open(target.androidUser);
    }).catch(() => undefined);
    await this.submitCode(job.id, code).catch((error: unknown) => this.fail(job, (error as Error).message));
  }

  async submitCode(id: string, code: string): Promise<Registration> {
    const job = this.jobs.get(id);
    if (!job) throw new ServiceError(404, 'not-found', 'No such registration.');
    if (job.state !== 'code-required') throw new ServiceError(409, 'state', `The registration is ${job.state}, not waiting for a code.`);
    const slot = this.inventory.get(job.slot)!;
    this.set(job, { state: 'finishing' });
    try {
      const journeys = this.journeys.forApp(slot.app);
      const next = await this.device(LINK_LOCK_WAIT_MS, async () => {
        await journeys.open(slot.androidUser);
        return journeys.submitVerificationCode(code);
      });
      if (next === 'pin') {
        this.set(job, { state: 'pin-required', expiresAt: Date.now() + CODE_WAIT_MS });
        this.journal('registration', 'pin-required', `slot ${job.slot}`);
        return this.view(job);
      }
      await this.finish(job, slot);
    } catch (error) {
      this.fail(job, (error as Error).message);
    }
    return this.view(job);
  }

  async submitPin(id: string, pin: string): Promise<Registration> {
    const job = this.jobs.get(id);
    if (!job) throw new ServiceError(404, 'not-found', 'No such registration.');
    if (job.state !== 'pin-required') throw new ServiceError(409, 'state', `The registration is ${job.state}, not waiting for a PIN.`);
    const slot = this.inventory.get(job.slot)!;
    this.set(job, { state: 'finishing' });
    try {
      const journeys = this.journeys.forApp(slot.app);
      await this.device(LINK_LOCK_WAIT_MS, async () => {
        await journeys.open(slot.androidUser);
        await journeys.submitPin(pin);
      });
      await this.finish(job, slot);
    } catch (error) {
      this.fail(job, (error as Error).message);
    }
    return this.view(job);
  }

  private async finish(job: Job, slot: Slot): Promise<void> {
    const journeys = this.journeys.forApp(slot.app);
    await this.device(LINK_LOCK_WAIT_MS, async () => {
      await journeys.finishRegistration(job.displayName);
      // Prove the result from the device before recording it.
      const profile = await journeys.activeProfile(slot.androidUser);
      if (profile.phoneDigits !== job.number) throw new JourneyError('After registration the device shows another account.', 'identity');
    });
    this.inventory.update(job.slot, { state: 'registered', number: job.number, profileName: job.displayName, checkedAt: new Date().toISOString() });
    if (job.sourceSlot) {
      // WhatsApp logged the number out of its previous slot here; the app it left keeps a dead account until removed.
      this.inventory.update(job.sourceSlot, { state: 'logged-out', checkedAt: new Date().toISOString() });
      await this.clearSource(job.sourceSlot, job.number);
    }
    this.set(job, { state: 'registered', error: null });
    this.journal('registration', 'registered', `slot ${job.slot}`);
  }

  cancel(id: string): Registration {
    const job = this.jobs.get(id);
    if (!job) throw new ServiceError(404, 'not-found', 'No such registration.');
    if (['registered', 'failed', 'canceled'].includes(job.state)) return this.view(job);
    if (job.state === 'finishing' || job.state === 'starting') throw new ServiceError(409, 'state', 'The device is in the middle of a step; cancel after it.');
    this.set(job, { state: 'canceled' });
    if (this.inventory.get(job.slot)?.state === 'registering') this.inventory.update(job.slot, { state: 'free', number: null, profileName: null });
    this.journal('registration', 'canceled', `slot ${job.slot}`);
    return this.view(job);
  }
}

/** `pm list users`: UserInfo{<id>:<name>:<hex flags>} [running]. The name may hold colons; the flags are the last field. */
export function parseAndroidUsers(output: string): Hello['device']['androidUsers'] {
  return [...output.matchAll(/UserInfo\{(\d+):.*?:([0-9a-fA-F]+)\}( running)?/g)].map((m) => {
    const id = Number(m[1]);
    return { id, running: Boolean(m[3]), kind: androidUserKind(id, Number.parseInt(m[2]!, 16)) };
  });
}

/**
 * The WhatsApp apps installed for each Android user, from `dumpsys package`'s per-user lines (`User 10: … installed=true`).
 * Null when either package could not be read: the inventory then keeps what it has.
 */
export function installedApps(dumps: Record<App, string | null>): Map<number, App[]> | null {
  if (dumps.whatsapp === null || dumps.business === null) return null;
  const result = new Map<number, App[]>();
  for (const app of ['whatsapp', 'business'] as const) {
    for (const m of dumps[app]!.matchAll(/^\s*User (\d+): [^\n]*?\binstalled=(true|false)/gm)) {
      const user = Number(m[1]);
      if (m[2] === 'true') result.set(user, [...(result.get(user) ?? []), app]);
      else if (!result.has(user)) result.set(user, []);
    }
  }
  return result;
}
