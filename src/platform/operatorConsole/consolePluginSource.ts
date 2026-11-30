import { PluginInstallationStatus, type PluginInstallation, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { BUNDLED_PLUGIN_SOURCES } from '../pluginRuntime/registry';
import { pluginLoadPolicyFromConfig } from '../pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader, type LoadedPluginRecord } from '../pluginRuntime/manager/pluginRuntimeLoader';

/**
 * Verified loads of immutable artifacts, per console process. Node caches a native import by URL, so after the
 * first load the console runs exactly the module it verified then; hashing the artifact directory again on every
 * read (about 0.5-1 s per plugin, many plugins per settings page) cannot change which code runs. A new row, a new
 * checksum, path, version, trust level or load policy, or any update to the row, is a different key and loads and
 * verifies afresh. Failures are never kept, so a rejected installation is checked again on the next read.
 */
const verifiedArtifacts = new Map<string, Promise<LoadedPluginRecord | undefined>>();

function artifactKey(installation: PluginInstallation, policy: unknown): string | undefined {
  if (!installation.installedPath?.split(/[\\/]/).includes('.artifacts') || !installation.checksumSha256) return undefined;
  return JSON.stringify([installation.id, installation.pluginId, installation.version, installation.installedPath,
    installation.checksumSha256, installation.trustLevel, installation.sourceKind,
    installation.updatedAt instanceof Date ? installation.updatedAt.toISOString() : String(installation.updatedAt ?? ''), policy]);
}

/** For tests: forget every verified load. */
export function clearConsolePluginSourceCache(): void {
  verifiedArtifacts.clear();
}

/** Load an owner-scoped console provider without importing every installed plugin. */
export async function loadConsolePluginSource(
  db: PrismaClient, config: AppConfig, pluginId: string
): Promise<LoadedPluginRecord | undefined> {
  // Removal and selection are read from the database on every call; only the verified artifact load is reused.
  const installations = await db.pluginInstallation.findMany({
    where: { pluginId, status: { in: [PluginInstallationStatus.INSTALLED, PluginInstallationStatus.REMOVING] } },
    orderBy: [{ installedAt: 'desc' }]
  });
  if (installations.some((installation) => installation.status === PluginInstallationStatus.REMOVING)) {
    return undefined;
  }
  const bundled = BUNDLED_PLUGIN_SOURCES.find((source) => source.plugin.manifest.pluginId === pluginId);
  if (bundled) return bundled;
  const policy = pluginLoadPolicyFromConfig(config);
  const loader = new PluginRuntimeLoader({ db, policy });
  for (const installation of installations) {
    try {
      const record = await loadVerifiedInstallation(installation, loader, policy);
      if (record) return record;
    } catch {
      // Match runtime selection: rejected installations cannot supply console code or config schemas.
    }
  }
  return undefined;
}

/**
 * One installation through the verified-load cache; also the console's loadPlugins hook (command inventory).
 * Mutable (development) directories keep the runtime's content, identity and policy checks on every read.
 */
export function loadVerifiedInstallation(installation: PluginInstallation, loader: PluginRuntimeLoader,
  policy: unknown): Promise<LoadedPluginRecord | undefined> {
  const key = artifactKey(installation, policy);
  if (!key) return loader.loadInstallation(installation);
  let pending = verifiedArtifacts.get(key);
  if (!pending) {
    pending = loader.loadInstallation(installation);
    verifiedArtifacts.set(key, pending);
    pending.then(record => { if (!record) verifiedArtifacts.delete(key); }, () => verifiedArtifacts.delete(key));
  }
  return pending;
}

/** Verify and load every installed plugin once, in the background, so the first settings page after a restart is fast. */
export async function warmConsolePluginSources(db: PrismaClient, config: AppConfig): Promise<number> {
  const installed = await db.pluginInstallation.findMany({
    where: { status: PluginInstallationStatus.INSTALLED }, select: { pluginId: true }, orderBy: [{ pluginId: 'asc' }]
  });
  let loaded = 0;
  for (const pluginId of [...new Set(installed.map(row => row.pluginId))]) {
    // One at a time: warming must not compete with operators' own requests.
    if (await loadConsolePluginSource(db, config, pluginId).catch(() => undefined)) loaded += 1;
  }
  return loaded;
}
