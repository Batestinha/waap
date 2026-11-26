import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { PRIVATE_PROBES } from '../transport/privateProbes';
import { applyProbeReport, buildSchema, emptyReport, HOUR, REPORT_KEY, reportSchema, TARGET_KEY, targetSchema, type AccountReport, type Report, type Target } from './report';
import { runWebCompatibilitySuites } from './suites';
import type { ViewportResult } from './viewport';

const LEASE_KEY = 'whatsappWeb.compatibility.lease.v1';
const leaseSchema = z.object({ owner: z.string(), until: z.number() });
const idleReport = z.object({ sessionReadyState: z.literal('not-started') });
const descriptors = PRIVATE_PROBES.map(probe => probe.id);
const DAY = 24 * HOUR;

interface Checks {
  published(): Promise<string>;
  probes(sessionId: string): Promise<unknown>;
  viewport(sessionId: string, signal: AbortSignal, checkIdleProbes: boolean): Promise<ViewportResult>;
  suites(signal: AbortSignal): Promise<string[]>;
}

async function checkAccount(account: AccountReport, checks: Checks, signal: AbortSignal, observed: Set<string>): Promise<void> {
  let idleProvider = false;
  const recordProbes = (sample: unknown, source: 'runtime' | 'viewer') => {
    applyProbeReport(account, sample, descriptors);
    account.probeSource = source;
    if (account.probesBuild) observed.add(account.probesBuild);
  };
  try {
    const sample = await checks.probes(account.sessionId);
    idleProvider = idleReport.safeParse(sample).success;
    if (idleProvider) account.issues.probeSession = 'The idle Web provider needs a connected test viewer to check its probes.';
    else recordProbes(sample, 'runtime');
  } catch {
    account.issues.probeSession = 'Check the runtime and its linked WhatsApp Web feature provider. A fresh probe report was unavailable.';
  }
  signal.throwIfAborted();
  try {
    const layout = await checks.viewport(account.sessionId, signal, idleProvider);
    if (idleProvider && layout.probeReport) recordProbes(layout.probeReport, 'viewer');
    if (layout.build) { account.viewportBuild = layout.build; observed.add(layout.build); }
    if (layout.status === 'passed' || layout.status === 'failed') {
      if (layout.status === 'failed') account.issues.viewport = 'Web build ' + (layout.build ?? 'unknown') + ' · ' + layout.detail;
      else delete account.issues.viewport;
      if (layout.build) delete account.issues.viewportSession;
      else account.issues.viewportSession = 'The test viewer did not expose its Web build.';
    } else account.issues.viewportSession = layout.detail;
  } catch {
    account.issues.viewportSession = 'The test viewer was interrupted or unavailable. WABP will retry.';
  }
}

export async function checkWebCompatibility(
  previous: Report,
  targets: Target[],
  checks: Checks,
  signal: AbortSignal,
  consoleImage = previous.consoleImage
): Promise<Report> {
  const report = structuredClone(previous);
  const observed = new Set<string>();
  const changedImage = previous.consoleImage !== consoleImage;
  if (changedImage) {
    report.consoleImage = consoleImage;
    report.testedBuilds = [];
  }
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
  const checkAllAccounts = changedImage || report.published !== previous.published;
  const now = Date.now();
  for (const target of targets) {
    signal.throwIfAborted();
    const account = previousAccounts.get(target.sessionId) ?? {
      ...target, expectedProbes: [], viewportBuild: null, probesBuild: null, checkedAt: 0, issues: {}
    };
    account.label = target.label;
    if (target.designated) account.designated = true;
    else delete account.designated;
    if (checkAllAccounts || !account.checkedAt || now - account.checkedAt >= DAY) {
      await checkAccount(account, checks, signal, observed);
      account.checkedAt = Date.now();
    }
    report.accounts.push(account);
  }
  signal.throwIfAborted();
  const previousFailures = Object.keys(report.issues).filter(key => key.startsWith('suite:'));
  const retrySuites = Boolean(report.issues.runner || previousFailures.length);
  if (retrySuites) {
    // Include the builds from the last live check when retrying offline suites between browser runs.
    if (report.published) observed.add(report.published);
    for (const account of report.accounts) {
      if (account.probesBuild) observed.add(account.probesBuild);
      if (account.viewportBuild) observed.add(account.viewportBuild);
    }
  }
  if (observed.size && (retrySuites || [...observed].some(build => !report.testedBuilds.includes(build)))) {
    try {
      const failures = await checks.suites(signal);
      signal.throwIfAborted();
      delete report.issues.runner;
      for (const key of previousFailures) delete report.issues[key];
      for (const name of failures) report.issues['suite:' + name] = 'Observed Web builds ' + [...observed].join(', ') + ' · ' + name;
      if (!failures.length) report.testedBuilds = [...new Set([...report.testedBuilds, ...observed])].slice(-32);
    } catch {
      signal.throwIfAborted();
      report.issues.runner = 'The compatibility test processes could not complete. WABP will retry.';
    }
  }
  report.checkedAt = Date.now();
  return report;
}

export class WhatsAppWebCompatibilityMonitor {
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  constructor(private readonly db: PrismaClient, private readonly checks: Pick<Checks, 'probes' | 'viewport'>) {}

  start(): void {
    // Leave startup available to the console and managed accounts.
    this.schedule(60_000);
  }

  async stop(): Promise<void> {
    this.controller.abort();
    clearTimeout(this.timer);
    await this.running;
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
    const claim = await this.db.$transaction(async tx => {
      await monitorLock(tx);
      const [lease, saved, target] = await Promise.all([
        tx.botSetting.findUnique({ where: { key: LEASE_KEY } }), tx.botSetting.findUnique({ where: { key: REPORT_KEY } }),
        tx.botSetting.findUnique({ where: { key: TARGET_KEY } })
      ]);
      const now = Date.now();
      const active = leaseSchema.safeParse(lease?.valueJson);
      if (active.success && active.data.until > now) return { delay: Math.min(active.data.until - now, 5 * 60_000) };
      const targets = targetSchema.array().parse(target?.valueJson ?? []);
      const previous = saved ? reportSchema.parse(saved.valueJson) : emptyReport();
      const consoleImage = process.env.WABP_OPERATOR_CONSOLE_IMAGE ?? 'local';
      const changedImage = previous.consoleImage !== consoleImage;
      const next = previous.checkedAt + HOUR - now;
      if (!changedImage && next > 0 && JSON.stringify(targets) === JSON.stringify(previous.accounts.map(account => targetSchema.parse(account)))) return { delay: Math.min(next, 5 * 60_000) };
      // 7 bounded suites (2 minutes each), a bounded bridge read and one bounded browser session.
      const value = { owner, until: now + (18 + 7 * targets.length) * 60_000 };
      await tx.botSetting.upsert({ where: { key: LEASE_KEY }, create: { key: LEASE_KEY, valueJson: value }, update: { valueJson: value } });
      return { previous, targets, consoleImage };
    });
    if (claim.delay !== undefined) return claim.delay;
    try {
      const report = await checkWebCompatibility(claim.previous!, claim.targets!, {
        ...this.checks, published: publishedWebBuild, suites: runWebCompatibilitySuites
      }, this.controller.signal, claim.consoleImage);
      await this.db.$transaction(async tx => {
        await monitorLock(tx);
        const lease = await tx.botSetting.findUnique({ where: { key: LEASE_KEY } });
        const target = await tx.botSetting.findUnique({ where: { key: TARGET_KEY } });
        if (leaseSchema.safeParse(lease?.valueJson).data?.owner !== owner || JSON.stringify(targetSchema.array().parse(target?.valueJson ?? [])) !== JSON.stringify(claim.targets)) return;
        const value = report as unknown as Prisma.InputJsonObject;
        await tx.botSetting.upsert({ where: { key: REPORT_KEY }, create: { key: REPORT_KEY, valueJson: value }, update: { valueJson: value } });
      });
    } finally {
      await this.db.botSetting.deleteMany({ where: { key: LEASE_KEY, valueJson: { path: ['owner'], equals: owner } } });
    }
    return 5 * 60_000;
  }
}

async function monitorLock(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('wabp-web-compatibility', 0))`;
}

async function publishedWebBuild(): Promise<string> {
  // This deployment is CommonJS; Baileys provides the published-version reader as ESM.
  const { fetchLatestWaWebVersion } = await importBaileys();
  const result = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(15_000) });
  if (!result.isLatest) throw new Error('Published build unavailable');
  return result.version.join('.');
}

const importBaileys = new Function("return import('@whiskeysockets/baileys')") as () => Promise<typeof import('@whiskeysockets/baileys')>;
