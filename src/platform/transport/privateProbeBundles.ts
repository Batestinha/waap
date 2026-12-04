import type { PrismaClient } from '@prisma/client';
import { logger } from '../logging/logger';
import { builtInPrivateProbeRunner, PRIVATE_PROBES, usePrivateProbeRunner } from './privateProbes';
import { acceptPrivateProbeBundle, PRIVATE_PROBE_BUNDLE_KEY, type PrivateProbeRunner } from './privateProbes/runner';

/** How long a process keeps the bundle it read; a new release reaches every process within this time. */
export const PRIVATE_PROBE_BUNDLE_REFRESH_MS = 60_000;

/**
 * Runs the private probes of this process (a bot's WhatsApp Web page, the console's checks) with the
 * released bundle when one fits this build, and with the built-in code otherwise. Only the release
 * controller writes the bundle row, after checking its signature; anyone who can write that table can
 * already read the account's session keys from the same database.
 */
export function installPrivateProbeBundles(
  db: Pick<PrismaClient, 'botSetting'>,
  options: { now?: () => number; log?: Pick<typeof logger, 'warn' | 'info'> } = {}
): void {
  const now = options.now ?? Date.now;
  const log = options.log ?? logger;
  let cached: { at: number; runner: PrivateProbeRunner } | undefined;
  let reported: string | undefined;
  // Each new outcome is logged once.
  const report = (message: string, fields: Record<string, unknown>, warn: boolean) => {
    const key = message + JSON.stringify(fields);
    if (reported === key) return;
    reported = key;
    (warn ? log.warn : log.info).call(log, fields, message);
  };
  usePrivateProbeRunner(async () => {
    const at = now();
    if (cached && at - cached.at < PRIVATE_PROBE_BUNDLE_REFRESH_MS) return cached.runner;
    const builtIn = builtInPrivateProbeRunner();
    let runner = builtIn;
    try {
      const row = await db.botSetting.findUnique({ where: { key: PRIVATE_PROBE_BUNDLE_KEY }, select: { valueJson: true } });
      if (row) {
        const accepted = acceptPrivateProbeBundle(row.valueJson, builtIn, PRIVATE_PROBES.map(probe => probe.id));
        if ('runner' in accepted) {
          runner = accepted.runner;
          report('Private probes run from a released bundle', { revision: runner.revision, sha256: runner.sha256 }, false);
        } else {
          report(accepted.rejected, { builtIn: builtIn.sha256 }, true);
        }
      } else {
        reported = undefined;
      }
    } catch {
      // A database hiccup keeps the code already in use.
      if (cached) return cached.runner;
    }
    cached = { at, runner };
    return runner;
  });
}
