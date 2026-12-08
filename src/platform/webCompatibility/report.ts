import { z } from 'zod';
import type { OperatorConsoleOverviewIncident } from '../operatorConsole/types';

export const REPORT_KEY = 'whatsappWeb.compatibility.report.v1';
export const TARGET_KEY = 'whatsappWeb.compatibility.targets.v1';
export const HOUR = 60 * 60 * 1000;
export const buildSchema = z.string().regex(/^\d+(?:\.\d+){1,5}$/);
export const fixtureGroupName = z.string().trim().min(1).max(128);
export const targetSchema = z.object({
  sessionId: z.string(), label: z.string(), designated: z.literal(true).optional(), groupName: fixtureGroupName.optional(), groupChatId: z.string().optional()
});
export type Target = z.infer<typeof targetSchema>;
const probeReportSchema = z.object({
  sessionReadyState: z.literal('ready'),
  whatsappWebBuild: z.string().optional(),
  probes: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9.]+$/).max(100),
    status: z.enum(['available', 'unsupported', 'degraded', 'failed'])
  })).min(1)
});

const accountSchema = targetSchema.extend({
  expectedProbes: z.array(z.string()), probeSource: z.enum(['runtime', 'viewer']).optional(), viewportBuild: z.string().nullable(), probesBuild: z.string().nullable(),
  viewportLanguages: z.array(z.string()).default([]),
  /** The app the last live journey found the account registered in; Business accounts also run the Business tools journey. */
  viewportApp: z.enum(['business', 'personal']).optional(),
  checkedAt: z.number().default(0),
  /**
   * The last time WhatsApp answered 429 to the account's Web session, the end of the pause of its live checks that
   * followed, and how many 429s in a row (each within a day of the last) led to it. Kept after the pause, for the streak.
   */
  rateLimit: z.object({ seenAt: z.number(), until: z.number(), streak: z.number().int().min(1) }).optional(),
  issues: z.record(z.string())
});
export type AccountReport = z.infer<typeof accountSchema>;
/** What the live journeys exercise: the browser runtime, and the code in the console that drives it. */
const viewerIdentitySchema = z.object({ runtime: z.string(), chromium: z.string(), driver: z.string() });
export type ViewerIdentity = z.infer<typeof viewerIdentitySchema>;
export const reportSchema = z.object({
  checkedAt: z.number(), suitesCheckedAt: z.number().default(0), consoleImage: z.string().default(''), viewer: viewerIdentitySchema.optional(), published: z.string().nullable(), testedBuilds: z.array(z.string()),
  accounts: z.array(accountSchema), issues: z.record(z.string())
});
export type Report = z.infer<typeof reportSchema>;

export function emptyReport(): Report {
  return { checkedAt: 0, suitesCheckedAt: 0, consoleImage: '', published: null, testedBuilds: [], accounts: [], issues: {} };
}

export function applyProbeReport(account: AccountReport, response: unknown, registered: string[]): void {
  const sample = probeReportSchema.parse(response);
  const version = buildSchema.safeParse(sample.whatsappWebBuild);
  account.probesBuild = version.success ? version.data : null;
  const statuses = new Map(sample.probes.map(probe => [probe.id, probe.status]));
  // Track optional modules after this account first reports them as available.
  const expected = new Set(account.expectedProbes);
  for (const id of registered) if (statuses.get(id) === 'available') expected.add(id);
  account.expectedProbes = registered.filter(id => expected.has(id));
  for (const key of Object.keys(account.issues)) if (key.startsWith('probe:')) delete account.issues[key];
  for (const id of registered) {
    const status = statuses.get(id);
    if (status === 'failed' || (expected.has(id) && status !== 'available')) {
      account.issues['probe:' + id] = 'Web build ' + (account.probesBuild ?? 'unknown') + ' · ' + id + ' (' + (status ?? 'missing') + ')';
    }
  }
  if (account.probesBuild) delete account.issues.probeSession;
  else account.issues.probeSession = 'The ready test runtime did not expose its Web build.';
}

const titles: Record<string, string> = {
  groupTarget: 'Choose a group for the WhatsApp Web Group info check',
  runtimeStart: 'WhatsApp Web test bot could not start', runtimeStop: 'WhatsApp Web test bot could not stop',
  published: 'WhatsApp Web build check unavailable', target: 'Choose a WhatsApp Web compatibility test account',
  viewportSession: 'WhatsApp Web viewport check could not run', probeSession: 'WhatsApp Web private-probe check could not run',
  viewport: 'WhatsApp Web viewport layout failed', runner: 'WhatsApp Web test runner unavailable',
  linkCode: 'The primary device cannot link WhatsApp Web workspaces',
  rateLimited: 'WhatsApp Web checks paused after a rate limit',
  worker: 'WhatsApp Web compatibility checks are overdue'
};
const startupTime = Date.now();

export function compatibilityIncidents(report: Report | null, now = Date.now()): OperatorConsoleOverviewIncident[] {
  if (!report && now - startupTime < 3 * HOUR) return [];
  const current = report ?? emptyReport();
  const issues = { ...current.issues };
  if (now - current.checkedAt > 3 * HOUR) {
    issues.worker = current.checkedAt ? 'Last completed check at ' + new Date(current.checkedAt).toISOString() : 'The first check has not completed.';
  }
  function incidents(items: Record<string, string>, target?: Target): OperatorConsoleOverviewIncident[] {
    return Object.entries(items).map(([key, detail]) => {
      const title = titles[key] ?? (key.startsWith('suite:') ? 'WhatsApp Web test failed · ' : 'WhatsApp Web private probe failed · ') + key.slice(6);
      return { id: ['whatsapp-web-compatibility', ...(target ? [target.sessionId] : []), key].join(':'),
        severity: 'warning', domain: 'whatsapp', title: target ? target.label + ' · ' + title : title, detail,
        primaryLabel: target?.label ?? 'WhatsApp Web', referenceId: target?.sessionId,
        actions: [{ kind: 'navigate', label: 'Inspect accounts', path: '/platform/whatsapp-accounts-providers', icon: 'eye' }]
      };
    });
  }
  return [...incidents(issues), ...current.accounts.flatMap(account => incidents(account.issues, account))];
}

export interface CompatibilityStatus {
  /** `revision` is the release's commit; `consoleRevision` that of a console release running on it, if any. */
  installed: { coreApiVersion: string; revision: string | null; consoleRevision: string | null; consoleImage: string | null };
  /** `unknown`: no completed check in the last three hours. `limited`: open incidents or unavailable capabilities. */
  status: 'compatible' | 'limited' | 'unknown';
  checkedAt: string | null;
  publishedWebBuild: string | null;
  accounts: Array<{ label: string; webBuild: string | null; unavailableCapabilities: string[]; issues: string[] }>;
  issues: string[];
}

/** What this installation runs and which WhatsApp capabilities its last check found. Read-only; no identifiers. */
export function compatibilityStatus(report: Report | null, installed: CompatibilityStatus['installed'], now = Date.now()): CompatibilityStatus {
  const current = report ?? emptyReport();
  const accounts = current.accounts.map(account => ({
    label: account.label, webBuild: account.viewportBuild ?? account.probesBuild,
    unavailableCapabilities: Object.keys(account.issues).filter(key => key.startsWith('probe:')).map(key => key.slice(6)).sort(),
    issues: Object.keys(account.issues).filter(key => !key.startsWith('probe:')).sort()
  }));
  const issues = Object.keys(current.issues).sort();
  const stale = !current.checkedAt || now - current.checkedAt > 3 * HOUR;
  const limited = issues.length > 0 || accounts.some(account => account.issues.length || account.unavailableCapabilities.length);
  return { installed, status: stale ? 'unknown' : limited ? 'limited' : 'compatible',
    checkedAt: current.checkedAt ? new Date(current.checkedAt).toISOString() : null,
    publishedWebBuild: current.published, accounts, issues };
}
