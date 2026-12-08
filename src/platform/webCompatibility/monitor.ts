import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_WEB_PRIVATE_PROBES } from '../transport/privateProbes';
import { DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY } from '../transport/privateMessageSafety';
import { applyProbeReport, buildSchema, emptyReport, HOUR, REPORT_KEY, reportSchema, TARGET_KEY, targetSchema, type AccountReport, type Report, type Target, type ViewerIdentity } from './report';
import { runWebCompatibilitySuites, type WebCompatibilitySuiteFailure } from './suites';
import type { ViewportResult } from './viewport';
import { readViewerIdentity } from './viewerIdentity';
import { LEASE_KEY, leaseSchema, monitorLock, TEMPORARY_RUNTIME_KEY, temporaryRuntimeSchema } from './runtime';

const pendingProviderReport = z.object({ sessionReadyState: z.enum(['not-started', 'client-created']) });
const startingProviderReport = z.object({ sessionReadyState: z.literal('client-created') });
const descriptors = ACTIVE_WEB_PRIVATE_PROBES.map(probe => probe.id);
const DAY = 24 * HOUR;
/** The image this console runs: a console release's own (docs/operator-console-release.md), else the release's. A change
 *  of either schedules the full suite, so a console release is checked like a release. */
export function runningConsoleImage(env: NodeJS.ProcessEnv = process.env): string {
  return env.WABP_CONSOLE_RELEASE_IMAGE?.trim() || env.WABP_OPERATOR_CONSOLE_IMAGE || 'local';
}
/**
 * How long a woken Web provider may take to finish syncing. The probe read starts an idle provider, and whatsapp-web.js
 * resolves `initialize()` before the session syncs, so the first answer is `client-created`. On 12-05 a test account's
 * provider was ready ~40 s after its bot started; the checks after a release read it in that window and fell back to
 * the console viewer, which made the private-probe check depend on a linked viewer profile.
 */
export const PROBE_READY_WAIT = { limitMs: 90_000, pollMs: 5_000 };

/**
 * After WhatsApp answers 429 to an account's Web session, the account's live checks pause like WABP's own sends after
 * WhatsApp throttles them (Standard): 6 hours, doubled by each 429 within a day of the last one, up to a day. On 12-07
 * the checks kept loading WhatsApp Web for a rate-limited fixture account every hour, and each failed again.
 */
const { throttlePauseMs, maxThrottlePauseMs, strikeResetAfterMs } = DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY;
/** What a failed step's page signals show of a 429, also in reports written before the console counted them. */
const RATE_LIMIT_SIGNAL = /status of 429\b/;

function noteRateLimit(account: AccountReport, seenAt: number): void {
  const previous = account.rateLimit;
  const streak = previous && seenAt - previous.seenAt <= strikeResetAfterMs ? previous.streak + 1 : 1;
  account.rateLimit = { seenAt, until: seenAt + Math.min(throttlePauseMs * 2 ** (streak - 1), maxThrottlePauseMs), streak };
}

interface Checks {
  prepareRuntime(sessionId: string, signal: AbortSignal): Promise<void>;
  restoreRuntime(sessionId: string): Promise<void>;
  published(): Promise<string>;
  probes(sessionId: string): Promise<unknown>;
  viewport(sessionId: string, signal: AbortSignal, checkIdleProbes: boolean, groupName?: string): Promise<ViewportResult>;
  /** Failed suites; plain names are accepted from callers that have no output. */
  suites(signal: AbortSignal): Promise<Array<string | WebCompatibilitySuiteFailure>>;
  probeReadyWait?: typeof PROBE_READY_WAIT;
  /** The private probes to monitor; by default the active Web probes, of which there are none since the bots left Web. */
  probeIds?: readonly string[] | undefined;
}

/** The runtime's own probe report, once a provider that the read just woke has finished starting, or the last answer. */
async function runtimeProbes(checks: Pick<Checks, 'probes' | 'probeReadyWait'>, sessionId: string, signal: AbortSignal): Promise<unknown> {
  const { limitMs, pollMs } = checks.probeReadyWait ?? PROBE_READY_WAIT;
  let sample = await checks.probes(sessionId);
  const deadline = Date.now() + limitMs;
  while (startingProviderReport.safeParse(sample).success && Date.now() + pollMs <= deadline) {
    await pause(pollMs, undefined, { signal });
    sample = await checks.probes(sessionId);
  }
  return sample;
}

/** Whether WhatsApp answered 429 during the account's live checks. */
async function checkAccount(account: AccountReport, checks: Checks, signal: AbortSignal, observed: Set<string>): Promise<boolean> {
  let checkViewerProbes = false;
  account.viewportLanguages = [];
  const probeIds = [...(checks.probeIds ?? descriptors)];
  const recordProbes = (sample: unknown, source: 'runtime' | 'viewer') => {
    applyProbeReport(account, sample, probeIds);
    account.probeSource = source;
    if (account.probesBuild) observed.add(account.probesBuild);
  };
  if (!probeIds.length) {
    // No transport operation depends on a WhatsApp Web internal any more, and no bot runs Web: only the viewer checks remain.
    for (const key of Object.keys(account.issues)) if (key.startsWith('probe:')) delete account.issues[key];
    delete account.issues.probeSession;
    delete account.probeSource;
    account.expectedProbes = [];
    account.probesBuild = null;
  } else try {
    const sample = await runtimeProbes(checks, account.sessionId, signal);
    checkViewerProbes = pendingProviderReport.safeParse(sample).success;
    if (checkViewerProbes) account.issues.probeSession = 'The Web provider is not ready. A connected test viewer is needed to check its probes.';
    else recordProbes(sample, 'runtime');
  } catch {
    account.issues.probeSession = 'Check the runtime and its linked WhatsApp Web feature provider. A fresh probe report was unavailable.';
  }
  signal.throwIfAborted();
  let rateLimited = false;
  try {
    const layout = await checks.viewport(account.sessionId, signal, checkViewerProbes, account.groupName);
    rateLimited = Boolean(layout.rateLimited) || RATE_LIMIT_SIGNAL.test(layout.detail);
    if (checkViewerProbes && layout.probeReport) recordProbes(layout.probeReport, 'viewer');
    else if (checkViewerProbes && layout.probeNote) account.issues.probeSession = layout.probeNote;
    if (layout.build) { account.viewportBuild = layout.build; observed.add(layout.build); }
    if (layout.status === 'passed' || layout.status === 'failed') {
      account.viewportLanguages = layout.languages ?? [];
      if (layout.status === 'failed') account.issues.viewport = 'Web build ' + (layout.build ?? 'unknown') + ' · ' + layout.detail;
      else delete account.issues.viewport;
      // Unknown from a viewer that does not report it yet.
      if (layout.app) account.viewportApp = layout.app;
      else delete account.viewportApp;
      // Its own issue, never a failed viewport: the viewer works, but the primary device could not link a logged-out workspace.
      if (layout.linkCodeIssue) account.issues.linkCode = 'Web build ' + (layout.build ?? 'unknown') + ' · Workspace link codes: ' + layout.linkCodeIssue;
      else delete account.issues.linkCode;
      if (layout.build) delete account.issues.viewportSession;
      else account.issues.viewportSession = 'The test viewer did not expose its Web build.';
    } else account.issues.viewportSession = layout.detail;
  } catch {
    account.issues.viewportSession = 'The test viewer was interrupted or unavailable. WABP will retry.';
  }
  return rateLimited;
}

/**
 * Live journeys follow the viewer, not the console release around it. Without a known viewer, a new console image counts
 * as a new viewer, as it did before the runtime could identify itself.
 */
function viewerChanged(previous: Report, viewer: ViewerIdentity | null, changedImage: boolean): boolean {
  return viewer ? !isDeepStrictEqual(previous.viewer, viewer) : changedImage;
}

export async function checkWebCompatibility(
  previous: Report,
  targets: Target[],
  checks: Checks,
  signal: AbortSignal,
  consoleImage = previous.consoleImage,
  viewer: ViewerIdentity | null = null
): Promise<Report> {
  const report = structuredClone(previous);
  const observed = new Set<string>();
  const changedImage = previous.consoleImage !== consoleImage;
  if (changedImage) {
    report.consoleImage = consoleImage;
    report.testedBuilds = [];
  }
  // An unreachable runtime keeps the last known viewer, so its return alone starts no journeys.
  if (viewer) report.viewer = viewer;
  try {
    report.published = buildSchema.parse(await checks.published());
    observed.add(report.published);
    delete report.issues.published;
  } catch {
    report.issues.published = 'The published WhatsApp Web build could not be identified. WABP will check again.';
  }
  if (targets.length) delete report.issues.target;
  else report.issues.target = 'In Accounts → WhatsApp Web, open session information and choose an account for live checks.';
  const previousAccounts = new Map(report.accounts.map(account => [account.sessionId, account]));
  report.accounts = [];
  const checkAllAccounts = viewerChanged(previous, viewer, changedImage) || report.published !== previous.published;
  const now = Date.now();
  for (const target of targets) {
    signal.throwIfAborted();
    const account = previousAccounts.get(target.sessionId) ?? {
      ...target, expectedProbes: [], viewportBuild: null, viewportLanguages: [], probesBuild: null, checkedAt: 0, issues: {}
    };
    const changedFixture = account.groupName !== target.groupName || account.designated !== target.designated;
    account.label = target.label;
    if (target.groupChatId) account.groupChatId = target.groupChatId;
    else delete account.groupChatId;
    if (target.groupName) account.groupName = target.groupName;
    else delete account.groupName;
    if (target.designated) account.designated = true;
    else delete account.designated;
    if (target.designated && !target.groupName) account.issues.groupTarget = 'Choose a fixture group in the test account’s WhatsApp Web session information.';
    else delete account.issues.groupTarget;
    if (!account.rateLimit && account.checkedAt && RATE_LIMIT_SIGNAL.test(account.issues.viewport ?? '')) noteRateLimit(account, account.checkedAt);
    // Paused: no browser and no test bot for this account, whatever else changed. Its last results stand.
    const paused = Boolean(account.rateLimit && now < account.rateLimit.until);
    const pauseEnded = Boolean(account.rateLimit && account.checkedAt < account.rateLimit.until);
    if (!paused && (checkAllAccounts || changedFixture || pauseEnded || !account.checkedAt || now - account.checkedAt >= DAY)) {
      let rateLimited = false;
      try {
        if (target.designated) {
          try {
            await checks.prepareRuntime(target.sessionId, signal);
            delete account.issues.runtimeStart;
          } catch {
            signal.throwIfAborted();
            account.issues.runtimeStart = 'The designated test bot could not be prepared for its live check. Inspect its runtime status.';
          }
        } else delete account.issues.runtimeStart;
        signal.throwIfAborted();
        rateLimited = await checkAccount(account, checks, signal, observed);
      } finally {
        if (target.designated) {
          try {
            await checks.restoreRuntime(target.sessionId);
            delete account.issues.runtimeStop;
          } catch {
            account.issues.runtimeStop = 'Stopping the temporary test runtime failed. WABP will retry.';
          }
        }
      }
      account.checkedAt = Date.now();
      if (rateLimited) noteRateLimit(account, account.checkedAt);
    }
    const limit = account.rateLimit;
    if (limit && Date.now() < limit.until) {
      account.issues.rateLimited = 'WhatsApp answered 429 (too many requests) to this account’s WhatsApp Web session at ' +
        new Date(limit.seenAt).toISOString() + '. Its live checks pause until ' + new Date(limit.until).toISOString() +
        ', as WABP’s sends pause after WhatsApp throttles them. Another 429 within a day of this one doubles the next pause.';
    } else delete account.issues.rateLimited;
    report.accounts.push(account);
  }
  signal.throwIfAborted();
  const previousFailures = Object.keys(report.issues).filter(key => key.startsWith('suite:'));
  const retrySuites = Boolean(report.issues.runner || previousFailures.length);
  if (retrySuites || changedImage) {
    // Include the builds from the last live check when offline suites run between browser runs.
    if (report.published) observed.add(report.published);
    for (const account of report.accounts) {
      if (account.probesBuild) observed.add(account.probesBuild);
      if (account.viewportBuild) observed.add(account.viewportBuild);
    }
  }
  const dailySuitesDue = now - report.suitesCheckedAt >= DAY;
  if (changedImage || dailySuitesDue || retrySuites || [...observed].some(build => !report.testedBuilds.includes(build))) {
    try {
      const failures = await checks.suites(signal);
      signal.throwIfAborted();
      report.suitesCheckedAt = Date.now();
      delete report.issues.runner;
      for (const key of previousFailures) delete report.issues[key];
      for (const failure of failures) {
        const { name, output } = typeof failure === 'string' ? { name: failure, output: '' } : failure;
        report.issues['suite:' + name] = 'Offline regression failed twice · ' + name +
          (observed.size ? ' · Web builds ' + [...observed].join(', ') : '') +
          (output ? '\nLast output:\n' + output : '');
      }
      if (!failures.length) report.testedBuilds = [...new Set([...report.testedBuilds, ...observed])].slice(-32);
    } catch {
      signal.throwIfAborted();
      report.issues.runner = 'The compatibility test processes could not complete. WABP will retry.';
    }
  }
  report.checkedAt = Date.now();
  return report;
}

/** How long a stopping console waits for an interrupted check before the rest of its shutdown proceeds. */
const STOP_WAIT_MS = 5_000;
/**
 * A check holds a short lease and renews it while it runs. If its console dies in any way, including SIGKILL,
 * the lease lapses within minutes rather than after the whole lifecycle budget. The replacement then finishes
 * any interrupted temporary runtime (temporaryRuntime.v1) and checks again.
 */
const LEASE_TTL_MS = 3 * 60_000;
const LEASE_RENEW_MS = 60_000;

export class WhatsAppWebCompatibilityMonitor {
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private currentOwner: string | undefined;
  constructor(private readonly db: PrismaClient,
    private readonly checks: Pick<Checks, 'probes' | 'viewport'> & Partial<Pick<Checks, 'published' | 'suites'>> & { viewer?: () => Promise<ViewerIdentity | null> },
    private readonly runtimes: {
      prepareCompatibilityRuntime(sessionId: string, owner: string, signal: AbortSignal): Promise<void>;
      restoreCompatibilityRuntime(sessionId: string, owner: string): Promise<void>;
    }) {}

  start(): void {
    // Leave startup available to the console and managed accounts.
    this.schedule(60_000);
  }

  async stop(): Promise<void> {
    this.controller.abort();
    clearTimeout(this.timer);
    // Release this process's lease at once. Otherwise a console stopped mid-check leaves it for the whole lifecycle
    // budget (hours), and its replacement waits that long. An interrupted temporary runtime stays recorded, so the
    // next owner still finishes that stop.
    const owner = this.currentOwner;
    if (owner) await this.db.botSetting.deleteMany({ where: { key: LEASE_KEY, valueJson: { path: ['owner'], equals: owner } } }).catch(() => undefined);
    await Promise.race([this.running, new Promise(resolve => setTimeout(resolve, STOP_WAIT_MS).unref())]);
  }

  private schedule(delay: number): void {
    if (this.controller.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().then(next => this.schedule(next), () => this.schedule(5 * 60_000));
    }, delay);
    this.timer.unref();
  }

  private async tick(): Promise<number> {
    const owner = randomUUID();
    const viewer = await (this.checks.viewer ?? readViewerIdentity)();
    const claim = await this.db.$transaction(async tx => {
      await monitorLock(tx);
      const [lease, saved, target, temporary] = await Promise.all([
        tx.botSetting.findUnique({ where: { key: LEASE_KEY } }), tx.botSetting.findUnique({ where: { key: REPORT_KEY } }),
        tx.botSetting.findUnique({ where: { key: TARGET_KEY } }), tx.botSetting.findUnique({ where: { key: TEMPORARY_RUNTIME_KEY } })
      ]);
      const now = Date.now();
      const active = leaseSchema.safeParse(lease?.valueJson);
      if (active.success && active.data.until > now) return { delay: Math.min(active.data.until - now, 5 * 60_000) };
      const targets = targetSchema.array().parse(target?.valueJson ?? []);
      const previous = saved ? reportSchema.parse(saved.valueJson) : emptyReport();
      const consoleImage = runningConsoleImage();
      const changedImage = previous.consoleImage !== consoleImage;
      const next = previous.checkedAt + HOUR - now;
      if (!temporary && !changedImage && !viewerChanged(previous, viewer, changedImage) && next > 0 && JSON.stringify(targets) === JSON.stringify(previous.accounts.map(account => targetSchema.parse(account)))) return { delay: Math.min(next, 5 * 60_000) };
      const value = { owner, until: now + LEASE_TTL_MS };
      await tx.botSetting.upsert({ where: { key: LEASE_KEY }, create: { key: LEASE_KEY, valueJson: value }, update: { valueJson: value } });
      return { previous, targets, consoleImage, pendingStop: temporary && temporaryRuntimeSchema.parse(temporary.valueJson) };
    });
    if (claim.delay !== undefined) return claim.delay;
    this.currentOwner = owner;
    const heartbeat = setInterval(() => { void this.renewLease(owner).catch(() => undefined); }, LEASE_RENEW_MS);
    heartbeat.unref();
    try {
      if (claim.pendingStop) {
        const { sessionId, owner: previousOwner } = claim.pendingStop;
        await this.runtimes.restoreCompatibilityRuntime(sessionId, previousOwner);
        const account = claim.previous!.accounts.find(item => item.sessionId === sessionId);
        if (account) delete account.issues.runtimeStop;
      }
      const report = await checkWebCompatibility(claim.previous!, claim.targets!, {
        ...this.checks, published: this.checks.published ?? publishedWebBuild, suites: this.checks.suites ?? runWebCompatibilitySuites,
        prepareRuntime: (sessionId, signal) => this.runtimes.prepareCompatibilityRuntime(sessionId, owner, signal),
        restoreRuntime: sessionId => this.runtimes.restoreCompatibilityRuntime(sessionId, owner)
      }, this.controller.signal, claim.consoleImage, viewer);
      await this.db.$transaction(async tx => {
        await monitorLock(tx);
        const lease = await tx.botSetting.findUnique({ where: { key: LEASE_KEY } });
        const target = await tx.botSetting.findUnique({ where: { key: TARGET_KEY } });
        if (leaseSchema.safeParse(lease?.valueJson).data?.owner !== owner || JSON.stringify(targetSchema.array().parse(target?.valueJson ?? [])) !== JSON.stringify(claim.targets)) return;
        const value = report as unknown as Prisma.InputJsonObject;
        await tx.botSetting.upsert({ where: { key: REPORT_KEY }, create: { key: REPORT_KEY, valueJson: value }, update: { valueJson: value } });
      });
    } finally {
      clearInterval(heartbeat);
      if (this.currentOwner === owner) this.currentOwner = undefined;
      await this.db.botSetting.deleteMany({ where: { key: LEASE_KEY, valueJson: { path: ['owner'], equals: owner } } });
    }
    return 5 * 60_000;
  }

  private async renewLease(owner: string): Promise<void> {
    await this.db.$transaction(async tx => {
      await monitorLock(tx);
      const lease = await tx.botSetting.findUnique({ where: { key: LEASE_KEY } });
      if (leaseSchema.safeParse(lease?.valueJson).data?.owner !== owner) return;
      const value = { owner, until: Date.now() + LEASE_TTL_MS };
      await tx.botSetting.upsert({ where: { key: LEASE_KEY }, create: { key: LEASE_KEY, valueJson: value }, update: { valueJson: value } });
    });
  }
}

async function publishedWebBuild(): Promise<string> {
  // This deployment is CommonJS; Baileys provides the published-version reader as ESM.
  const { fetchLatestWaWebVersion } = await importBaileys();
  const result = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(15_000) });
  if (!result.isLatest) throw new Error('Published build unavailable');
  return result.version.join('.');
}

const importBaileys = new Function("return import('@whiskeysockets/baileys')") as () => Promise<typeof import('@whiskeysockets/baileys')>;
