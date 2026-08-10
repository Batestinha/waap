import { describe, expect, it, vi } from 'vitest';
import { reconcilePluginOwnedDataAtRuntimeStartup } from '../../../src/platform/pluginRuntime/runtime/pluginOwnedDataStartupReconciler';
import { createPluginDb } from '../../pluginLifecycleTestUtils';

describe('plugin owned-data startup reconciliation', () => {
  it('reactivates only declared installed ownership and ignores unrelated plugins', async () => {
    const store = createPluginDb();
    store.pluginInstallations.push(
      installation('owned', 'official.owned', 'INSTALLED', true),
      installation('plain', 'vendor.plain', 'INSTALLED', false)
    );
    const reactivate = vi.fn(async () => false);
    const release = vi.fn(async () => 0);

    await expect(reconcilePluginOwnedDataAtRuntimeStartup({
      db: store.db,
      transport: {
        reactivatePollSendHistoryOwner: reactivate,
        releasePollSendReceiptsByOwner: release
      } as never,
      whatsAppAccountId: 'account-a',
      consumerKey: 'account-runtime:binding-a',
      processInstanceId: 'process-a'
    })).resolves.toMatchObject({ reactivatedPlugins: ['official.owned'], removalAcks: [] });

    expect(reactivate).toHaveBeenCalledOnce();
    expect(reactivate).toHaveBeenCalledWith('official.owned', { requiredProviderId: 'whatsmeow' });
    expect(release).not.toHaveBeenCalled();
  });

  it('purges a removing owner once and durably records the exact account/process acknowledgement', async () => {
    const store = createPluginDb();
    const row = installation('removing', 'official.removing', 'REMOVING', true);
    row.removalStateJson = removalState({ purgeData: true, requiresOwnedDataAcks: true });
    store.pluginInstallations.push(row);
    const release = vi.fn(async () => 7);
    const input = {
      db: store.db,
      transport: {
        reactivatePollSendHistoryOwner: vi.fn(async () => false),
        releasePollSendReceiptsByOwner: release
      } as never,
      whatsAppAccountId: 'account-a',
      consumerKey: 'standalone-worker:binding-a',
      processInstanceId: 'worker-process-a'
    };

    await reconcilePluginOwnedDataAtRuntimeStartup(input);
    await reconcilePluginOwnedDataAtRuntimeStartup(input);

    expect(release).toHaveBeenCalledOnce();
    expect(store.pluginRemovalAccountAcks).toEqual([
      expect.objectContaining({
        pluginInstallationId: 'removing',
        whatsAppAccountId: 'account-a',
        removalGeneration: 'generation-1',
        consumerKey: 'standalone-worker:binding-a',
        processInstanceId: 'worker-process-a',
        releasedOwnedDataRows: 7
      })
    ]);
  });

  it('retains owned transport data for a non-purge removal', async () => {
    const store = createPluginDb();
    const row = installation('retained', 'official.retained', 'REMOVING', true);
    row.removalStateJson = removalState({ purgeData: false, requiresOwnedDataAcks: false });
    store.pluginInstallations.push(row);
    const release = vi.fn(async () => 0);

    await reconcilePluginOwnedDataAtRuntimeStartup({
      db: store.db,
      transport: { releasePollSendReceiptsByOwner: release } as never,
      whatsAppAccountId: 'account-a',
      consumerKey: 'account-runtime:binding-a',
      processInstanceId: 'process-a'
    });

    expect(release).not.toHaveBeenCalled();
    expect(store.pluginRemovalAccountAcks).toEqual([]);
  });
});

function installation(
  id: string,
  pluginId: string,
  status: 'INSTALLED' | 'REMOVING',
  ownsPollHistory: boolean
): Record<string, any> {
  const now = new Date();
  return {
    id,
    pluginId,
    version: '1.0.0',
    status,
    sourceKind: 'BUNDLED',
    sourceUri: null,
    installedPath: null,
    packageName: null,
    checksumSha256: null,
    signatureJson: null,
    signerKeyId: null,
    trustLevel: 'OFFICIAL',
    manifestJson: {},
    packageManifestJson: packageManifest(pluginId, ownsPollHistory),
    compatibilityJson: {},
    dependencyJson: [],
    dataVersion: null,
    installedAt: now,
    updatedAt: now,
    removedAt: null,
    removalStateJson: null,
    lastVerifiedAt: null,
    lastError: null
  };
}

function packageManifest(pluginId: string, ownsPollHistory: boolean): Record<string, unknown> {
  return {
    schemaVersion: 1,
    pluginId,
    name: pluginId,
    description: pluginId,
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.1.0',
    entrypoint: 'bundled',
    messageNamespace: pluginId,
    descriptionKey: `${pluginId}.description`,
    commands: [`/${pluginId.split('.').at(-1)} run`],
    eventSubscriptions: [],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    dangerousActions: [],
    backgroundJobs: [],
    backgroundJobAvailability: 'enabled',
    cancellation: { workflows: [] },
    externalActions: [],
    services: [],
    dependencies: [],
    databases: [],
    ownedData: ownsPollHistory ? [{ resource: 'transport.poll-history' }] : []
  };
}

function removalState(input: {
  purgeData: boolean;
  requiresOwnedDataAcks: boolean;
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    generation: 'generation-1',
    requestedAt: new Date().toISOString(),
    purgeData: input.purgeData,
    requiresOwnedDataAcks: input.requiresOwnedDataAcks,
    force: false,
    disabledPlugins: ['official.removing'],
    accountIds: ['account-a'],
    consumers: [],
    cleanup: { state: 'pending' },
    abandonedConsumers: [],
    target: { revision: 2, fingerprint: 'target-2' }
  };
}
