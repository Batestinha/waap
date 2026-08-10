import { describe, expect, it, vi } from 'vitest';
import { reconcilePluginOwnedDataAtRuntimeStartup } from '../../../src/platform/pluginRuntime/runtime/pluginOwnedDataStartupReconciler';
import { runPluginRuntimeStartupAfterIdentityVerification } from '../../../src/platform/pluginRuntime/runtime/verifiedRuntimeStartup';
import { createPluginDb } from '../../pluginLifecycleTestUtils';

describe('verified plugin runtime startup', () => {
  it('does not run owner maintenance or persist an account ack when provider identity mismatches', async () => {
    const store = createPluginDb();
    store.pluginInstallations.push(removingOwnedDataInstallation());
    const release = vi.fn(async () => 1);
    const initializeVerifiedRuntime = vi.fn(async () => {
      await reconcilePluginOwnedDataAtRuntimeStartup({
        db: store.db,
        transport: { releasePollSendReceiptsByOwner: release } as never,
        whatsAppAccountId: 'account-a',
        consumerKey: 'account-runtime:binding-a',
        processInstanceId: 'process-a'
      });
    });

    await expect(runPluginRuntimeStartupAfterIdentityVerification({
      verifyIdentity: async () => {
        throw new Error('configured/provider identity mismatch');
      },
      initializeVerifiedRuntime
    })).rejects.toThrow('configured/provider identity mismatch');

    expect(initializeVerifiedRuntime).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(store.pluginRemovalAccountAcks).toEqual([]);
  });

  it('defers owner maintenance while the account is unpaired', async () => {
    const initializeVerifiedRuntime = vi.fn(async () => undefined);

    await expect(runPluginRuntimeStartupAfterIdentityVerification({
      verifyIdentity: async () => undefined,
      initializeVerifiedRuntime
    })).resolves.toBeUndefined();

    expect(initializeVerifiedRuntime).not.toHaveBeenCalled();
  });
});

function removingOwnedDataInstallation(): Record<string, any> {
  const now = new Date();
  return {
    id: 'installation-removing',
    pluginId: 'official.poll-assistant',
    version: '1.0.0',
    status: 'REMOVING',
    sourceKind: 'BUNDLED',
    sourceUri: null,
    installedPath: null,
    packageName: null,
    checksumSha256: null,
    signatureJson: null,
    signerKeyId: null,
    trustLevel: 'OFFICIAL',
    manifestJson: {},
    packageManifestJson: {
      schemaVersion: 1,
      pluginId: 'official.poll-assistant',
      name: 'Poll Assistant',
      description: 'Poll Assistant',
      kind: 'managed_group',
      version: '1.0.0',
      coreApiRange: '>=0.1.0',
      entrypoint: 'bundled',
      messageNamespace: 'official.poll-assistant',
      descriptionKey: 'official.poll-assistant.description',
      commands: ['/poll'],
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
      ownedData: [{ resource: 'transport.poll-history' }]
    },
    compatibilityJson: {},
    dependencyJson: [],
    dataVersion: null,
    installedAt: now,
    updatedAt: now,
    removedAt: null,
    removalStateJson: {
      schemaVersion: 1,
      generation: 'generation-1',
      requestedAt: now.toISOString(),
      purgeData: true,
      requiresOwnedDataAcks: true,
      force: false,
      disabledPlugins: ['official.poll-assistant'],
      accountIds: ['account-a'],
      consumers: [],
      cleanup: { state: 'pending' },
      abandonedConsumers: [],
      target: { revision: 2, fingerprint: 'fingerprint-2' }
    },
    lastVerifiedAt: null,
    lastError: null
  };
}
