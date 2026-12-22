import { isDeepStrictEqual } from 'node:util';
import type { PluginInstallation, Prisma } from '@prisma/client';
import { migrationFiles } from '../runtime/pluginDatabase';
import { pluginPackageManifestSchema, type PluginPackageManifest } from './pluginPackageManifest';

export class OfflineUpdateRequired extends Error {}

/** An older generation can still access every shared data home until its exit is acknowledged.
 * Refuse before running lifecycle code or writing to SQLite. Never expire a missing exit receipt. */
export async function assertLiveUpdateSafe(
  ledger: Prisma.TransactionClient,
  previous: PluginInstallation,
  next: PluginPackageManifest,
  packageDir: string,
  hasUpdateHook: boolean
): Promise<void> {
  const worker = await ledger.pluginRuntimeDrainAck.findFirst({
    where: { stoppedAt: null, processInstanceId: { startsWith: 'worker-' } },
    select: { processInstanceId: true }
  });
  if (!worker?.processInstanceId.startsWith('worker-')) return;
  const prior = pluginPackageManifestSchema.safeParse(previous.packageManifestJson);
  const hold = () => new OfflineUpdateRequired(
    'Keep ' + previous.pluginId + ' at ' + previous.version + ' until a coordinated offline upgrade can verify its data changes.'
  );
  if (hasUpdateHook || previous.dataVersion !== (next.dataVersion ?? null) || !prior.success ||
    !isDeepStrictEqual(prior.data.databases, next.databases)) throw hold();
  for (const database of next.databases) {
    if (!previous.installedPath || previous.installedPath === packageDir) throw hold();
    const before = await migrationFiles(previous.installedPath, database);
    if (!isDeepStrictEqual(before, await migrationFiles(packageDir, database))) throw hold();
  }
}
