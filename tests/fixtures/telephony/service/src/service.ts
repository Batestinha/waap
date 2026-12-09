import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  carrierRuleBodySchema,
  effectiveRule,
  LEASE_MAX_MS,
  redactNumbers,
  TELEPHONY_PROTOCOL,
  type profilePatchSchema,
  type Call,
  type CarrierRule,
  type CarrierRuleBody,
  type CodeExpect,
  type Download,
  type Hello,
  type IncomingSettings,
  type Lease,
  type LeaseCode,
  type LifecycleRequest,
  type Message,
  type Network,
  type Outbox,
  type Profile,
  type RetentionTarget,
  type RuleOverrides,
  type TelephonyEvent
} from '../../protocol/src';
import { AtChannel, type Port } from './at';
import { CallerClient, sameNumber, type CallerEndpoint } from './callers';
import { EuiccError, type CardProfile, type Euicc } from './euicc';
import { Modem, type ModemInfo } from './modem';
import type { Consumer } from './consumers';
import { isCarrierMessage, matchCode, type CodeMatch } from './otp';
import { concatKey, decodePdu, encodeSubmit, joinParts, PduError, type DeliverPdu } from './pdu';
import { label, readBalance, RETRY_AFTER_MS, ruleFor, runVisit, schedule, visitNeeded, type EffectiveRule, type EventOutcome, type VisitPorts } from './retention';
import { newProfile, sameIccid, StateStore, type StoredMessage, type StoredProfile } from './store';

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
  /** Who may use the service (consumers.ts). */
  consumers: Consumer[];
  /**
   * For an ordinary SIM (COLUMBARIUM_APDU=none), which nobody downloads and so nobody describes: its number and carrier
   * rule, given to its profile while those are unset. An operator's edit wins.
   */
  sim: { number: string | null; carrier: string | null } | null;
  /** The callers this service may ask to text its numbers (`incoming-sms`), in the order they are tried. */
  callers: CallerEndpoint[];
  /** How long an incoming-sms event waits for the caller's SMS to arrive. */
  incomingTimeoutMs: number;
  /** How long a collection visit stays on the air for the SMS the network holds to arrive. */
  collectDwellMs: number;
}

export const DEFAULT_CONFIG: Omit<ServiceConfig, 'revision' | 'retentionTarget'> = {
  tickMs: 5 * 60_000,
  homeDelayMs: 60_000,
  statusEveryMs: 60_000,
  simTimeoutMs: 25_000,
  attachTimeoutMs: 120_000,
  reconnectMs: 15_000,
  pollMs: 1_500,
  secondMs: 1_000,
  consumers: [],
  sim: null,
  callers: [],
  incomingTimeoutMs: 180_000,
  collectDwellMs: 90_000
};

type TaskKind = 'registration' | 'check' | 'send' | 'download' | 'card' | 'retention' | 'home';
const PRIORITY: Record<TaskKind, number> = { registration: 0, check: 1, send: 1, download: 2, card: 2, retention: 3, home: 4 };
/** Tasks a more urgent one interrupts at their next safe point. */
const PREEMPTIBLE: ReadonlyArray<TaskKind> = ['retention', 'home'];
/**
 * A code sent this long before a code lease began, or after it ended, still belongs to it: the network timestamps the
 * SMS when the SMSC took it, and a sender may send a code again just after the registration finished.
 */
const CODE_GRACE_MS = 2 * 60_000;

interface Task {
  id: string;
  kind: TaskKind;
  createdAt: number;
  abort: AbortController;
  run: (signal: AbortSignal) => Promise<void>;
}

interface LeaseRecord extends Omit<Lease, 'codeWaiting' | 'expectsCode' | 'purpose'> {
  /** The consumer that took it: only it sees the lease. */
  consumer: string;
  /** The consumer's label for it, such as "bank sign-up". */
  purpose: string;
  /** What a code lease waits for. Null: the number only. */
  expect: CodeExpect | null;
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

/** A visit waiting for a caller's SMS to reach the profile. */
interface IncomingWaiter {
  profileId: string;
  from: string;
  since: number;
  resolve: () => void;
}

/** How far a caller's SMS may claim to have been sent before we asked: the SMS centre's clock is not ours. */
const SMSC_CLOCK_SKEW_MS = 5 * 60_000;

/** A number the modem may put on the air: active, its profile on the card. */
function onAir(profile: StoredProfile): boolean {
  return profile.lifecycle === 'active' && profile.onCard;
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
 * Columbarium's service: the modem's AT port, the eSIM card (through lpac), and the queue of tasks
 * that need the one active profile. Tasks run one at a time by priority: a registration lease, an
 * operator's check, a card change or download, a retention visit, and last bringing the home
 * profile back. A retention visit or the home switch yields to anything more urgent.
 */
export class TelephonyService {
  private modem: Modem | null = null;
  private modemInfo: ModemInfo = { model: null, firmware: null, vendor: 'unknown' };
  private simReady = false;
  private network: Network | null = null;
  private activeIccid: string | null = null;
  private card: { present: boolean; freeBytes: number | null } = { present: false, freeBytes: null };
  private readonly queue: Task[] = [];
  private current: Task | null = null;
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly downloads = new Map<string, Download>();
  private readonly outbox = new Map<string, Outbox & { consumer: string }>();
  /** When each consumer sent, for its hourly limit. */
  private readonly sendTimes = new Map<string, number[]>();
  private readonly carrierWaiters: CarrierWaiter[] = [];
  private readonly incomingWaiters: IncomingWaiter[] = [];
  private readonly callers: CallerClient[];
  /** Each caller's number, as it last said: an SMS from one counts for an incoming-sms rule even when it comes late. */
  private readonly callerNumbers = new Map<string, string>();
  /** Profiles being deleted here, and whether their record goes (`remove`) or stays, off the card (`keep`). */
  private readonly deleting = new Map<string, 'remove' | 'keep'>();
  /** A caller is texting a number in a phone (one at a time, outside the modem's queue). */
  private remoteBusy = false;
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
  ) {
    this.callers = config.callers.map((endpoint) => new CallerClient(endpoint));
  }

  // ---- Life cycle ------------------------------------------------------------------------------

  async start(seeds: Record<string, CarrierRuleBody>): Promise<void> {
    const changed = this.store.applySeeds(seeds);
    if (changed.length) this.store.journal('carriers', 'seeded', changed.join(', '));
    this.store.save();
    await this.connect();
    await this.refreshCard().catch((error: unknown) => this.store.journal('card', 'unreadable', (error as Error).message));
    for (const caller of this.callers) void this.callerLine(caller).catch(() => undefined);
    this.timers.push(setInterval(() => this.tick(), this.config.tickMs));
    this.timers.push(setInterval(() => void this.refreshStatus().then(() => this.retryCard()), this.config.statusEveryMs));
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
      this.modemInfo = await modem.info().catch((): ModemInfo => ({ model: null, firmware: null, vendor: 'unknown' }));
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

  /** A card (or SIM) that did not answer is read again while the modem is there: it may only have been slow. */
  private async retryCard(): Promise<void> {
    if (this.card.present || !this.modem || this.stopped) return;
    await this.refreshCard().then(() => this.store.journal('card', 'answers', 'read again')).catch(() => undefined);
  }

  /** The inserted SIM's ICCID as the modem reads it; null with no modem or no ready SIM. For `PhysicalSim`. */
  async simIccid(): Promise<string | null> {
    const modem = this.modem;
    if (!modem || (await modem.simState()) !== 'ready') return null;
    return modem.iccid();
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
        if (!stored.onCard) this.store.journal('card', 'profile-back', label(stored));
        stored.onCard = true;
        stored.enabled = entry.enabled;
        stored.nickname = entry.nickname ?? stored.nickname;
        stored.serviceProvider = entry.serviceProvider;
        this.describeSim(stored);
        if (entry.enabled && this.simReady) this.activeIccid = entry.iccid;
      }
      // A record outlives its profile when it is a number someone keeps track of: one taken out or discarded, or
      // one with a number whose profile left the card without being deleted here. Deleted here while active, or
      // never given a number, it goes.
      const gone = this.store.state.profiles.filter((p) => p.onCard && !profiles.some((entry) => sameIccid(entry.iccid, p.iccid)));
      const dropped = new Set<StoredProfile>();
      for (const profile of gone) {
        const intent = this.deleting.get(profile.id);
        this.deleting.delete(profile.id);
        profile.onCard = false;
        profile.enabled = false;
        profile.home = false;
        if (intent === 'remove' || (intent === undefined && profile.lifecycle === 'active' && !profile.number)) {
          this.store.journal('card', 'profile-gone', label(profile));
          dropped.add(profile);
        } else if (intent === undefined && profile.lifecycle === 'active') {
          this.store.event('profile-missing', 'warning', profile.id,
            `The profile of ${label(profile)} left the card without being deleted here: the number is kept, but nothing runs on it until its profile is back or it is brought back.`);
        } else {
          this.store.journal('card', 'profile-removed', `${label(profile)}, kept as ${profile.lifecycle}`);
        }
      }
      this.store.state.profiles = this.store.state.profiles.filter((p) => !dropped.has(p));
      this.store.save();
      return profiles;
    });
  }

  /** Gives an ordinary SIM's profile the number and carrier rule the host configured, while those are unset. */
  private describeSim(profile: StoredProfile): void {
    const sim = this.config.sim;
    if (!sim) return;
    if (profile.number === null && sim.number !== null && !this.store.state.profiles.some((p) => p.number === sim.number)) {
      profile.number = sim.number;
      this.store.journal('profile', 'number-configured', label(profile));
    }
    if (profile.carrier === null && sim.carrier !== null) {
      if (this.store.carrier(sim.carrier)) {
        profile.carrier = sim.carrier;
        this.store.journal('profile', 'carrier-configured', `${label(profile)} ${sim.carrier}`);
      } else {
        this.store.journal('profile', 'carrier-unknown', sim.carrier);
      }
    }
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
    const sent = pdu.sentAt ? Date.parse(pdu.sentAt) : now.getTime();
    const carrier = profile?.carrier ? this.store.carrier(profile.carrier) : undefined;
    const rule = profile ? ruleFor(profile, carrier)?.rule : undefined;
    const isCarrier = Boolean(rule && isCarrierMessage(pdu.sender, pdu.text, rule.chargeSms.senders, rule.chargeSms.regex));

    // Code leases on this profile: an open one takes the code (the one holding the number first, else the oldest); one
    // that just ended makes it a late code.
    let matched: CodeMatch | null = null;
    let lease: LeaseRecord | undefined;
    let late: LeaseRecord | undefined;
    const waiting = profile
      ? [...this.leases.values()]
        .filter((l) => l.expect && l.profileId === profile.id && sent >= Date.parse(l.createdAt) - CODE_GRACE_MS)
        .sort((x, y) => Number(y.state === 'ready') - Number(x.state === 'ready'))
      : [];
    for (const l of waiting) {
      const found = matchCode(l.expect!, pdu.sender, pdu.text);
      if (!found) continue;
      if (!l.finishedAt) {
        lease = l;
        matched = found;
        break;
      }
      if (!late && sent <= l.finishedAt + CODE_GRACE_MS) {
        late = l;
        matched = found;
      }
    }
    // Otherwise the watches of whoever answers for the number: its owner, or the admins while nobody owns it.
    let watched: { consumer: Consumer; expect: CodeExpect } | undefined;
    if (!lease && !late) {
      for (const consumer of this.answerFor(profile)) {
        for (const expect of consumer.watch) {
          const found = matchCode(expect, pdu.sender, pdu.text);
          if (found) {
            matched = found;
            watched = { consumer, expect };
            break;
          }
        }
        if (watched) break;
      }
    }
    const body = matched ? matched.masked : pdu.text;
    const message: StoredMessage = {
      id: randomUUID(),
      profileId: profile?.id ?? null,
      sender: pdu.sender.slice(0, 32),
      body: body.slice(0, 2000),
      kind: matched ? 'code' : isCarrier ? 'carrier' : 'other',
      sentAt: pdu.sentAt,
      receivedAt: now.toISOString(),
      // Kept whole only for an owner who reads its numbers' SMS whole, and only when masking changed something.
      fullBody: body !== pdu.text && this.answerFor(profile).some((c) => c.fullBodies) ? pdu.text.slice(0, 2000) : null
    };
    this.store.state.messages.push(message);
    this.store.journal('sms', message.kind, profile ? label(profile) : 'unknown profile');
    const where = profile ? label(profile) : 'a profile';
    if (lease && matched) {
      // A newer code replaces one not collected yet, and is handed out even after an earlier one was (a resend).
      lease.code = { code: matched.code, receivedAt: now.toISOString() };
      lease.collected = false;
      this.store.journal('code', 'received-for-lease', profile ? label(profile) : '');
    } else if (late) {
      // Sent while one of our leases ran (or just after it ended): a late or repeated code, not someone else's.
      this.store.journal('code', 'arrived-after-its-registration', profile ? label(profile) : '');
    } else if (watched) {
      const { name, senders } = watched.expect;
      const what = name ? `A code for ${name}` : `A code${senders ? ` from ${senders.join(', ')}` : ''}`;
      this.store.event('unsolicited-code', 'critical', profile?.id ?? null,
        `${what} reached ${where} while no lease waited for it: someone may be using this number elsewhere.`);
    }
    if (profile) {
      let awaited = false;
      for (const waiter of this.incomingWaiters.splice(0)) {
        if (waiter.profileId === profile.id && sameNumber(pdu.sender, waiter.from) && sent >= waiter.since - SMSC_CLOCK_SKEW_MS) {
          awaited = true;
          waiter.resolve();
        } else {
          this.incomingWaiters.push(waiter);
        }
      }
      // The network holds an SMS for a number that is not on the air, and delivers it when that number next is: a
      // caller's SMS that comes after its visit gave up still kept the number alive.
      const fromCaller = [...this.callerNumbers.values()].some((n) => sameNumber(pdu.sender, n));
      if (!awaited && fromCaller && rule?.qualifyingEvents.includes('incoming-sms')) {
        profile.lastQualifyingAt = now.toISOString();
        profile.lastQualifyingEvent = 'incoming-sms';
        profile.retentionFailures = 0;
        profile.retentionDetail = 'A caller\'s SMS arrived after its visit: it counted.';
        this.store.journal('retention', 'incoming-late', label(profile));
      }
    }
    if (isCarrier && profile) {
      for (const waiter of this.carrierWaiters.splice(0)) {
        if (waiter.profileId === profile.id && sent >= waiter.since) waiter.resolve(true);
        else this.carrierWaiters.push(waiter);
      }
    }
  }

  /** The consumers that answer for a number: its owner, or every admin while nobody owns it. */
  private answerFor(profile: StoredProfile | null): Consumer[] {
    const owner = profile?.owner ? this.config.consumers.find((c) => c.name === profile.owner) : undefined;
    return owner ? [owner] : this.config.consumers.filter((c) => c.role === 'admin');
  }

  /** Whether a consumer reads a number's SMS whole: it keeps full bodies and answers for the number. */
  private readsFull(consumer: Consumer, profileId: string | null): boolean {
    if (!consumer.fullBodies) return false;
    const profile = profileId ? this.store.profile(profileId) ?? null : null;
    return this.answerFor(profile).some((c) => c.name === consumer.name);
  }

  /** Whether a consumer may see and use a number: an admin any, a consumer the ones it owns. */
  private sees(consumer: Consumer, profileId: string | null): boolean {
    if (consumer.role === 'admin') return true;
    if (!profileId) return false;
    return this.store.profile(profileId)?.owner === consumer.name;
  }

  // ---- Leases ----------------------------------------------------------------------------------

  /** A lease that waits for the code `expect` describes, or (without it) only makes the number reachable. */
  requestLease(consumer: Consumer, input: { number: string; purpose: string; expect?: CodeExpect | undefined; ttlMs?: number | undefined }): Lease {
    return this.leaseView(this.takeLease(consumer, { number: input.number, purpose: input.purpose, expect: input.expect ?? null, ttlMs: input.ttlMs }));
  }

  private takeLease(consumer: Consumer, input: { number: string; purpose: string; expect: CodeExpect | null; ttlMs?: number | undefined }): LeaseRecord {
    const profile = this.store.profileByNumber(input.number);
    // A number the consumer may not use looks like one that is not on the card.
    if (!profile || !profile.onCard || !this.sees(consumer, profile.id)) throw new ServiceError(404, 'not-on-card', 'No profile on the card carries this number.');
    if (profile.lifecycle !== 'active') throw new ServiceError(409, 'not-active', `The number is ${profile.lifecycle}: nothing runs on it.`);
    this.forgetOldLeases();
    const open = [...this.leases.values()].filter((l) => l.consumer === consumer.name && !l.finishedAt).length;
    if (open >= consumer.maxLeases) {
      throw new ServiceError(429, 'too-many-leases', `This consumer holds ${open} leases, its most at once: release one first.`);
    }
    const { purpose, expect } = input;
    const ttl = Math.min(input.ttlMs ?? (expect ? 35 * 60_000 : 10 * 60_000), LEASE_MAX_MS);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const lease: LeaseRecord = {
      id: randomUUID(),
      number: input.number,
      consumer: consumer.name,
      purpose,
      expect,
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
    const what = `${purpose} ${label(profile)} for ${consumer.name}`;
    this.store.journal('lease', 'requested', what);
    void this.enqueue(expect ? 'registration' : 'check', async (signal) => {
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
      this.store.journal('lease', 'ready', what);
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<'expired'>((resolve) => (timer = setTimeout(() => resolve('expired'), ttl)));
      const outcome = await Promise.race([released.then(() => 'released' as const), expired]);
      clearTimeout(timer);
      if (outcome === 'expired' && lease.state === 'ready') lease.state = 'expired';
      lease.finishedAt = this.clock().getTime();
      // A code nobody collected is not kept.
      lease.code = null;
      this.store.journal('lease', lease.state, what);
    }).catch((error: unknown) => {
      lease.state = 'failed';
      lease.detail = (error as Error).message.slice(0, 300);
      lease.finishedAt = this.clock().getTime();
      this.store.journal('lease', 'failed', lease.detail);
    });
    return lease;
  }

  lease(consumer: Consumer, id: string): Lease {
    return this.leaseView(this.leaseRecord(id, consumer));
  }

  releaseLease(consumer: Consumer, id: string): Lease {
    return this.leaseView(this.endLease(this.leaseRecord(id, consumer)));
  }

  private endLease(lease: LeaseRecord): LeaseRecord {
    if (!lease.finishedAt) {
      lease.state = 'released';
      lease.finishedAt = this.clock().getTime();
      lease.code = null;
      // A lease still queued ends when its turn comes (its task sees it finished).
      lease.release();
    }
    return lease;
  }

  /** The code that reached the lease's number, handed out once. */
  collectCode(consumer: Consumer, id: string): LeaseCode {
    return this.takeCode(this.leaseRecord(id, consumer));
  }

  private takeCode(lease: LeaseRecord): LeaseCode {
    if (!lease.code) return { code: null, receivedAt: null, collected: lease.collected };
    const { code, receivedAt } = lease.code;
    lease.collected = true;
    lease.code = null;
    this.store.journal('code', 'collected', `${lease.purpose} for ${lease.consumer}`);
    return { code, receivedAt, collected: false };
  }

  /** A lease only its own consumer sees; any other gets the answer for a lease that does not exist. */
  private leaseRecord(id: string, consumer: Consumer): LeaseRecord {
    const lease = this.leases.get(id);
    if (!lease || lease.consumer !== consumer.name) throw new ServiceError(404, 'no-lease', 'No such lease.');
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
      expectsCode: Boolean(lease.expect),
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
    if (this.stopped) return;
    const now = this.clock();
    // Numbers in a phone need no modem here.
    this.tickOut(now);
    if (!this.modem || !this.card.present) return;
    if (this.current?.kind === 'retention' || this.queue.some((t) => t.kind === 'retention')) return;
    const candidates = this.store.state.profiles
      .filter(onAir)
      .map((profile) => ({ profile, effective: this.effective(profile) }))
      .filter(({ profile, effective }) => visitNeeded(profile, effective, now))
      .sort((a, b) => (schedule(a.profile, a.effective, now).nextVisitAt?.getTime() ?? 0) - (schedule(b.profile, b.effective, now).nextVisitAt?.getTime() ?? 0));
    const next = candidates[0];
    if (next) {
      void this.visit(next.profile.id, false).catch(() => undefined);
      return;
    }
    // Then collection: the number longest off the air past its hours, unless it is home (on the air when idle).
    const collect = this.store.state.profiles
      .filter((p) => onAir(p) && p.collectEveryHours !== null && !p.home)
      .filter((p) => !p.lastCollectedAt || now.getTime() - Date.parse(p.lastCollectedAt) >= p.collectEveryHours! * 3_600_000)
      .sort((a, b) => Date.parse(a.lastCollectedAt ?? a.addedAt) - Date.parse(b.lastCollectedAt ?? b.addedAt))[0];
    if (collect) void this.collect(collect.id).catch(() => undefined);
  }

  private effective(profile: StoredProfile): EffectiveRule | null {
    return ruleFor(profile, profile.carrier ? this.store.carrier(profile.carrier) : undefined);
  }

  /** Enables a number long enough for the SMS the network holds for it to arrive. */
  collect(profileId: string): Promise<void> {
    return this.enqueue('retention', async (signal) => {
      const profile = this.store.profile(profileId);
      if (!profile || !onAir(profile)) return;
      try {
        await this.activate(profile, signal);
        this.scheduleDrain();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.config.collectDwellMs);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        if (signal.aborted) {
          this.store.journal('collect', 'preempted', label(profile));
          return;
        }
        this.scheduleDrain();
        profile.lastCollectedAt = this.clock().toISOString();
        this.store.journal('collect', 'done', label(profile));
      } catch (error) {
        if (!(error instanceof Aborted)) this.store.journal('collect', 'failed', (error as Error).message);
      } finally {
        this.store.save();
      }
    });
  }

  /**
   * Numbers in a phone. Where a caller can keep one alive (its rule counts an incoming SMS), the caller texts it when
   * due; its arrival cannot be seen here, so the caller's report that the network took the SMS counts. Otherwise
   * only the phone can act: its owner gets a reminder a day, from the due date on.
   */
  private tickOut(now: Date): void {
    for (const profile of this.store.state.profiles) {
      if (profile.lifecycle !== 'out' || !profile.number) continue;
      const effective = this.effective(profile);
      if (!effective) continue;
      const s = schedule(profile, effective, now);
      if (!s.dueAt || s.dueAt.getTime() > now.getTime()) continue;
      const { rule } = effective;
      if (rule.qualifyingEvents.includes('incoming-sms') && rule.incoming && this.callers.length) {
        if (this.remoteBusy) continue;
        if (profile.lastRetentionTryAt && now.getTime() - Date.parse(profile.lastRetentionTryAt) < RETRY_AFTER_MS) continue;
        this.remoteBusy = true;
        void this.textRemote(profile, rule.incoming).finally(() => {
          this.remoteBusy = false;
        });
        continue;
      }
      const last = profile.warnedAt['retention-reminder'];
      if (last && now.getTime() - Date.parse(last) < RETRY_AFTER_MS) continue;
      profile.warnedAt['retention-reminder'] = now.toISOString();
      const events = rule.qualifyingEvents.filter((e) => e !== 'incoming-sms');
      const ends = s.windowEndsAt!;
      const soon = ends.getTime() - now.getTime() < 3 * RETRY_AFTER_MS;
      this.store.event('retention-reminder', soon ? 'critical' : 'warning', profile.id,
        `${label(profile)} is in a phone: it needs ${events.length ? events.join(' or ') : 'activity'} from that phone before ${ends.toISOString().slice(0, 10)}. Once done, report it (lifecycle action "activity").`);
      this.store.save();
    }
  }

  /** A caller texts a number that is in a phone; it counts once the caller's network took the SMS. */
  private async textRemote(profile: StoredProfile, settings: IncomingSettings): Promise<void> {
    const callers = settings.caller ? this.callers.filter((c) => c.name === settings.caller) : this.callers;
    const tried: string[] = [];
    const now = () => this.clock().toISOString();
    for (const caller of callers) {
      try {
        const line = await this.callerLine(caller);
        if (!line || sameNumber(line.number, profile.number!)) {
          tried.push(`${caller.name}: ${line ? 'sends from this very number' : 'no number to send from'}`);
          continue;
        }
        const id = await caller.send(line.profileId, profile.number!, settings.text);
        const deadline = Date.now() + this.config.incomingTimeoutMs;
        let state: Awaited<ReturnType<CallerClient['state']>> | null = null;
        while (Date.now() < deadline && !this.stopped) {
          await new Promise((resolve) => setTimeout(resolve, Math.max(this.config.pollMs * 2, 50)));
          state = await caller.state(id).catch(() => null);
          if (state?.state === 'sent' || state?.state === 'failed') break;
        }
        if (state?.state === 'sent') {
          profile.lastQualifyingAt = now();
          profile.lastQualifyingEvent = 'incoming-sms';
          profile.retentionFailures = 0;
          profile.lastRetentionTryAt = now();
          profile.retentionDetail = `Sent by caller ${caller.name}; the number is in a phone, so its arrival is not seen here.`;
          this.store.event('retention-done', 'info', profile.id, `Retention for ${label(profile)}, in a phone: caller ${caller.name} texted it.`);
          this.store.save();
          return;
        }
        tried.push(`${caller.name}: ${state?.state === 'failed' ? `its SMS failed (${redactNumbers(state.error ?? 'no reason given')})` : 'its SMS was not sent in time'}`);
      } catch (error) {
        tried.push(redactNumbers((error as Error).message));
      }
    }
    profile.retentionFailures += 1;
    profile.lastRetentionTryAt = now();
    profile.retentionDetail = (tried.join('; ') || 'no caller is configured').slice(0, 300);
    this.store.event('retention-failed', profile.retentionFailures >= 2 ? 'critical' : 'warning', profile.id,
      `Retention for ${label(profile)}, in a phone, could not run: ${profile.retentionDetail}`);
    this.store.save();
  }

  /** Queues a retention visit of one profile; `force` runs the qualifying events even when not due. */
  visit(profileId: string, force: boolean): Promise<void> {
    return this.enqueue('retention', async (signal) => {
      const profile = this.store.profile(profileId);
      if (!profile || !onAir(profile)) return;
      const effective = this.effective(profile);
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
      incomingSms: (settings) => this.incomingSms(profile, settings, signal),
      target: (target) => this.resolveTarget(target, profile),
      aborted: () => signal.aborted
    };
  }

  /**
   * Asks a caller to text `profile`'s number (the visit made it the active profile) and waits for that SMS. Callers
   * are tried in order (only the rule's own, when it names one); a caller that refuses (its hourly limit, no modem),
   * whose SMS fails, or whose SMS does not arrive in time hands over to the next.
   */
  private async incomingSms(profile: StoredProfile, settings: IncomingSettings, signal: AbortSignal): Promise<EventOutcome> {
    if (!profile.number) return { completed: false, detail: 'the profile has no number' };
    const callers = settings.caller ? this.callers.filter((c) => c.name === settings.caller) : this.callers;
    if (!callers.length) return { completed: false, detail: settings.caller ? `no caller named ${settings.caller} is configured` : 'no caller is configured' };
    const tried: string[] = [];
    for (const caller of callers) {
      if (signal.aborted) break;
      try {
        const line = await this.callerLine(caller);
        if (!line) {
          tried.push(`${caller.name}: no number to send from`);
          continue;
        }
        if (sameNumber(line.number, profile.number)) {
          tried.push(`${caller.name}: sends from this very number`);
          continue;
        }
        const result = await this.textedBy(caller, line, profile, settings.text, signal);
        if (result === 'arrived') return { completed: true, detail: `an SMS from caller ${caller.name} arrived` };
        tried.push(`${caller.name}: ${result}`);
      } catch (error) {
        tried.push(redactNumbers((error as Error).message));
      }
    }
    return { completed: false, detail: tried.join('; ') || 'interrupted' };
  }

  private async callerLine(caller: CallerClient): Promise<{ profileId: string; number: string } | null> {
    const line = await caller.line();
    if (line) this.callerNumbers.set(caller.name, line.number);
    return line;
  }

  /** One caller's try: the wait starts before the caller is asked, so a fast SMS is not missed. */
  private textedBy(caller: CallerClient, line: { profileId: string; number: string }, profile: StoredProfile, text: string, signal: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const timers: NodeJS.Timeout[] = [];
      const waiter: IncomingWaiter = { profileId: profile.id, from: line.number, since: this.clock().getTime(), resolve: () => finish('arrived') };
      const finish = (result: string, error?: Error) => {
        if (settled) return;
        settled = true;
        timers.forEach(clearTimeout);
        signal.removeEventListener('abort', onAbort);
        const index = this.incomingWaiters.indexOf(waiter);
        if (index >= 0) this.incomingWaiters.splice(index, 1);
        if (error) reject(error);
        else resolve(result);
      };
      const onAbort = () => finish('interrupted');
      signal.addEventListener('abort', onAbort);
      this.incomingWaiters.push(waiter);
      timers.push(setTimeout(() => finish(`its SMS did not arrive within ${Math.round(this.config.incomingTimeoutMs / 1000)} s`), this.config.incomingTimeoutMs));
      // The caller's outbox says when its SMS failed: no point waiting out the clock then. Once the network took it,
      // only its arrival is left to wait for (+CMTI; one read of the modem's messages besides, in case that was lost).
      const watch = async (id: string) => {
        while (!settled) {
          await new Promise((r) => timers.push(setTimeout(r, Math.max(this.config.pollMs * 2, 50))));
          if (settled) return;
          const state = await caller.state(id).catch(() => null);
          if (state?.state === 'failed') return finish(`its SMS failed (${redactNumbers(state.error ?? 'no reason given')})`);
          if (state?.state === 'sent') {
            timers.push(setTimeout(() => this.scheduleDrain(), Math.min(30_000, this.config.incomingTimeoutMs / 2)));
            return;
          }
        }
      };
      caller.send(line.profileId, profile.number!, text).then((id) => {
        this.store.journal('retention', 'caller-asked', `${caller.name} for ${label(profile)}`);
        void watch(id);
      }, (error: unknown) => finish('', error as Error));
    });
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
    const effective = this.effective(profile);
    const now = this.clock();
    const s = schedule(profile, effective, now);
    // Only an active number on the card is visited; a discarded one is kept alive by nothing.
    if (!onAir(profile)) s.nextVisitAt = null;
    if (profile.lifecycle === 'discarded') Object.assign(s, { state: 'not-configured', dueAt: null });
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
      },
      owner: profile.owner,
      label: profile.label,
      note: profile.note,
      lifecycle: profile.lifecycle,
      onCard: profile.onCard,
      collectEveryHours: profile.collectEveryHours,
      lastCollectedAt: profile.lastCollectedAt
    };
  }

  /** One number, for an admin. */
  profileById(id: string): Profile {
    return this.profileView(this.requireProfile(id));
  }



  /** An owner's patch of its own number: what it is for, and how often to collect its SMS. */
  patchOwnProfile(consumer: Consumer, id: string, patch: z.infer<typeof profilePatchSchema>): Profile {
    const profile = this.requireProfile(id);
    if (!this.sees(consumer, profile.id)) throw new ServiceError(404, 'no-profile', 'No such profile.');
    const allowed = new Set(['label', 'note', 'collectEveryHours', 'updatedBy']);
    const other = Object.keys(patch).find((key) => !allowed.has(key));
    if (other) throw new ServiceError(403, 'admin-only', `Only an admin may change ${other}.`);
    return this.profileView(this.applyPatch(id, patch));
  }

  /** For the admin routes that act on a number: it must be active and on the card. */
  requireOnAir(id: string): void {
    const profile = this.requireProfile(id);
    if (!profile.onCard) throw new ServiceError(409, 'not-on-card', 'The number has no profile on the card.');
    if (profile.lifecycle !== 'active') throw new ServiceError(409, 'not-active', `The number is ${profile.lifecycle}: nothing runs on it.`);
  }

  profiles(consumer: Consumer): Profile[] {
    return this.store.state.profiles.filter((p) => this.sees(consumer, p.id)).map((p) => this.profileView(p));
  }

  private requireProfile(id: string): StoredProfile {
    const profile = this.store.profile(id);
    if (!profile) throw new ServiceError(404, 'no-profile', 'No such profile.');
    return profile;
  }

  patchProfile(id: string, patch: z.infer<typeof profilePatchSchema>): Profile {
    return this.profileView(this.applyPatch(id, patch));
  }

  private applyPatch(id: string, patch: z.infer<typeof profilePatchSchema>): StoredProfile {
    const profile = this.requireProfile(id);
    if (patch.owner && !this.config.consumers.some((c) => c.name === patch.owner)) {
      throw new ServiceError(400, 'no-consumer', 'No consumer has this name.');
    }
    if (patch.number !== undefined && patch.number !== null) {
      const holder = this.store.profileByNumber(patch.number);
      if (holder && holder.id !== profile.id) {
        throw new ServiceError(409, 'number-taken', holder.onCard
          ? 'Another profile already carries this number.'
          : `This number is ${holder.lifecycle}, off the card: bring it back onto this profile instead (lifecycle action "bring-back").`);
      }
    }
    if (patch.home && !onAir(profile)) throw new ServiceError(409, 'not-active', `The number is ${profile.onCard ? profile.lifecycle : 'off the card'}: it cannot be home.`);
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
    if (patch.owner !== undefined) profile.owner = patch.owner;
    if (patch.label !== undefined) profile.label = patch.label;
    if (patch.note !== undefined) profile.note = patch.note;
    if (patch.collectEveryHours !== undefined) profile.collectEveryHours = patch.collectEveryHours;
    this.store.journal('profile', 'updated', `${label(profile)} by ${patch.updatedBy}${patch.owner !== undefined ? `, owner ${patch.owner ?? 'none'}` : ''}`);
    this.store.save();
    return profile;
  }

  /** Deletes a profile from the card. An active number's record goes with it; any other stays, off the card. */
  async deleteProfile(id: string, iccidTail: string, updatedBy: string): Promise<void> {
    const profile = this.requireProfile(id);
    if (profile.iccid.slice(-4) !== iccidTail) throw new ServiceError(400, 'confirm', 'The ICCID ending does not match the profile.');
    if (!profile.onCard) throw new ServiceError(409, 'not-on-card', 'The number has no profile on the card.');
    await this.removeFromCard(profile, profile.lifecycle === 'active' ? 'remove' : 'keep', updatedBy);
  }

  private async removeFromCard(profile: StoredProfile, intent: 'remove' | 'keep', updatedBy: string): Promise<void> {
    this.deleting.set(profile.id, intent);
    try {
      await this.enqueue('card', async (signal) => {
        if (profile.enabled) {
          const others = this.store.state.profiles.filter((p) => p.id !== profile.id && p.onCard);
          const other = others.find((p) => p.home) ?? others[0];
          if (!other) throw new ServiceError(409, 'last-profile', 'The only profile on the card cannot be deleted while it is enabled.');
          await this.activate(other, signal);
        }
        await this.cardLock.run(() => this.euicc.remove(profile.iccid));
        this.store.journal('card', 'profile-deleted', `${label(profile)} by ${updatedBy}`);
      });
    } catch (error) {
      this.deleting.delete(profile.id);
      throw error;
    }
    await this.refreshCard();
    void this.cardLock.run(() => this.euicc.processNotifications()).catch(() => undefined);
  }

  // ---- Lifecycle -------------------------------------------------------------------------------

  /** Takes a number out to a phone, discards, restores or brings it back (lifecycleRequestSchema). */
  async changeLifecycle(consumer: Consumer, id: string, request: LifecycleRequest): Promise<Profile> {
    const profile = this.requireProfile(id);
    if (!this.sees(consumer, profile.id)) throw new ServiceError(404, 'no-profile', 'No such profile.');
    const by = request.updatedBy;
    const from = profile.lifecycle;
    const expect = (...states: Array<StoredProfile['lifecycle']>) => {
      if (!states.includes(from)) throw new ServiceError(409, 'lifecycle', `The number is ${from}: "${request.action}" needs it ${states.join(' or ')}.`);
    };
    const confirm = (tail: string) => {
      if (profile.iccid.slice(-4) !== tail) throw new ServiceError(400, 'confirm', 'The ICCID ending does not match the profile.');
    };
    const idle = () => {
      if (this.openLeaseOn(profile.id)) throw new ServiceError(409, 'in-use', 'A lease holds this number: release it first.');
    };
    let what: string;
    switch (request.action) {
      case 'take-out':
        expect('active');
        if (!profile.onCard) throw new ServiceError(409, 'not-on-card', 'The number has no profile on the card.');
        idle();
        this.setLifecycle(profile, 'leaving');
        what = 'is being taken out to a phone: nothing runs on it until the phone works ("taken-out") or the move is called off ("cancel")';
        break;
      case 'cancel':
        expect('leaving');
        this.setLifecycle(profile, 'active');
        what = 'stays on the platform: the move to a phone was called off';
        break;
      case 'taken-out':
        expect('leaving');
        confirm(request.iccidTail);
        this.setLifecycle(profile, 'out');
        if (profile.onCard) {
          try {
            await this.removeFromCard(profile, 'keep', by);
          } catch (error) {
            this.setLifecycle(profile, 'leaving');
            throw error;
          }
        }
        what = 'is in a phone now; its profile is off the card';
        break;
      case 'discard':
        if (from === 'discarded') throw new ServiceError(409, 'lifecycle', 'The number is discarded already.');
        idle();
        if (request.iccidTail !== undefined) confirm(request.iccidTail);
        this.setLifecycle(profile, 'discarded');
        if (request.iccidTail !== undefined && profile.onCard) {
          try {
            await this.removeFromCard(profile, 'keep', by);
          } catch (error) {
            this.setLifecycle(profile, from);
            throw error;
          }
        }
        what = `is discarded: nothing keeps it alive${request.iccidTail !== undefined ? ', and its profile is off the card' : ''}`;
        break;
      case 'restore':
        expect('discarded');
        this.setLifecycle(profile, profile.onCard ? 'active' : 'out');
        what = profile.onCard ? 'is restored' : 'is restored as a number in a phone (its profile is off the card)';
        break;
      case 'bring-back':
        if (consumer.role !== 'admin') throw new ServiceError(403, 'admin-only', 'Only an admin may bring a number back: a new profile has no owner yet.');
        expect('out', 'discarded');
        this.bringBack(profile, request.profileId);
        what = 'is back on the card';
        break;
      case 'activity':
        expect('out');
        profile.lastQualifyingAt = this.clock().toISOString();
        profile.lastQualifyingEvent = 'reported';
        profile.retentionFailures = 0;
        profile.retentionDetail = `Reported by ${by.slice(0, 80)}: used in its phone.`;
        delete profile.warnedAt['retention-reminder'];
        what = 'was used in its phone (reported)';
        break;
    }
    this.store.event('lifecycle', 'info', profile.id, `${label(profile)} ${what} (by ${by.slice(0, 80)}).`);
    this.store.save();
    return this.profileView(profile);
  }

  private setLifecycle(profile: StoredProfile, lifecycle: StoredProfile['lifecycle']): void {
    profile.lifecycle = lifecycle;
    profile.lifecycleAt = this.clock().toISOString();
    if (lifecycle !== 'active') profile.home = false;
  }

  private openLeaseOn(profileId: string): boolean {
    return [...this.leases.values()].some((l) => l.profileId === profileId && !l.finishedAt);
  }

  /**
   * A new profile for a number that left the card (a carrier's replacement eSIM) becomes that number's: the number's
   * record takes the profile, and keeps its label, owner, carrier, history and activity.
   */
  private bringBack(number: StoredProfile, profileId: string): void {
    if (number.onCard) throw new ServiceError(409, 'on-card', 'The number still has a profile on the card.');
    const fresh = this.requireProfile(profileId);
    if (fresh.id === number.id || !fresh.onCard || fresh.lifecycle !== 'active') throw new ServiceError(409, 'not-new', 'Name a new profile on the card.');
    if (fresh.number !== null && fresh.number !== number.number) throw new ServiceError(409, 'other-number', 'That profile carries another number.');
    if (fresh.owner !== null && fresh.owner !== number.owner) throw new ServiceError(409, 'other-owner', 'That profile belongs to another consumer.');
    if (this.openLeaseOn(fresh.id)) throw new ServiceError(409, 'in-use', 'A lease holds that profile: release it first.');
    Object.assign(number, {
      iccid: fresh.iccid,
      enabled: fresh.enabled,
      serviceProvider: fresh.serviceProvider,
      nickname: number.nickname ?? fresh.nickname,
      onCard: true,
      home: fresh.home,
      lastAttachAt: fresh.lastAttachAt,
      network: fresh.network,
      balance: fresh.balance,
      validUntil: fresh.validUntil,
      retentionFailures: 0,
      lastRetentionTryAt: null,
      retentionDetail: null
    });
    this.setLifecycle(number, 'active');
    for (const m of this.store.state.messages) if (m.profileId === fresh.id) m.profileId = number.id;
    for (const c of this.store.state.calls) if (c.profileId === fresh.id) c.profileId = number.id;
    this.store.state.profiles = this.store.state.profiles.filter((p) => p !== fresh);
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
    // A number off the card (in a phone, or discarded) comes back onto the profile downloaded for it.
    const returning = input.number ? this.store.profileByNumber(input.number) : undefined;
    if (returning && (returning.onCard || returning.lifecycle === 'active' || returning.lifecycle === 'leaving')) {
      throw new ServiceError(409, 'number-taken', 'A profile already carries this number.');
    }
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
      if (returning) {
        this.bringBack(returning, profile.id);
        this.store.event('lifecycle', 'info', returning.id, `${label(returning)} is back on the card (by ${input.updatedBy.slice(0, 80)}).`);
        this.store.save();
        set({ state: 'done', profileId: returning.id });
        void this.cardLock.run(() => this.euicc.processNotifications()).catch(() => undefined);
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

  /** What the modem and card are doing: a consumer learns how many of the card's numbers are its own, and which is active only when it is. */
  hello(consumer: Consumer): Hello {
    const active = this.activeProfile();
    return {
      protocols: [TELEPHONY_PROTOCOL],
      revision: this.config.revision,
      modem: {
        present: Boolean(this.modem),
        model: this.modemInfo.model,
        firmware: this.modemInfo.firmware,
        simReady: this.simReady,
        network: this.network
      },
      card: {
        present: this.card.present,
        profiles: this.store.state.profiles.filter((p) => this.sees(consumer, p.id)).length,
        freeBytes: consumer.role === 'admin' ? this.card.freeBytes : null
      },
      activeProfileId: active && this.sees(consumer, active.id) ? active.id : null,
      busy: this.busy(),
      holder: this.holder(),
      stateId: this.store.state.stateId,
      lastEventSeq: this.store.state.eventSeq,
      consumer: { name: consumer.name, role: consumer.role }
    };
  }

  messages(consumer: Consumer, profileId: string | null, limit: number): Message[] {
    return this.store.state.messages
      .filter((m) => (!profileId || m.profileId === profileId) && this.sees(consumer, m.profileId))
      .slice(-limit).reverse()
      .map(({ fullBody, ...m }) => ({
        ...m,
        body: fullBody !== null && this.readsFull(consumer, m.profileId) ? fullBody : m.body
      }));
  }

  calls(consumer: Consumer, profileId: string | null, limit: number): Call[] {
    return this.store.state.calls.filter((c) => (!profileId || c.profileId === profileId) && this.sees(consumer, c.profileId))
      .slice(-limit).reverse();
  }

  /** A consumer sees events about its own numbers, and the modem's and card's. */
  events(consumer: Consumer, since: number, limit: number): TelephonyEvent[] {
    // A code on a profile the service does not know is the admins' (only they watch for one there).
    const shared = (e: TelephonyEvent) => e.profileId === null && (consumer.role === 'admin' || e.kind !== 'unsolicited-code');
    return this.store.state.events.filter((e) => e.seq > since && (shared(e) || this.sees(consumer, e.profileId)))
      .slice(0, limit);
  }

  // ---- Sending ---------------------------------------------------------------------------------

  /** One SMS from a profile the consumer may use, queued like a lease: the profile becomes active to send it. */
  send(consumer: Consumer, input: { profileId: string; to: string; text: string }): Outbox {
    const profile = this.store.profile(input.profileId);
    if (!profile || !this.sees(consumer, profile.id)) throw new ServiceError(404, 'no-profile', 'No such profile.');
    if (!onAir(profile)) throw new ServiceError(409, 'not-active', `The number is ${profile.onCard ? profile.lifecycle : 'off the card'}: it cannot send.`);
    try {
      encodeSubmit(input.to, input.text);
    } catch (error) {
      throw new ServiceError(400, 'invalid-sms', error instanceof PduError ? error.message : 'The SMS cannot be encoded.');
    }
    const now = this.clock().getTime();
    const recent = (this.sendTimes.get(consumer.name) ?? []).filter((t) => now - t < 60 * 60_000);
    if (recent.length >= consumer.sendsPerHour) {
      throw new ServiceError(429, 'send-limit', `This consumer may send ${consumer.sendsPerHour} SMS an hour.`);
    }
    this.sendTimes.set(consumer.name, [...recent, now]);
    const created = this.clock().toISOString();
    const job: Outbox & { consumer: string } = {
      id: randomUUID(), profileId: profile.id, state: 'queued', reference: null, error: null, createdAt: created, updatedAt: created,
      consumer: consumer.name
    };
    this.outbox.set(job.id, job);
    const set = (patch: Partial<Outbox>) => Object.assign(job, patch, { updatedAt: this.clock().toISOString() });
    // While a lease holds this very profile, the SMS goes now (the AT channel takes one command at a time): a consumer
    // that must text a keyword to get its code sends it from inside the lease that waits for the code.
    const held = this.activeProfile()?.id === profile.id && this.simReady
      && [...this.leases.values()].some((l) => l.state === 'ready' && !l.finishedAt && l.profileId === profile.id);
    this.store.journal('send', 'queued', `${label(profile)} for ${consumer.name}${held ? ', within a lease' : ''}`);
    const work = async (signal?: AbortSignal) => {
      if (signal) await this.activate(profile, signal);
      set({ state: 'sending' });
      const reference = await this.requireModem().sendSms(input.to, input.text);
      if (reference < 0) throw new Error('The network did not accept the SMS.');
      set({ state: 'sent', reference });
      this.store.journal('send', 'sent', `${label(profile)} for ${consumer.name}`);
      this.countSentSms(profile);
    };
    void (held ? work() : this.enqueue('send', work)).catch((error: unknown) => {
      set({ state: 'failed', error: redactNumbers((error as Error).message).slice(0, 300) });
      this.store.journal('send', 'failed', (error as Error).message);
    });
    return this.outboxView(job);
  }

  /**
   * An SMS the outbox sent is activity for the number it left from, when its rule counts an SMS and asks no other
   * proof: a caller's own number stays alive by the SMS it sends for others.
   */
  private countSentSms(profile: StoredProfile): void {
    const effective = ruleFor(profile, profile.carrier ? this.store.carrier(profile.carrier) : undefined);
    if (!effective || !effective.rule.qualifyingEvents.includes('sms')) return;
    if (effective.rule.proof !== 'event-completed' && effective.rule.proof !== 'none') return;
    profile.lastQualifyingAt = this.clock().toISOString();
    profile.lastQualifyingEvent = 'sms';
    profile.retentionFailures = 0;
    profile.retentionDetail = 'An SMS the outbox sent counted.';
    this.store.journal('retention', 'outbox-sms-counted', label(profile));
    this.store.save();
  }

  sendState(consumer: Consumer, id: string): Outbox {
    const job = this.outbox.get(id);
    if (!job || job.consumer !== consumer.name) throw new ServiceError(404, 'no-send', 'No such SMS.');
    return this.outboxView(job);
  }

  private outboxView(job: Outbox & { consumer: string }): Outbox {
    const { consumer: _consumer, ...view } = job;
    return view;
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
