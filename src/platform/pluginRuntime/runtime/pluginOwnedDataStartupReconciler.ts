import {
  PluginInstallationStatus,
  Prisma,
  type PluginInstallation,
  type PrismaClient
} from '@prisma/client';
import { ownsPluginDataResource } from '../pluginOwnedData';
import { pluginPackageManifestSchema } from '../manager/pluginPackageManifest';
import { pluginRemovalStateSchema } from '../manager/pluginRemovalState';
import type { TransportAdapter } from '../../transport/transportTypes';

const PLUGIN_DATA_LOCK_NAMESPACE = 8_357_291;

export interface PluginOwnedDataStartupReconciliationInput {
  db: PrismaClient;
  transport: TransportAdapter;
  whatsAppAccountId: string;
  consumerKey: string;
  processInstanceId: string;
}

export interface PluginOwnedDataStartupReconciliationResult {
  reactivatedPlugins: string[];
  removalAcks: Array<{
    pluginId: string;
    pluginInstallationId: string;
    removalGeneration: string;
    releasedOwnedDataRows: number;
  }>;
}

export async function reconcilePluginOwnedDataAtRuntimeStartup(
  input: PluginOwnedDataStartupReconciliationInput
): Promise<PluginOwnedDataStartupReconciliationResult> {
  const candidates = await input.db.pluginInstallation.findMany({
    where: {
      status: {
        in: [PluginInstallationStatus.INSTALLED, PluginInstallationStatus.REMOVING]
      }
    },
    orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
  });
  const seenPluginIds = new Set<string>();
  const result: PluginOwnedDataStartupReconciliationResult = {
    reactivatedPlugins: [],
    removalAcks: []
  };
  for (const candidate of candidates) {
    if (seenPluginIds.has(candidate.pluginId)) {
      throw new Error(`Plugin ${candidate.pluginId} has more than one active lifecycle installation.`);
    }
    seenPluginIds.add(candidate.pluginId);
    const reconciled = await reconcileInstallation(input, candidate);
    if (reconciled?.kind === 'reactivated') {
      result.reactivatedPlugins.push(candidate.pluginId);
    } else if (reconciled?.kind === 'removal-ack') {
      result.removalAcks.push({
        pluginId: candidate.pluginId,
        pluginInstallationId: candidate.id,
        removalGeneration: reconciled.removalGeneration,
        releasedOwnedDataRows: reconciled.releasedOwnedDataRows
      });
    }
  }
  return result;
}

async function reconcileInstallation(
  input: PluginOwnedDataStartupReconciliationInput,
  candidate: PluginInstallation
): Promise<
  | { kind: 'reactivated' }
  | { kind: 'removal-ack'; removalGeneration: string; releasedOwnedDataRows: number }
  | undefined
> {
  const packageManifest = pluginPackageManifestSchema.parse(candidate.packageManifestJson);
  if (!ownsPluginDataResource(packageManifest.ownedData, 'transport.poll-history')) {
    return undefined;
  }
  const accountLockKey = `plugin-data-migration:${input.whatsAppAccountId}:${candidate.pluginId}`;
  return input.db.$transaction(async (tx) => {
    // This account/plugin lock serializes the provider operation with removal
    // cleanup without taking the global lifecycle lock. Runtime shutdown is
    // allowed to await this startup callback while account deletion holds its
    // account-lifecycle lock, so adding the global lock here would create a
    // global-plugin -> account-delete -> startup-callback deadlock cycle.
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${accountLockKey}, ${PLUGIN_DATA_LOCK_NAMESPACE}::bigint))`
    );
    const installation = await tx.pluginInstallation.findUnique({ where: { id: candidate.id } });
    if (!installation) {
      return undefined;
    }
    if (installation.status === PluginInstallationStatus.INSTALLED) {
      if (!input.transport.reactivatePollSendHistoryOwner) {
        throw new Error('Authoritative whatsmeow plugin-owned poll history reactivation is unavailable.');
      }
      await input.transport.reactivatePollSendHistoryOwner(installation.pluginId, {
        requiredProviderId: 'whatsmeow'
      });
      return { kind: 'reactivated' } as const;
    }
    if (installation.status !== PluginInstallationStatus.REMOVING) {
      return undefined;
    }
    const removal = pluginRemovalStateSchema.parse(installation.removalStateJson);
    if (!removal.requiresOwnedDataAcks || !removal.accountIds.includes(input.whatsAppAccountId)) {
      return undefined;
    }
    const existingAck = await tx.pluginRemovalAccountAck.findUnique({
      where: {
        pluginInstallationId_whatsAppAccountId: {
          pluginInstallationId: installation.id,
          whatsAppAccountId: input.whatsAppAccountId
        }
      }
    });
    if (existingAck?.removalGeneration === removal.generation) {
      return {
        kind: 'removal-ack',
        removalGeneration: removal.generation,
        releasedOwnedDataRows: existingAck.releasedOwnedDataRows
      } as const;
    }
    if (!input.transport.releasePollSendReceiptsByOwner) {
      throw new Error('Authoritative whatsmeow plugin-owned poll history cleanup is unavailable.');
    }
    const releasedOwnedDataRows = await input.transport.releasePollSendReceiptsByOwner(
      installation.pluginId,
      { requiredProviderId: 'whatsmeow' }
    );
    await tx.pluginRemovalAccountAck.upsert({
      where: {
        pluginInstallationId_whatsAppAccountId: {
          pluginInstallationId: installation.id,
          whatsAppAccountId: input.whatsAppAccountId
        }
      },
      create: {
        pluginInstallationId: installation.id,
        whatsAppAccountId: input.whatsAppAccountId,
        removalGeneration: removal.generation,
        consumerKey: input.consumerKey,
        processInstanceId: input.processInstanceId,
        releasedOwnedDataRows
      },
      update: {
        removalGeneration: removal.generation,
        consumerKey: input.consumerKey,
        processInstanceId: input.processInstanceId,
        releasedOwnedDataRows,
        acknowledgedAt: new Date()
      }
    });
    return {
      kind: 'removal-ack',
      removalGeneration: removal.generation,
      releasedOwnedDataRows
    } as const;
  }, { maxWait: 10_000, timeout: 30_000 });
}
