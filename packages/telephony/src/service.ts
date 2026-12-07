import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  carrierRuleBodySchema,
  effectiveRule,
  LEASE_MAX_MS,
  SUPPORTED_TELEPHONY_PROTOCOLS,
  type profilePatchSchema,
  type Call,
  type CarrierRule,
  type CarrierRuleBody,
  type Download,
  type Hello,
  type Lease,
  type LeaseCode,
  type Message,
  type Network,
  type Profile,
  type RetentionTarget,
  type RuleOverrides,
  type TelephonyEvent
} from '../../telephony-protocol/src';
import { AtChannel, type Port } from './at';
import { EuiccError, type CardProfile, type Euicc } from './euicc';
import { Modem, type ModemInfo } from './modem';
import { isCarrierMessage, maskCodes, whatsAppCode } from './otp';
import { concatKey, decodePdu, joinParts, PduError, type DeliverPdu } from './pdu';
import { label, readBalance, ruleFor, runVisit, schedule, visitNeeded, type EventOutcome, type VisitPorts } from './retention';
import { newProfile, sameIccid, StateStore, type StoredProfile } from './store';

export class ServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'ServiceError';
  }
}

class Aborted extends Error {
  constructor() {
    super('A more urgent request took the modem.');
  }
}

export interface ServiceConfig {
  revision: string;
  /** The answering number `configured-default` retention targets call (and SMS). */
  retentionTarget: string | null;
  /** How often the retention scheduler looks for a profile to visit. */
  tickMs: number;
  /** How long the modem stays idle before the home profile comes back. */
  homeDelayMs: number;
  /** How often modem status is refreshed while nothing runs. */
  statusEveryMs: number;
  simTimeoutMs: number;
  attachTimeoutMs: number;
  /** Reconnect delay after the modem port closes or fails to open. */
  reconnectMs: number;
  /** How often waits re-check the modem (SIM, registration, a call's state). */
  pollMs: number;
  /** One second of call time; shorter only in tests. */
  secondMs: number;
}

export const DEFAULT_CONFIG: Omit<ServiceConfig, 'revision' | 'retentionTarget'> = {
  tickMs: 5 * 60_000,
  homeDelayMs: 60_000,
  statusEveryMs: 60_000,
  simTimeoutMs: 25_000,
  attachTimeoutMs: 120_000,
  reconnectMs: 15_000,
  pollMs: 1_500,
  secondMs: 1_000
};

type TaskKind = 'registration' | 'check' | 'download' | 'card' | 'retention' | 'home';
const PRIORITY: Record<TaskKind, number> = { registration: 0, check: 1, download: 2, card: 2, retention: 3, home: 4 };
/** Tasks a more urgent one interrupts at their next safe point. */
const PREEMPTIBLE: ReadonlyArray<TaskKind> = ['retention', 'home'];
/**
 * A WhatsApp code sent this long before a registration lease began, or after it ended, still belongs to it: the network
 * timestamps the SMS when the SMSC took it, and WhatsApp may send a code again just after the registration finished.
 */
const CODE_GRACE_MS = 2 * 60_000;

interface Task {
  id: string;
  kind: TaskKind;
  createdAt: number;
  abort: AbortController;
  run: (signal: AbortSignal) => Promise<void>;
}

interface LeaseRecord extends Omit<Lease, 'codeWaiting'> {
  code: { code: string; receivedAt: string } | null;
  collected: boolean;
  ttlMs: number;
  release: () => void;
  finishedAt: number | null;
}

interface CarrierWaiter {
  profileId: string;
  since: number;
  resolve: (seen: boolean) => void;
}

/** One mutual-exclusion lock: lpac must never run twice against the card. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => (release = resolve));
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }
}

export interface ModemPortOpener {
  (): Promise<Port>;
}

/**
 * The telephony sidecar: the modem's AT port, the eSIM card (through lpac), and the queue of tasks
 * that need the one active profile. Tasks run one at a time by priority: a registration lease, an
 * operator's check, a card change or download, a retention visit, and last bringing the home
 * profile back. A retention visit or the home switch yields to anything more urgent.
 */
export class TelephonyService {
  private modem: Modem | null = null;
  private modemInfo: ModemInfo = { model: null, firmware: null };
  private simReady = false;
  private network: Network | null = null;
  private activeIccid: string | null = null;
  private card: { present: boolean; freeBytes: number | null } = { present: false, freeBytes: null };
  private readonly queue: Task[] = [];
  private current: Task | null = null;
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly downloads = new Map<string, Download>();
  private readonly carrierWaiters: CarrierWaiter[] = [];
  private readonly cardLock = new Mutex();
  private readonly drainLock = new Mutex();
  private readonly timers: NodeJS.Timeout[] = [];
  private homeTimer: NodeJS.Timeout | null = null;
  private drainTimer: NodeJS.Timeout | null = null;
  private lastIncomingCallAt = 0;
  private stopped = false;
  private connecting = false;

  constructor(
    readonly store: StateStore,
    private readonly euicc: Euicc,
    private readonly openPort: ModemPortOpener,
    private readonly config: ServiceConfig,
    private readonly clock: () => Date = () => new Date()
  ) {}

  // ---- Life cycle ------------------------------------------------------------------------------

  async start(seeds: Record<string, CarrierRuleBody>): Promise<void> {
    const changed = this.store.applySeeds(seeds);
    if (changed.length) this.store.journal('carriers', 'seeded', changed.join(', '));
    this.store.save();
    await this.connect();
    await this.refreshCard().catch((error: unknown) => this.store.journal('card', 'unreadable', (error as Error).message));
    this.timers.push(setInterval(() => this.tick(), this.config.tickMs));
    this.timers.push(setInterval(() => void this.refreshStatus(), this.config.statusEveryMs));
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    if (this.homeTimer) clearTimeout(this.homeTimer);
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.current?.abort.abort();
    for (const lease of this.leases.values()) lease.release();
    this.modem?.at.close();
  }

  private async connect(): Promise<void> {
    if (this.connecting || this.stopped) return;
    this.connecting = true;
    try {
      const port = await this.openPort();
      const at = new AtChannel(port);
      const modem = new Modem(at);
      at.onUrc((line, next) => this.urc(line, next));
      port.onClose(() => {
        if (this.modem !== modem || this.stopped) return;
        this.modem = null;
        this.simReady = false;
        this.network = null;
        this.activeIccid = null;
        this.store.event('modem-missing', 'critical', null, 'The modem stopped answering: no codes or retention until it is back.');
        this.store.save();
        this.retryConnect();
      });
      await modem.init();
      this.modemInfo = await modem.info().catch(() => ({ model: null, firmware: null }));
      const wasMissing = this.store.state.events.at(-1)?.kind === 'modem-missing';
      this.modem = modem;
      this.store.journal('modem', 'connected', `${this.modemInfo.model ?? 'modem'} ${this.modemInfo.firmware ?? ''}`);
      if (wasMissing) this.store.event('modem-back', 'info', null, 'The modem answers again.');
      await this.refreshStatus();
      this.scheduleDrain();
    } catch (error) {
      this.store.journal('modem', 'unavailable', (error as Error).message);
      this.retryConnect();
    } finally {
      this.connecting = false;
    }
  }

  private retryConnect(): void {
    if (this.stopped) return;
    const timer = setTimeout(() => void this.connect(), this.config.reconnectMs);
    timer.unref?.();
  }

  private requireModem(): Modem {
    if (!this.modem) throw new ServiceError(503, 'modem-missing', 'The modem is not connected.');
    return this.modem;
  }

  private async refreshStatus(): Promise<void> {
    const modem = this.modem;
    // Never between a profile switch's steps: the radio may be off on purpose.
    if (!modem || (this.current && !this.currentIsReadyLease())) return;
    this.simReady = (await modem.simState()) === 'ready';
    this.network = this.simReady ? await modem.network() : null;
    if (this.simReady && !this.activeIccid) this.activeIccid = await modem.iccid();
  }

  private currentIsReadyLease(): boolean {
    return [...this.leases.values()].some((l) => l.state === 'ready' && !l.finishedAt);
  }

  /** Re-reads the card's profiles and brings the store in line with it. */
  async refreshCard(): Promise<CardProfile[]> {
    return this.cardLock.run(async () => {
      let profiles: CardProfile[];
      try {
        profiles = (await this.euicc.list()).filter((p) => p.profileClass === null || p.profileClass === 'operational');
        this.card.freeBytes = (await this.euicc.info().catch(() => null))?.freeBytes ?? this.card.freeBytes;
      } catch (error) {
        if (this.card.present) this.store.event('card-missing', 'critical', null, `The eSIM card does not answer: ${(error as Error).message}`);
        this.card.present = false;
        this.store.save();
        throw error;
      }
      this.card.present = true;
      const now = this.clock();
      for (const entry of profiles) {
        let stored = this.store.profileByIccid(entry.iccid);
        if (!stored) {
          stored = newProfile(entry.iccid, now);
          this.store.state.profiles.push(stored);
          this.store.event('profile-added', 'info', stored.id, `A profile appeared on the card (${entry.serviceProvider ?? 'unknown carrier'}).`);
        }
        stored.enabled = entry.enabled;
        stored.nickname = entry.nickname ?? stored.nickname;
        stored.serviceProvider = entry.serviceProvider;
        if (entry.enabled && this.simReady) this.activeIccid = entry.iccid;
      }
      const gone = this.store.state.profiles.filter((p) => !profiles.some((entry) => sameIccid(entry.iccid, p.iccid)));
      for (const profile of gone) this.store.journal('card', 'profile-gone', label(profile));
      this.store.state.profiles = this.store.state.profiles.filter((p) => !gone.includes(p));
      this.store.save();
      return profiles;
    });
  }

  // ---- The task queue --------------------------------------------------------------------------

  private enqueue<T>(kind: TaskKind, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task: Task = {
        id: randomUUID(),
        kind,
        createdAt: Date.now(),
        abort: new AbortController(),
        run: async (signal) => {
          try {
            resolve(await work(signal));
          } catch (error) {
            reject(error);
          }
        }
      };
      this.queue.push(task);
      this.queue.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || a.createdAt - b.createdAt);
      if (this.homeTimer) {
        clearTimeout(this.homeTimer);
        this.homeTimer = null;
      }
      if (this.current && PREEMPTIBLE.includes(this.current.kind) && PRIORITY[kind] < PRIORITY[this.current.kind]) {
        this.store.journal('queue', 'preempt', `${this.current.kind} yields to ${kind}`);
        this.current.abort.abort();
      }
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.current || this.stopped) return;
    const task = this.queue.shift();
    if (!task) {
      this.scheduleHome();
      return;
    }
    this.current = task;
    try {
      await task.run(task.abort.signal);
    } finally {
      this.current = null;
      void this.pump();
    }
  }

  private busy(): boolean {
    return Boolean(this.current) || this.queue.length > 0;
  }

  private holder(): Hello['holder'] {
    const kind = this.current?.kind;
    if (!kind) return null;
    return kind === 'card' ? 'download' : kind;
  }

  /** After the modem idles a while, the home profile comes back, so its number stays reachable. */
  private scheduleHome(): void {
    if (this.homeTimer || this.stopped) return;
    this.homeTimer = setTimeout(() => {
      this.homeTimer = null;
      const home = this.store.state.profiles.find((p) => p.home);
      if (!home || this.busy() || !this.modem || (this.activeIccid && sameIccid(this.activeIccid, home.iccid) && this.simReady)) return;
      void this.enqueue('home', (signal) => this.activate(home, signal)).catch((error: unknown) => {
        if (!(error instanceof Aborted)) this.store.journal('home', 'failed', (error as Error).message);
      });
    }, this.config.homeDelayMs);
    this.homeTimer.unref?.();
  }

  // ---- Switching profiles ----------------------------------------------------------------------

  private async until(check: () => Promise<boolean>, timeoutMs: number, signal: AbortSignal, everyMs = this.config.pollMs): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal.aborted) throw new Aborted();
      if (await check().catch(() => false)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, everyMs));
    }
  }

  /**
   * Makes `profile` the active one and waits until its network accepts it. SMS still in the modem's
   * store belong to the profile being left, so they are read first.
   */
  async activate(profile: StoredProfile, signal: AbortSignal, phase: (state: 'switching' | 'attaching') => void = () => undefined): Promise<void> {
    const modem = this.requireModem();
    if (this.activeIccid && sameIccid(this.activeIccid, profile.iccid) && this.simReady) {
      const network = await modem.network();
      if (network.registered) {
        this.network = network;
        return;
      }
    }
    phase('switching');
    await this.drainSms();
    const name = label(profile);
    await this.cardLock.run(async () => {
      const entries = await this.euicc.list();
      const entry = entries.find((e) => sameIccid(e.iccid, profile.iccid));
      if (!entry) throw new ServiceError(404, 'not-on-card', `${name} is no longer on the card.`);
      if (!entry.enabled) {
        this.activeIccid = null;
        this.simReady = false;
        await this.euicc.enable(entry.iccid);
        for (const p of this.store.state.profiles) p.enabled = sameIccid(p.iccid, entry.iccid);
      }
    });
    const simUp = async () => (await modem.simState()) === 'ready' && sameIccid((await modem.iccid()) ?? '', profile.iccid);
    let up = await this.until(simUp, this.config.simTimeoutMs, signal);
    if (!up) {
      // The modem did not take the card's refresh: radio off and on makes it read the SIM again.
      this.store.journal('switch', 'radio-cycle', name);
      await modem.setRadio(false);
      await new Promise((resolve) => setTimeout(resolve, 2 * this.config.secondMs));
      await modem.setRadio(true);
      up = await this.until(simUp, this.config.simTimeoutMs * 2, signal);
    }
    if (!up) throw new ServiceError(502, 'sim-not-ready', `The modem did not bring up ${name} after the switch.`);
    this.simReady = true;
    this.activeIccid = profile.iccid;
    await modem.init();
    phase('attaching');
    let network: Network | null = null;
    const attached = await this.until(async () => (network = await modem.network()).registered, this.config.attachTimeoutMs, signal, 2 * this.config.pollMs);
    this.network = network;
    if (!attached) throw new ServiceError(504, 'not-registered', `${name} did not register on its network within ${Math.round(this.config.attachTimeoutMs / 1000)} s.`);
    profile.lastAttachAt = this.clock().toISOString();
    profile.network = network;
    this.store.journal('switch', 'attached', `${name} ${(network as Network | null)?.rat ?? ''}`);
    this.store.save();
    await this.drainSms();
    void this.cardLock.run(() => this.euicc.processNotifications()).catch(() => undefined);
  }

  // ---- Incoming SMS and calls ------------------------------------------------------------------

  private urc(line: string, _next: () => Promise<string | null>): void {
    if (line.startsWith('+CMTI:')) this.scheduleDrain();
    else if (line.startsWith('+CLIP:')) this.incomingCall(/^\+CLIP:\s*"([^"]*)"/.exec(line)?.[1] ?? null);
    else if (line.startsWith('+CPIN:') && !/READY/.test(line)) this.simReady = false;
  }

  private scheduleDrain(): void {
    if (this.drainTimer) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      void this.drainSms().catch((error: unknown) => this.store.journal('sms', 'drain-failed', (error as Error).message));
    }, 500);
    this.drainTimer.unref?.();
  }

  private incomingCall(number: string | null): void {
    const now = Date.now();
    // RING and +CLIP repeat every few seconds while it rings: one record per call.
    if (now - this.lastIncomingCallAt < 30_000) {
      this.lastIncomingCallAt = now;
      return;
    }
    this.lastIncomingCallAt = now;
    const profile = this.activeProfile();
    const call: Call = {
      id: randomUUID(),
      profileId: profile?.id ?? null,
      direction: 'in',
      peer: number ? number.replace(/[^\d+]/g, '').slice(0, 32) || null : null,
      startedAt: this.clock().toISOString(),
      connectedSeconds: 0,
      result: 'missed'
    };
    this.store.state.calls.push(call);
    this.store.journal('call', 'incoming', profile ? label(profile) : 'unknown profile');
    this.store.save();
  }

  activeProfile(): StoredProfile | null {
    if (!this.activeIccid) return null;
    return this.store.profileByIccid(this.activeIccid) ?? null;
  }

  /** Reads every SMS in the modem's store, joins split ones, files them under the active profile, and deletes them. */
  async drainSms(): Promise<void> {
    const modem = this.modem;
    if (!modem) return;
    await this.drainLock.run(async () => {
      const stored = await modem.storedSms();
      if (!stored.length) return;
      const profile = this.activeProfile();
      const groups = new Map<string, Array<{ index: number; pdu: DeliverPdu }>>();
      const now = this.clock().getTime();
      for (const sms of stored) {
        let pdu;
        try {
          pdu = decodePdu(sms.pdu);
        } catch (error) {
          this.store.journal('sms', 'undecodable', error instanceof PduError ? error.message : 'bad PDU');
          await modem.deleteSms(sms.index).catch(() => undefined);
          continue;
        }
        if (pdu.kind !== 'deliver') {
          await modem.deleteSms(sms.index).catch(() => undefined);
          continue;
        }
        const key = concatKey(pdu) ?? `single:${sms.index}`;
        groups.set(key, [...(groups.get(key) ?? []), { index: sms.index, pdu }]);
      }
      for (const parts of groups.values()) {
        const first = parts[0]!.pdu;
        const total = first.concat?.total ?? 1;
        const seqs = new Set(parts.map((p) => p.pdu.concat?.seq ?? 1));
        const age = first.sentAt ? now - Date.parse(first.sentAt) : 0;
        // A split SMS waits in the modem for its missing parts, at most a day.
        if (seqs.size < total && age < 24 * 60 * 60_000) continue;
        this.receive(joinParts(parts.map((p) => p.pdu)), profile);
        this.store.save();
        for (const part of parts) await modem.deleteSms(part.index).catch(() => undefined);
      }
    });
  }

  private receive(pdu: DeliverPdu, profile: StoredProfile | null): void {
    const now = this.clock();
    const code = whatsAppCode(pdu.sender, pdu.text);
    const carrier = profile?.carrier ? this.store.carrier(profile.carrier) : undefined;
    const rule = profile ? ruleFor(profile, carrier)?.rule : undefined;
    const isCarrier = Boolean(rule && isCarrierMessage(pdu.sender, pdu.text, rule.chargeSms.senders, rule.chargeSms.regex));
    const message: Message = {
      id: randomUUID(),
      profileId: profile?.id ?? null,
      sender: pdu.sender.slice(0, 32),
      body: (code ? maskCodes(pdu.text) : pdu.text).slice(0, 2000),
      kind: code ? 'whatsapp-code' : isCarrier ? 'carrier' : 'other',
      sentAt: pdu.sentAt,
      receivedAt: now.toISOString()
    };
    this.store.state.messages.push(message);
    this.store.journal('sms', message.kind, profile ? label(profile) : 'unknown profile');
    if (code) {
      const sent = pdu.sentAt ? Date.parse(pdu.sentAt) : now.getTime();
      const ours = (l: LeaseRecord) => l.purpose === 'registration' && Boolean(profile) && l.profileId === profile!.id
        && sent >= Date.parse(l.createdAt) - CODE_GRACE_MS;
      const lease = [...this.leases.values()].find((l) => ours(l) && !l.finishedAt);
      // Sent while one of our registrations ran (or just after it ended): a late or repeated code, not someone else's.
      const ended = lease ? undefined : [...this.leases.values()].find((l) => ours(l) && l.finishedAt && sent <= l.finishedAt + CODE_GRACE_MS);
      if (lease) {
        // A newer code replaces one not collected yet, and is handed out even after an earlier one was (a resend).
        lease.code = { code, receivedAt: now.toISOString() };
        lease.collected = false;
        this.store.journal('code', 'received-for-lease', profile ? label(profile) : '');
      } else if (ended) {
        this.store.journal('code', 'arrived-after-its-registration', profile ? label(profile) : '');
      } else {
        this.store.event('unsolicited-code', 'critical', profile?.id ?? null,
          `A WhatsApp verification code reached ${profile ? label(profile) : 'a profile'} while no registration was running here: someone may be trying to register this number elsewhere.`);
      }
    }
    if (isCarrier && profile) {
      const sent = pdu.sentAt ? Date.parse(pdu.sentAt) : now.getTime();
      for (const waiter of this.carrierWaiters.splice(0)) {
        if (waiter.profileId === profile.id && sent >= waiter.since) waiter.resolve(true);
        else this.carrierWaiters.push(waiter);
      }
    }
  }

  // ---- Leases ----------------------------------------------------------------------------------

  requestLease(number: string, purpose: 'registration' | 'check', ttlMs?: number): Lease {
    const profile = this.store.profileByNumber(number);
    if (!profile) throw new ServiceError(404, 'not-on-card', 'No profile on the card carries this number.');
    this.forgetOldLeases();
    const ttl = Math.min(ttlMs ?? (purpose === 'registration' ? 35 * 60_000 : 10 * 60_000), LEASE_MAX_MS);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const lease: LeaseRecord = {
      id: randomUUID(),
      number,
      purpose,
      profileId: profile.id,
      state: 'queued',
      detail: null,
      createdAt: this.clock().toISOString(),
      readyAt: null,
      expiresAt: null,
      code: null,
      collected: false,
      ttlMs: ttl,
      release: () => release(),
      finishedAt: null
    };
    this.leases.set(lease.id, lease);
    this.store.journal('lease', 'requested', `${purpose} ${label(profile)}`);
    void this.enqueue(purpose, async (signal) => {
      if (lease.finishedAt) return;
      await this.activate(profile, signal, (phase) => {
        if (!lease.finishedAt) lease.state = phase;
      });
      // Released while switching: the profile is active, but nobody waits for it.
      if (lease.finishedAt) return;
      lease.state = 'ready';
      lease.readyAt = this.clock().toISOString();
      lease.expiresAt = new Date(this.clock().getTime() + ttl).toISOString();
      lease.detail = null;
      this.store.journal('lease', 'ready', `${purpose} ${label(profile)}`);
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<'expired'>((resolve) => (timer = setTimeout(() => resolve('expired'), ttl)));
      const outcome = await Promise.race([released.then(() => 'released' as const), expired]);
      clearTimeout(timer);
      if (outcome === 'expired' && lease.state === 'ready') lease.state = 'expired';
      lease.finishedAt = this.clock().getTime();
      // A code nobody collected is not kept.
      lease.code = null;
      this.store.journal('lease', lease.state, `${purpose} ${label(profile)}`);
    }).catch((error: unknown) => {
      lease.state = 'failed';
      lease.detail = (error as Error).message.slice(0, 300);
      lease.finishedAt = this.clock().getTime();
      this.store.journal('lease', 'failed', lease.detail);
    });
    return this.leaseView(lease);
  }

  lease(id: string): Lease {
    return this.leaseView(this.leaseRecord(id));
  }

  releaseLease(id: string): Lease {
    const lease = this.leaseRecord(id);
    if (!lease.finishedAt) {
      lease.state = 'released';
      lease.finishedAt = this.clock().getTime();
      lease.code = null;
      // A lease still queued ends when its turn comes (its task sees it finished).
      lease.release();
    }
    return this.leaseView(lease);
  }

  /** The WhatsApp code that reached the lease's number, handed out once. */
  collectCode(id: string): LeaseCode {
    const lease = this.leaseRecord(id);
    if (!lease.code) return { code: null, receivedAt: null, collected: lease.collected };
    const { code, receivedAt } = lease.code;
    lease.collected = true;
    lease.code = null;
    this.store.journal('code', 'collected', lease.purpose);
    return { code, receivedAt, collected: false };
  }

  private leaseRecord(id: string): LeaseRecord {
    const lease = this.leases.get(id);
    if (!lease) throw new ServiceError(404, 'no-lease', 'No such lease.');
    return lease;
  }

  private leaseView(lease: LeaseRecord): Lease {
    return {
      id: lease.id,
      number: lease.number,
      purpose: lease.purpose,
      profileId: lease.profileId,
      state: lease.state,
      detail: lease.detail,
      createdAt: lease.createdAt,
      readyAt: lease.readyAt,
      expiresAt: lease.expiresAt,
      codeWaiting: Boolean(lease.code) && !lease.collected
    };
  }

  private forgetOldLeases(): void {
    const now = this.clock().getTime();
    for (const [id, lease] of this.leases) if (lease.finishedAt && now - lease.finishedAt > 60 * 60_000) this.leases.delete(id);
  }

  // ---- Retention -------------------------------------------------------------------------------

  /** Looks for the profile whose visit is most overdue and queues it; one visit at a time. */
  tick(): void {
    if (this.stopped || !this.modem || !this.card.present) return;
    if (this.current?.kind === 'retention' || this.queue.some((t) => t.kind === 'retention')) return;
    const now = this.clock();
    const candidates = this.store.state.profiles
      .map((profile) => ({ profile, effective: ruleFor(profile, profile.carrier ? this.store.carrier(profile.carrier) : undefined) }))
      .filter(({ profile, effective }) => visitNeeded(profile, effective, now))
      .sort((a, b) => (schedule(a.profile, a.effective, now).nextVisitAt?.getTime() ?? 0) - (schedule(b.profile, b.effective, now).nextVisitAt?.getTime() ?? 0));
    const next = candidates[0];
    if (next) void this.visit(next.profile.id, false).catch(() => undefined);
  }

  /** Queues a retention visit of one profile; `force` runs the qualifying events even when not due. */
  visit(profileId: string, force: boolean): Promise<void> {
    return this.enqueue('retention', async (signal) => {
      const profile = this.store.profile(profileId);
      if (!profile) return;
      const effective = ruleFor(profile, profile.carrier ? this.store.carrier(profile.carrier) : undefined);
      if (!effective || !profile.number) return;
      try {
        await this.activate(profile, signal);
        await runVisit(this.store, profile, effective, this.ports(profile, signal), this.clock, { force });
      } catch (error) {
        if (error instanceof Aborted) {
          this.store.journal('retention', 'preempted', label(profile));
          return;
        }
        // A visit that could not reach the network counts as a failed try: it retries in a day.
        profile.retentionFailures += 1;
        profile.lastRetentionTryAt = this.clock().toISOString();
        profile.retentionDetail = (error as Error).message.slice(0, 300);
        this.store.event('retention-failed', profile.retentionFailures >= 2 ? 'critical' : 'warning', profile.id,
          `Retention for ${label(profile)} could not run: ${(error as Error).message}`);
      } finally {
        this.store.save();
      }
    });
  }

  private ports(profile: StoredProfile, signal: AbortSignal): VisitPorts {
    const modem = this.requireModem();
    return {
      ussd: (code) => modem.ussd(code),
      call: (number, minSeconds, answerSeconds) => this.retentionCall(modem, profile, number, minSeconds, answerSeconds, signal),
      sms: async (number, text): Promise<EventOutcome> => {
        const reference = await modem.sendSms(number, text);
        return { completed: reference >= 0, detail: reference >= 0 ? 'SMS accepted by the network' : 'SMS not accepted' };
      },
      ping: async (apn, host) => {
        const ok = await modem.ping(apn, host);
        return { completed: ok, detail: ok ? 'data reached the host' : 'no data reply' };
      },
      carrierSms: (since, timeoutMs) => new Promise<boolean>((resolve) => {
        const waiter: CarrierWaiter = { profileId: profile.id, since: since.getTime(), resolve };
        this.carrierWaiters.push(waiter);
        setTimeout(() => {
          const index = this.carrierWaiters.indexOf(waiter);
          if (index >= 0) {
            this.carrierWaiters.splice(index, 1);
            resolve(false);
          }
        }, timeoutMs);
        this.scheduleDrain();
      }),
      target: (target) => this.resolveTarget(target, profile),
      aborted: () => signal.aborted
    };
  }

  resolveTarget(target: RetentionTarget, profile: StoredProfile): string | null {
    if (target.kind === 'number') return target.number;
    if (target.kind === 'configured-default') return this.config.retentionTarget;
    const others = this.store.state.profiles.filter((p) => p.number && p.id !== profile.id).sort((a, b) => a.id.localeCompare(b.id));
    return (others.find((p) => p.id > profile.id) ?? others[0])?.number ?? null;
  }

  private async retentionCall(modem: Modem, profile: StoredProfile, number: string, minSeconds: number, answerSeconds: number, signal: AbortSignal): Promise<EventOutcome> {
    const started = this.clock();
    let connectedAt: number | null = null;
    let result: Call['result'] = 'failed';
    let connectedSeconds = 0;
    try {
      await modem.dial(number);
      const second = this.config.secondMs;
      const deadline = Date.now() + answerSeconds * second;
      for (;;) {
        if (signal.aborted) break;
        const calls = await modem.calls().catch(() => []);
        const call = calls.find((c) => c.outgoing);
        if (!call) {
          result = connectedAt ? 'connected' : 'not-answered';
          break;
        }
        if (call.state === 0 && connectedAt === null) connectedAt = Date.now();
        if (connectedAt !== null && Date.now() - connectedAt >= (minSeconds + 2) * second) {
          result = 'connected';
          break;
        }
        if (connectedAt === null && Date.now() > deadline) {
          result = 'not-answered';
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(this.config.pollMs, second)));
      }
    } catch (error) {
      result = /BUSY/.test((error as Error).message) ? 'busy' : 'failed';
    } finally {
      await modem.hangUp().catch(() => undefined);
      connectedSeconds = connectedAt === null ? 0 : Math.round((Date.now() - connectedAt) / this.config.secondMs);
      this.store.state.calls.push({
        id: randomUUID(),
        profileId: profile.id,
        direction: 'out',
        peer: number,
        startedAt: started.toISOString(),
        connectedSeconds,
        result
      });
    }
    const completed = connectedSeconds >= minSeconds;
    return { completed, detail: completed ? `call connected ${connectedSeconds} s` : `call ${result} (${connectedSeconds} s connected)` };
  }

  // ---- Profiles, carriers, downloads -----------------------------------------------------------

  profileView(profile: StoredProfile): Profile {
    const carrier = profile.carrier ? this.store.carrier(profile.carrier) : undefined;
    const effective = ruleFor(profile, carrier);
    const now = this.clock();
    const s = schedule(profile, effective, now);
    return {
      id: profile.id,
      iccidTail: profile.iccid.slice(-4),
      nickname: profile.nickname,
      serviceProvider: profile.serviceProvider,
      enabled: profile.enabled,
      number: profile.number,
      carrier: profile.carrier,
      overrides: profile.overrides,
      home: profile.home,
      addedAt: profile.addedAt,
      lastAttachAt: profile.lastAttachAt,
      lastVisitAt: profile.lastVisitAt,
      network: profile.network,
      balance: profile.balance,
      validUntil: profile.validUntil && /^\d{4}-\d{2}-\d{2}$/.test(profile.validUntil) ? profile.validUntil : null,
      lastQualifyingAt: profile.lastQualifyingAt,
      lastQualifyingEvent: profile.lastQualifyingEvent,
      lastTopUpAt: profile.lastTopUpAt,
      retention: {
        state: s.state,
        dueAt: s.dueAt?.toISOString() ?? null,
        windowEndsAt: s.windowEndsAt?.toISOString() ?? null,
        nextVisitAt: s.nextVisitAt?.toISOString() ?? null,
        ruleOrigin: effective?.origin ?? null,
        failures: profile.retentionFailures,
        detail: profile.retentionDetail
      }
    };
  }

  profiles(): Profile[] {
    return this.store.state.profiles.map((p) => this.profileView(p));
  }

  private requireProfile(id: string): StoredProfile {
    const profile = this.store.profile(id);
    if (!profile) throw new ServiceError(404, 'no-profile', 'No such profile.');
    return profile;
  }

  patchProfile(id: string, patch: z.infer<typeof profilePatchSchema>): Profile {
    const profile = this.requireProfile(id);
    if (patch.number !== undefined && patch.number !== null) {
      const holder = this.store.profileByNumber(patch.number);
      if (holder && holder.id !== profile.id) throw new ServiceError(409, 'number-taken', 'Another profile already carries this number.');
    }
    const carrierId = patch.carrier === undefined ? profile.carrier : patch.carrier;
    const carrier = carrierId ? this.store.carrier(carrierId) : undefined;
    if (carrierId && !carrier) throw new ServiceError(404, 'no-carrier', 'No such carrier rule.');
    const overrides = patch.overrides ?? profile.overrides;
    if (carrier) {
      try {
        effectiveRule(carrier.rule, overrides);
      } catch (error) {
        throw new ServiceError(400, 'invalid-overrides', `The overrides do not fit the carrier rule: ${issues(error)}.`);
      }
    }
    if (patch.number !== undefined) profile.number = patch.number;
    profile.carrier = carrierId ?? null;
    profile.overrides = overrides;
    if (patch.home) for (const p of this.store.state.profiles) p.home = p.id === profile.id;
    if (patch.nickname !== undefined) {
      profile.nickname = patch.nickname;
      if (patch.nickname) {
        const nickname = patch.nickname;
        void this.cardLock.run(() => this.euicc.nickname(profile.iccid, nickname)).catch((error: unknown) => this.store.journal('card', 'nickname-failed', (error as Error).message));
      }
    }
    this.store.journal('profile', 'updated', `${label(profile)} by ${patch.updatedBy}`);
    this.store.save();
    return this.profileView(profile);
  }

  async deleteProfile(id: string, iccidTail: string, updatedBy: string): Promise<void> {
    const profile = this.requireProfile(id);
    if (profile.iccid.slice(-4) !== iccidTail) throw new ServiceError(400, 'confirm', 'The ICCID ending does not match the profile.');
    await this.enqueue('card', async (signal) => {
      if (profile.enabled) {
        const other = this.store.state.profiles.find((p) => p.home && p.id !== profile.id) ?? this.store.state.profiles.find((p) => p.id !== profile.id);
        if (!other) throw new ServiceError(409, 'last-profile', 'The only profile on the card cannot be deleted while it is enabled.');
        await this.activate(other, signal);
      }
      await this.cardLock.run(() => this.euicc.remove(profile.iccid));
      this.store.journal('card', 'profile-deleted', `${label(profile)} by ${updatedBy}`);
    });
    await this.refreshCard();
  }

  carriers(): CarrierRule[] {
    return this.store.state.carriers;
  }

  putCarrier(id: string, rule: CarrierRuleBody, updatedBy: string): CarrierRule {
    const parsed = carrierRuleBodySchema.safeParse(rule);
    if (!parsed.success) throw new ServiceError(400, 'invalid-rule', `Invalid carrier rule: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'rule'}: ${i.message}`).join('; ')}.`);
    const { before, after } = this.store.putCarrier(id, parsed.data, updatedBy);
    this.store.journal('carrier', before ? 'edited' : 'added', `${id} v${after.version} by ${updatedBy}`);
    this.store.save();
    return after;
  }

  deleteCarrier(id: string): void {
    if (!this.store.carrier(id)) throw new ServiceError(404, 'no-carrier', 'No such carrier rule.');
    if (this.store.state.profiles.some((p) => p.carrier === id)) throw new ServiceError(409, 'carrier-in-use', 'A profile still uses this carrier rule.');
    this.store.state.carriers = this.store.state.carriers.filter((c) => c.id !== id);
    this.store.journal('carrier', 'deleted', id);
    this.store.save();
  }

  /** Sends a USSD code from a profile and reads it with the profile's patterns (an operator's test). */
  ussd(id: string, code: string): Promise<{ reply: string | null; balance: number | null; validUntil: string | null }> {
    const profile = this.requireProfile(id);
    return this.enqueue('check', async (signal) => {
      await this.activate(profile, signal);
      const modem = this.requireModem();
      const effective = ruleFor(profile, profile.carrier ? this.store.carrier(profile.carrier) : undefined);
      const reply = await modem.ussd(code);
      if (!effective || !reply) return { reply, balance: null, validUntil: null };
      const parsed = await readBalance({ ...effective.rule, ussd: { ...effective.rule.ussd, balanceCode: code } }, { ussd: async () => reply });
      return { reply, balance: parsed.amount, validUntil: parsed.validUntil };
    });
  }

  download(input: { activationCode: string; confirmationCode?: string | undefined; number?: string | undefined; carrier?: string | undefined; nickname?: string | undefined; updatedBy: string }): Download {
    if (input.number && this.store.profileByNumber(input.number)) throw new ServiceError(409, 'number-taken', 'A profile already carries this number.');
    if (input.carrier && !this.store.carrier(input.carrier)) throw new ServiceError(404, 'no-carrier', 'No such carrier rule.');
    const job: Download = { id: randomUUID(), state: 'queued', profileId: null, error: null, updatedAt: this.clock().toISOString() };
    this.downloads.set(job.id, job);
    const set = (patch: Partial<Download>) => Object.assign(job, patch, { updatedAt: this.clock().toISOString() });
    void this.enqueue('download', async () => {
      set({ state: 'downloading' });
      const before = new Set(this.store.state.profiles.map((p) => p.iccid));
      try {
        await this.cardLock.run(() => this.euicc.download(input.activationCode, input.confirmationCode));
      } catch (error) {
        // lpac's errors name the SM-DP+ step, never the code; strip it anyway.
        const message = (error as Error).message.split(input.activationCode).join('<activation code>');
        set({ state: 'failed', error: message.slice(0, 300) });
        this.store.journal('download', 'failed', message);
        return;
      }
      const card = await this.refreshCard();
      const added = card.find((entry) => ![...before].some((iccid) => sameIccid(iccid, entry.iccid)));
      const profile = added ? this.store.profileByIccid(added.iccid) : undefined;
      if (!profile) {
        set({ state: 'failed', error: 'The download finished but no new profile is on the card.' });
        return;
      }
      if (input.number) profile.number = input.number;
      if (input.carrier) profile.carrier = input.carrier;
      if (input.nickname) {
        profile.nickname = input.nickname;
        const nickname = input.nickname;
        await this.cardLock.run(() => this.euicc.nickname(profile.iccid, nickname)).catch(() => undefined);
      }
      this.store.journal('download', 'done', `${label(profile)} by ${input.updatedBy}`);
      this.store.save();
      set({ state: 'done', profileId: profile.id });
      void this.cardLock.run(() => this.euicc.processNotifications()).catch(() => undefined);
    }).catch((error: unknown) => set({ state: 'failed', error: (error as Error).message.slice(0, 300) }));
    return { ...job };
  }

  downloadState(id: string): Download {
    const job = this.downloads.get(id);
    if (!job) throw new ServiceError(404, 'no-download', 'No such download.');
    return { ...job };
  }

  // ---- Views -----------------------------------------------------------------------------------

  hello(): Hello {
    return {
      protocols: [...SUPPORTED_TELEPHONY_PROTOCOLS],
      revision: this.config.revision,
      modem: {
        present: Boolean(this.modem),
        model: this.modemInfo.model,
        firmware: this.modemInfo.firmware,
        simReady: this.simReady,
        network: this.network
      },
      card: { present: this.card.present, profiles: this.store.state.profiles.length, freeBytes: this.card.freeBytes },
      activeProfileId: this.activeProfile()?.id ?? null,
      busy: this.busy(),
      holder: this.holder(),
      stateId: this.store.state.stateId,
      lastEventSeq: this.store.state.eventSeq
    };
  }

  messages(profileId: string | null, limit: number): Message[] {
    return this.store.state.messages.filter((m) => !profileId || m.profileId === profileId).slice(-limit).reverse();
  }

  calls(profileId: string | null, limit: number): Call[] {
    return this.store.state.calls.filter((c) => !profileId || c.profileId === profileId).slice(-limit).reverse();
  }

  events(since: number, limit: number): TelephonyEvent[] {
    return this.store.state.events.filter((e) => e.seq > since).slice(0, limit);
  }

  /** For tests: the queue is empty and nothing runs. */
  idle(): boolean {
    return !this.busy();
  }
}

function issues(error: unknown): string {
  const list = (error as { issues?: Array<{ path: Array<string | number>; message: string }> }).issues;
  return list ? list.map((i) => `${i.path.join('.') || 'rule'}: ${i.message}`).join('; ') : (error as Error).message;
}

export { EuiccError };
