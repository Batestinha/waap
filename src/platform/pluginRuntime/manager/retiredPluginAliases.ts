/**
 * Historical adapter: plugin IDs and job names from before the Workspace split (workspace-connector →
 * integration-manager) and the Moderation merge into Group Administration. Queued and delayed jobs
 * can still carry the old IDs, and a pre-cutover worker must still read new ones during a rollback.
 * Steady-state host code calls these functions and names no plugin itself.
 */
import { PluginInstallationStatus, type Prisma } from '@prisma/client';
import { pluginPackageManifestSchema } from './pluginPackageManifest';
import { PLUGIN_REIDS } from './pluginReidMigration';

const WORKSPACE_CONNECTOR = 'official.workspace-connector';
const INTEGRATION_MANAGER = 'official.integration-manager';
const MODERATION = 'official.moderation';
const GROUP_ADMINISTRATION = 'official.admin-assistant';
const FORMER_GROUP_ADMINISTRATION = 'official.community-admin';
const ONBOARDING = 'official.onboarding';
const PIWIGO = 'official.piwigo-gallery';
const MODERATION_JOBS = ['suspension.end', 'lock.expire'];

/** The plugin ID a newly queued job is written under, readable by both sides of a cutover rollback. */
export function queuedJobPluginId(pluginId: string, jobName: string): string {
  if (pluginId === INTEGRATION_MANAGER) return WORKSPACE_CONNECTOR;
  if ([GROUP_ADMINISTRATION, FORMER_GROUP_ADMINISTRATION].includes(pluginId) && MODERATION_JOBS.includes(jobName)) return MODERATION;
  return pluginId;
}

/** The loaded plugin a queued job belongs to, whichever ID it was written under. */
export function dispatchedJobPluginId(pluginId: string, jobName: string, loaded: (pluginId: string) => boolean): string {
  if (pluginId === WORKSPACE_CONNECTOR && loaded(INTEGRATION_MANAGER)) return INTEGRATION_MANAGER;
  if (pluginId === INTEGRATION_MANAGER && loaded(WORKSPACE_CONNECTOR)) return WORKSPACE_CONNECTOR;
  if (pluginId === MODERATION && MODERATION_JOBS.includes(jobName)) {
    const owner = [GROUP_ADMINISTRATION, FORMER_GROUP_ADMINISTRATION].find(loaded);
    if (owner) return owner;
  }
  // The 12-2026 rename: jobs queued under either ID run in whichever plugin is loaded.
  const renamed = PLUGIN_REIDS[pluginId] ?? Object.entries(PLUGIN_REIDS).find(([, to]) => to === pluginId)?.[0];
  if (renamed && !loaded(pluginId) && loaded(renamed)) return renamed;
  return pluginId;
}

/** Installs that must go through the coordinated Workspace cutover instead. */
export async function needsWorkspaceCutover(input: {
  pluginId: string;
  version: string;
  previousVersion?: string | undefined;
  installed: (pluginId: string) => Promise<boolean>;
}): Promise<boolean> {
  return (input.pluginId === INTEGRATION_MANAGER && await input.installed(WORKSPACE_CONNECTOR))
    || (input.pluginId === WORKSPACE_CONNECTOR && await input.installed(INTEGRATION_MANAGER))
    || (input.pluginId === PIWIGO && Boolean(input.previousVersion?.startsWith('0.')) && !input.version.startsWith('0.'));
}

/** /rules moved from Onboarding (before 0.3.0) to Group Administration; never let both own it. */
export async function assertRulesCommandOwner(ledger: Prisma.TransactionClient, pluginId: string, commands: readonly string[]): Promise<void> {
  const admins = [GROUP_ADMINISTRATION, FORMER_GROUP_ADMINISTRATION];
  if ((!admins.includes(pluginId) && pluginId !== ONBOARDING) || !commands.includes('/rules')) return;
  await ledger.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('official.rules-command-owner', 0))`;
  const peer = await ledger.pluginInstallation.findFirst({
    where: { status: PluginInstallationStatus.INSTALLED, pluginId: admins.includes(pluginId) ? ONBOARDING : { in: admins } },
    select: { packageManifestJson: true }
  });
  if (peer && pluginPackageManifestSchema.parse(peer.packageManifestJson).commands.includes('/rules')) {
    throw new Error('Upgrade Onboarding to 0.3.0 or later before installing the Admin rules command.');
  }
}
