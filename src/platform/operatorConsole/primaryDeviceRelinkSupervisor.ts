import { Prisma, type PrismaClient } from '@prisma/client';
import type { AuditLogger } from '../audit/auditLog';
import { primaryDeviceNumber, type PrimaryDeviceClient } from '../primaryDevice/client';
import { transportProviderLoggedOut } from '../transport/providerLogout';
import type { TransportProviderStatus } from '../transport/transportTypes';
import { LEASE_KEY as COMPATIBILITY_LEASE_KEY, leaseSchema as compatibilityLeaseSchema } from '../webCompatibility/runtime';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import type { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';
import { whatsAppSessionLoggedOutReason } from './whatsappLoggedOut';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** BotSetting row that keeps attempts and bots to restart across console restarts. */
export const RELINK_STATE_KEY = 'whatsapp.primaryDevice.relink.v1';
/** Wait before each attempt of a failure streak: at once, 5 min, 30 min, 2 h, then every 6 h. */
export const RELINK_BACKOFF_MS: readonly number[] = [0, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR];
/** Relinks of one provider in any 24 hours; WhatsApp sees each new linked device. */
export const RELINK_DAILY_LIMIT = 6;
/** A provider that stays linked this long after an attempt starts a fresh streak. */
const HEALTHY_RESET_MS = 30 * MINUTE;

const DEFAULT_TIMINGS = {
  firstTickMs: 90_000,
  tickMs: 2 * MINUTE,
  /** From the pairing-code request until the provider is linked: the device types the code in about a minute. */
  linkWaitMs: 4 * MINUTE,
  unlinkWaitMs: 90_000,
  pollMs: 3_000
};

export interface ProviderRelinkRecord {
  /** ISO times of the attempts in the last 24 hours. */
  attempts: string[];
  /** Attempts since the provider was last seen linked. */
  streak: number;
  lastResult?: string | undefined;
}

export interface RelinkState {
  version: 1;
  providers: Record<string, ProviderRelinkRecord>;
  /** Bots a relink stopped; started again when it ends, or by the next console if this one stopped first. */
  pendingRestarts: Array<{ envFile: string; sessionId: string; since: string }>;
}

export function emptyRelinkState(): RelinkState {
  return { version: 1, providers: {}, pendingRestarts: [] };
}

export function parseRelinkState(value: unknown): RelinkState {
  const state = emptyRelinkState();
  if (!isRecord(value) || value.version !== 1) return state;
  if (isRecord(value.providers)) {
    for (const [key, raw] of Object.entries(value.providers)) {
      if (!isRecord(raw)) continue;
      state.providers[key] = {
        attempts: Array.isArray(raw.attempts) ? raw.attempts.filter((t): t is string => typeof t === 'string' && Number.isFinite(Date.parse(t))) : [],
        streak: typeof raw.streak === 'number' && raw.streak >= 0 ? Math.floor(raw.streak) : 0,
        ...(typeof raw.lastResult === 'string' ? { lastResult: raw.lastResult } : {})
      };
    }
  }
  if (Array.isArray(value.pendingRestarts)) {
    for (const raw of value.pendingRestarts) {
      if (isRecord(raw) && typeof raw.envFile === 'string' && typeof raw.sessionId === 'string' && typeof raw.since === 'string') {
        state.pendingRestarts.push({ envFile: raw.envFile, sessionId: raw.sessionId, since: raw.since });
      }
    }
  }
  return state;
}

/**
 * Providers that WhatsApp logged out, so only linking them again reconnects them: whatsmeow by
 * the session's logout reason (401/403/406), the others by what the running bot reports.
 * Disconnects, restarts and other transient states never count.
 */
export function loggedOutProviders(input: {
  primaryProviderId: string;
  session: { wid: string | null; state: string; lastError: string | null };
  runtimeProviders: Array<Pick<TransportProviderStatus, 'providerId' | 'state' | 'message'>>;
}): string[] {
  const providers: string[] = [];
  if (input.primaryProviderId === 'whatsmeow' && input.session.wid && whatsAppSessionLoggedOutReason(input.session)) {
    providers.push('whatsmeow');
  }
  for (const provider of input.runtimeProviders) {
    if (transportProviderLoggedOut(provider) && !providers.includes(provider.providerId)) providers.push(provider.providerId);
  }
  // The primary provider first: the others link as devices of the account it holds.
  return providers.sort((a, b) => Number(b === input.primaryProviderId) - Number(a === input.primaryProviderId));
}

export type RelinkDecision = { due: true } | { due: false; reason: 'backoff' | 'daily-limit'; nextAt: number };

/** Whether a provider may be relinked now, from its earlier attempts. */
export function relinkDecision(record: ProviderRelinkRecord | undefined, now: number): RelinkDecision {
  const attempts = recentAttempts(record, now);
  if (attempts.length >= RELINK_DAILY_LIMIT) {
    return { due: false, reason: 'daily-limit', nextAt: Math.min(...attempts) + DAY };
  }
  if (!attempts.length) return { due: true };
  const wait = RELINK_BACKOFF_MS[Math.min(record?.streak ?? 0, RELINK_BACKOFF_MS.length - 1)] ?? 0;
  const last = Math.max(...attempts);
  return now - last < wait ? { due: false, reason: 'backoff', nextAt: last + wait } : { due: true };
}

function recentAttempts(record: ProviderRelinkRecord | undefined, now: number): number[] {
  return (record?.attempts ?? []).map((t) => Date.parse(t)).filter((t) => Number.isFinite(t) && now - t < DAY);
}

export interface RelinkSupervisorDeps {
  db: Pick<PrismaClient, 'runtimeBinding' | 'botSetting'>;
  links: Pick<
    OperatorConsoleWhatsAppLinkService,
    'sessionState' | 'requestPairingCode' | 'unlinkProvider' | 'stopLinkSession' | 'isSessionLinking' | 'primaryDeviceEntry' | 'appendSessionLog'
  >;
  runtimes: Pick<OperatorConsoleAccountRuntimeService, 'whatsappConnectionStatus' | 'startBot'>;
  device: Pick<PrimaryDeviceClient, 'hello' | 'inventory'>;
  audit: AuditLogger;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timings?: Partial<typeof DEFAULT_TIMINGS>;
}

interface RelinkTarget {
  runtimeBindingId: string;
  session: { wid: string | null; state: string; lastError: string | null };
  envFile: string;
  sessionId: string;
  whatsAppAccountId: string;
  phoneNumber: string;
  primaryProviderId: string;
}

export interface RelinkTickResult {
  /** The account relinked in this tick (at most one), with each provider's result. */
  relinked?: { sessionId: string; results: Record<string, string> };
  /** Accounts with logged-out providers that were not relinked, and why. */
  waiting: Array<{ sessionId: string; providers: string[]; reason: string }>;
  restarted: string[];
}

/**
 * Relinks providers that WhatsApp logged out (e.g. after an account restriction removed the
 * linked devices) through the accounts' primary device, without a person.
 *
 * Only bots that should be running are watched, only numbers the primary device holds are
 * relinked, one account at a time, with backoff and a daily limit per provider. A relink stops
 * the bot (the linker owns the credentials until login completes) and always starts it again.
 * Pairing codes are typed on the device by the link service; this only decides when to ask.
 */
export class PrimaryDeviceRelinkSupervisor {
  private readonly timings: typeof DEFAULT_TIMINGS;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private current: Promise<unknown> | undefined;
  private stopped = false;
  private lastDeviceProblem: string | undefined;

  constructor(private readonly deps: RelinkSupervisorDeps) {
    this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  start(): void {
    this.stopped = false;
    this.schedule(this.timings.firstTickMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.current?.catch(() => undefined);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      const run = this.tick().catch((error) => this.deps.log(`[primary-device] Relink check failed: ${errorMessage(error)}`));
      this.current = run;
      void run.finally(() => this.schedule(this.timings.tickMs));
    }, delayMs);
    this.timer.unref?.();
  }

  async tick(): Promise<RelinkTickResult> {
    const result: RelinkTickResult = { waiting: [], restarted: [] };
    const state = await this.load();
    result.restarted = await this.finishPendingRestarts(state);

    const targets = await this.targets();
    if (!targets.length) return result;
    // The compatibility monitor starts, checks and stops fixture bots under its lease; never stop one mid-check.
    if (await this.compatibilityCheckRunning()) return result;

    const device = await this.deviceSlots();
    const now = this.now();
    let changed = false;
    for (const target of targets) {
      if (this.stopped) break;
      if (this.deps.links.isSessionLinking(target.sessionId)) continue;
      const number = primaryDeviceNumber(target.phoneNumber);
      const providers = loggedOutProviders({
        primaryProviderId: target.primaryProviderId,
        session: target.session,
        runtimeProviders: await this.runtimeProviders(target)
      });
      changed = this.resetHealthyStreaks(state, target, providers, now) || changed;
      if (!providers.length) continue;
      if (typeof device === 'string') {
        result.waiting.push({ sessionId: target.sessionId, providers, reason: device });
        continue;
      }
      const slot = number ? device.find((s) => s.number === number) : undefined;
      if (!slot) continue; // Not an account of this primary device: nothing here can relink it.
      if (slot.state !== 'registered') {
        // A number the device itself lost needs registering again, and that needs a person for the code.
        result.waiting.push({ sessionId: target.sessionId, providers, reason: `the primary device shows the account as ${slot.state}` });
        continue;
      }
      const due = providers.filter((providerId) => relinkDecision(state.providers[recordKey(target.sessionId, providerId)], now).due);
      if (!due.length) {
        result.waiting.push({ sessionId: target.sessionId, providers, reason: 'backoff or daily limit' });
        continue;
      }
      // Secondaries link as devices of the primary: while the primary is out, relink only it.
      const batch = due.includes(target.primaryProviderId) ? [target.primaryProviderId] : due;
      if (providers.includes(target.primaryProviderId) && !batch.includes(target.primaryProviderId)) {
        result.waiting.push({ sessionId: target.sessionId, providers, reason: 'the primary provider waits for its backoff' });
        continue;
      }
      result.relinked = { sessionId: target.sessionId, results: await this.relink(state, target, batch) };
      return result; // One account per check; the device does one thing at a time.
    }
    if (changed) await this.save(state);
    return result;
  }

  private async relink(state: RelinkState, target: RelinkTarget, providers: string[]): Promise<Record<string, string>> {
    const at = new Date(this.now()).toISOString();
    state.pendingRestarts = state.pendingRestarts.filter((p) => p.envFile !== target.envFile);
    state.pendingRestarts.push({ envFile: target.envFile, sessionId: target.sessionId, since: at });
    for (const providerId of providers) {
      const key = recordKey(target.sessionId, providerId);
      const record = state.providers[key] ?? { attempts: [], streak: 0 };
      record.attempts = [...record.attempts.filter((t) => this.now() - Date.parse(t) < DAY), at];
      record.streak += 1;
      state.providers[key] = record;
    }
    await this.save(state);
    const names = providers.join(', ');
    this.deps.log(`[primary-device] WhatsApp logged out ${names} of session ${target.sessionId}; relinking through the primary device.`);
    await this.deps.links.appendSessionLog(target.sessionId, `WhatsApp logged out ${names}. Relinking through the primary device (the bot restarts afterwards).`).catch(() => undefined);

    const results: Record<string, string> = {};
    try {
      for (const providerId of providers) {
        results[providerId] = await this.relinkProvider(target, providerId).catch((error) => `failed: ${errorMessage(error)}`);
        if (providerId === target.primaryProviderId && results[providerId] !== 'linked') break;
      }
    } finally {
      for (const providerId of providers) {
        const record = state.providers[recordKey(target.sessionId, providerId)];
        if (record) record.lastResult = results[providerId] ?? 'skipped';
      }
      // The bot and a linker must never own the same credentials at once.
      if (this.deps.links.isSessionLinking(target.sessionId)) {
        await this.deps.links.stopLinkSession(target.sessionId).catch(() => undefined);
        await this.waitUntil(() => !this.deps.links.isSessionLinking(target.sessionId), this.timings.unlinkWaitMs);
      }
      await this.restart(state, target.envFile);
      await this.deps.audit.record({
        action: 'operator_console.whatsapp.provider.auto_relinked',
        targetJson: { whatsAppSessionId: target.sessionId, runtimeBindingId: target.runtimeBindingId },
        metadataJson: { reason: 'logged-out-by-whatsapp', via: 'primary-device', results: { ...results } }
      }).catch(() => undefined);
      const summary = providers.map((p) => `${p}: ${results[p] ?? 'skipped'}`).join('; ');
      this.deps.log(`[primary-device] Relink of session ${target.sessionId} finished (${summary}); bot started again.`);
      await this.deps.links.appendSessionLog(target.sessionId, `Relink through the primary device finished (${summary}).`).catch(() => undefined);
    }
    return results;
  }

  private async relinkProvider(target: RelinkTarget, providerId: string): Promise<string> {
    const { links } = this.deps;
    const primary = providerId === target.primaryProviderId;
    if (!primary) {
      const view = providerView(await links.sessionState(target.sessionId), providerId);
      if (view?.linked === true) return 'linked';
      if (view?.canUnlink === true) {
        // Saved credentials of a removed device: whatsapp-web.js and Baileys must start clean to pair again.
        await links.unlinkProvider(target.sessionId, {
          providerId,
          primaryProviderId: target.primaryProviderId,
          confirm: true,
          stopRunningRuntime: true
        });
        if (!(await this.waitUntil(() => !links.isSessionLinking(target.sessionId), this.timings.unlinkWaitMs))) {
          await links.stopLinkSession(target.sessionId).catch(() => undefined);
          return 'unlink timed out';
        }
      }
    }
    const requestedAt = this.now();
    await links.requestPairingCode(target.sessionId, {
      providerId,
      primaryProviderId: target.primaryProviderId,
      phoneNumber: target.phoneNumber,
      whatsAppAccountId: target.whatsAppAccountId,
      stopRunningRuntime: true,
      waitForResult: true,
      ...(primary ? { resetAuth: true } : {})
    });
    const deadline = this.now() + this.timings.linkWaitMs;
    while (this.now() < deadline) {
      const entry = links.primaryDeviceEntry(target.sessionId);
      if (entry && entry.at >= requestedAt && (entry.outcome === 'refused' || entry.outcome === 'failed')) {
        await links.stopLinkSession(target.sessionId).catch(() => undefined);
        return `primary device ${entry.outcome}${entry.reason ? ` (${entry.reason})` : ''}`;
      }
      if (!links.isSessionLinking(target.sessionId)) {
        const view = providerView(await links.sessionState(target.sessionId), providerId);
        return view?.linked === true ? 'linked' : 'linker ended without a link';
      }
      await this.sleep(this.timings.pollMs);
    }
    await links.stopLinkSession(target.sessionId).catch(() => undefined);
    return 'timed out';
  }

  private async compatibilityCheckRunning(): Promise<boolean> {
    const row = await this.deps.db.botSetting.findUnique({ where: { key: COMPATIBILITY_LEASE_KEY } });
    const lease = compatibilityLeaseSchema.safeParse(row?.valueJson);
    return lease.success && lease.data.until > this.now();
  }

  private async restart(state: RelinkState, envFile: string): Promise<void> {
    try {
      await this.deps.runtimes.startBot(envFile);
      state.pendingRestarts = state.pendingRestarts.filter((p) => p.envFile !== envFile);
    } catch (error) {
      this.deps.log(`[primary-device] Could not start ${envFile} again after a relink: ${errorMessage(error)} Trying at the next check.`);
    }
    await this.save(state);
  }

  /** Starts bots that a relink stopped and did not start again (the console stopped mid-relink, or the start failed). */
  private async finishPendingRestarts(state: RelinkState): Promise<string[]> {
    const started: string[] = [];
    for (const pending of [...state.pendingRestarts]) {
      if (this.deps.links.isSessionLinking(pending.sessionId) && this.now() - Date.parse(pending.since) < 15 * MINUTE) continue;
      const before = state.pendingRestarts.length;
      await this.restart(state, pending.envFile);
      if (state.pendingRestarts.length < before) {
        started.push(pending.envFile);
        this.deps.log(`[primary-device] Started ${pending.envFile} again; a relink had stopped it.`);
      }
    }
    return started;
  }

  private resetHealthyStreaks(state: RelinkState, target: RelinkTarget, loggedOut: string[], now: number): boolean {
    let changed = false;
    for (const [key, record] of Object.entries(state.providers)) {
      const [sessionId, providerId] = key.split('|');
      if (sessionId !== target.sessionId || !providerId || loggedOut.includes(providerId) || record.streak === 0) continue;
      const last = Math.max(0, ...recentAttempts(record, now));
      if (now - last >= HEALTHY_RESET_MS) {
        record.streak = 0;
        changed = true;
      }
    }
    return changed;
  }

  /** Bots that should be running, on linked accounts with a known number. */
  private async targets(): Promise<RelinkTarget[]> {
    const bindings = await this.deps.db.runtimeBinding.findMany({
      where: { desiredRunning: true, envFile: { not: null } },
      select: {
        id: true,
        envFile: true,
        whatsAppSessionId: true,
        account: { select: { id: true, phoneNumber: true } },
        whatsAppSession: { select: { wid: true, state: true, lastError: true, providerLinks: { select: { providerId: true, role: true } } } }
      },
      orderBy: { id: 'asc' }
    });
    return bindings.flatMap((binding) => {
      if (!binding.envFile || !binding.account.phoneNumber || !binding.whatsAppSession.wid) return [];
      const primary = binding.whatsAppSession.providerLinks.find((link) => link.role === 'primary')?.providerId ?? 'whatsmeow';
      return [{
        runtimeBindingId: binding.id,
        session: { wid: binding.whatsAppSession.wid, state: binding.whatsAppSession.state, lastError: binding.whatsAppSession.lastError },
        envFile: binding.envFile,
        sessionId: binding.whatsAppSessionId,
        whatsAppAccountId: binding.account.id,
        phoneNumber: binding.account.phoneNumber,
        primaryProviderId: primary
      }];
    });
  }

  private async runtimeProviders(target: RelinkTarget): Promise<TransportProviderStatus[]> {
    try {
      const connection = await this.deps.runtimes.whatsappConnectionStatus(target.envFile);
      if (connection.whatsAppSessionId !== target.sessionId) return [];
      return connection.runtimeStatus?.transport?.components ?? [];
    } catch {
      return [];
    }
  }

  /** The device's slots, or why the device cannot relink now. */
  private async deviceSlots(): Promise<Array<{ number: string | null; state: string }> | string> {
    let problem: string | undefined;
    let slots: Array<{ number: string | null; state: string }> = [];
    try {
      const hello = await this.deps.device.hello();
      if (!hello.device.reachable) problem = 'the primary device is not reachable';
      else slots = (await this.deps.device.inventory()).slots;
    } catch (error) {
      problem = `the primary-device service did not answer (${errorMessage(error)})`;
    }
    if (problem !== this.lastDeviceProblem) {
      this.deps.log(problem ? `[primary-device] Relinks wait: ${problem}.` : '[primary-device] The primary device is reachable for relinks.');
      this.lastDeviceProblem = problem;
    }
    return problem ?? slots;
  }

  private async waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = this.now() + timeoutMs;
    while (!condition()) {
      if (this.now() >= deadline) return false;
      await this.sleep(this.timings.pollMs);
    }
    return true;
  }

  private async load(): Promise<RelinkState> {
    const row = await this.deps.db.botSetting.findUnique({ where: { key: RELINK_STATE_KEY } });
    return parseRelinkState(row?.valueJson);
  }

  private async save(state: RelinkState): Promise<void> {
    const now = this.now();
    for (const [key, record] of Object.entries(state.providers)) {
      record.attempts = record.attempts.filter((t) => now - Date.parse(t) < DAY);
      if (!record.attempts.length && record.streak === 0) delete state.providers[key];
    }
    const valueJson = state as unknown as Prisma.InputJsonValue;
    await this.deps.db.botSetting.upsert({
      where: { key: RELINK_STATE_KEY },
      create: { key: RELINK_STATE_KEY, valueJson, description: 'Primary-device relinks: attempts per provider and bots to start again.' },
      update: { valueJson }
    });
  }
}

function recordKey(sessionId: string, providerId: string): string {
  return `${sessionId}|${providerId}`;
}

function providerView(state: unknown, providerId: string): { linked?: unknown; canUnlink?: unknown } | undefined {
  if (!isRecord(state) || !isRecord(state.session) || !Array.isArray(state.session.providers)) return undefined;
  const view = state.session.providers.find((p) => isRecord(p) && p.providerId === providerId);
  return isRecord(view) ? view : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\+?\d[\d ()-]{7,}\d/g, '[number]');
}
