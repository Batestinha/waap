import {
  PluginInstallationStatus,
  PluginSourceKind,
  PluginTrustLevel,
  PluginRuntimeActivationState,
  PluginRuntimeConsumerKind,
  type PluginRuntimeActivation,
  type PluginRuntimeRevision
} from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_PLUGIN_RUNTIME_REVISION_ID,
  PluginRuntimeActivationOwnershipError,
  PluginRuntimeRevisionService,
  accountRuntimePluginConsumerKey,
  fingerprintInstalledPluginRuntimeInventory,
  fingerprintPluginRuntimeInventory,
  standaloneWorkerPluginConsumerKey
} from '../../../src/platform/pluginRuntime/runtime/pluginRuntimeRevisionService';

describe('PluginRuntimeRevisionService', () => {
  it('initializes the singleton desired revision under an advisory transaction lock', async () => {
    const now = new Date('2026-08-06T10:00:00.000Z');
    const activateAfter = new Date('2026-08-06T10:00:05.000Z');
    const created = revision({ activateAfter });
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      pluginRuntimeRevision: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async () => created)
      }
    };
    const db = transactionDb(tx);
    const service = new PluginRuntimeRevisionService(db as never, () => now);

    const result = await service.ensure({
      desiredFingerprint: 'fingerprint-1',
      reason: 'runtime startup',
      changeMetadata: { source: 'test' },
      activateAfter
    });

    expect(result).toEqual({
      desired: created,
      revisionChanged: true,
      scheduleChanged: true,
      coalesced: false
    });
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(tx.pluginRuntimeRevision.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID,
        revision: 1,
        desiredFingerprint: 'fingerprint-1',
        reason: 'runtime startup',
        requestedAt: now,
        activateAfter
      })
    });
  });

  it('coalesces an identical inventory and extends, but never shortens, its activation grace period', async () => {
    const now = new Date('2026-08-06T10:00:01.000Z');
    const current = revision({
      revision: 7,
      activateAfter: new Date('2026-08-06T10:00:05.000Z')
    });
    const extended = revision({
      revision: 7,
      reason: 'second request',
      requestedAt: now,
      activateAfter: new Date('2026-08-06T10:00:10.000Z')
    });
    const update = vi.fn(async () => extended);
    const tx = revisionTransaction(current, update);
    const service = new PluginRuntimeRevisionService(transactionDb(tx) as never, () => now);

    const result = await service.requestChange({
      desiredFingerprint: current.desiredFingerprint,
      reason: 'second request',
      activateAfter: extended.activateAfter
    });

    expect(result).toEqual({
      desired: extended,
      revisionChanged: false,
      scheduleChanged: true,
      coalesced: true
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID },
      data: expect.objectContaining({
        activateAfter: extended.activateAfter,
        reason: 'second request'
      })
    });
    update.mockClear();
    const noChange = await service.requestChange({
      desiredFingerprint: current.desiredFingerprint,
      reason: 'shorter request',
      activateAfter: new Date('2026-08-06T10:00:02.000Z')
    });
    expect(noChange).toEqual({
      desired: current,
      revisionChanged: false,
      scheduleChanged: false,
      coalesced: true
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('reconciles a mismatched startup inventory through ensure instead of preserving stale desired state', async () => {
    const now = new Date('2026-08-06T10:00:01.000Z');
    const current = revision({ revision: 2, desiredFingerprint: 'old-fingerprint' });
    const reconciled = revision({
      revision: 3,
      desiredFingerprint: 'new-fingerprint',
      requestedAt: now,
      activateAfter: now
    });
    const update = vi.fn(async () => reconciled);
    const service = new PluginRuntimeRevisionService(
      transactionDb(revisionTransaction(current, update)) as never,
      () => now
    );

    const result = await service.ensure({
      desiredFingerprint: 'new-fingerprint',
      reason: 'startup inventory reconciliation'
    });

    expect(result.revisionChanged).toBe(true);
    expect(result.coalesced).toBe(false);
    expect(update).toHaveBeenCalledWith({
      where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID },
      data: expect.objectContaining({
        revision: { increment: 1 },
        desiredFingerprint: 'new-fingerprint',
        reason: 'startup inventory reconciliation'
      })
    });
  });

  it('increments the authoritative revision for changed inventory and preserves an existing grace deadline', async () => {
    const now = new Date('2026-08-06T10:00:01.000Z');
    const current = revision({
      revision: 4,
      activateAfter: new Date('2026-08-06T10:00:09.000Z')
    });
    const updated = revision({
      revision: 5,
      desiredFingerprint: 'fingerprint-2',
      activateAfter: current.activateAfter
    });
    const update = vi.fn(async () => updated);
    const service = new PluginRuntimeRevisionService(
      transactionDb(revisionTransaction(current, update)) as never,
      () => now
    );

    const result = await service.requestChange({
      desiredFingerprint: 'fingerprint-2',
      reason: 'plugin updated',
      activateAfter: new Date('2026-08-06T10:00:03.000Z')
    });

    expect(result.revisionChanged).toBe(true);
    expect(result.coalesced).toBe(false);
    expect(update).toHaveBeenCalledWith({
      where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID },
      data: expect.objectContaining({
        revision: { increment: 1 },
        desiredFingerprint: 'fingerprint-2',
        activateAfter: current.activateAfter
      })
    });
  });

  it('records loading and active process ownership without confusing desired and effective fingerprints', async () => {
    const now = new Date('2026-08-06T10:00:00.000Z');
    const desired = revision({ revision: 3 });
    const loading = activation({
      targetRevision: desired.revision,
      targetFingerprint: desired.desiredFingerprint,
      state: PluginRuntimeActivationState.LOADING
    });
    const active = activation({
      targetRevision: desired.revision,
      targetFingerprint: desired.desiredFingerprint,
      loadedRevision: desired.revision,
      loadedFingerprint: desired.desiredFingerprint,
      effectiveFingerprint: 'policy-filtered-fingerprint',
      state: PluginRuntimeActivationState.ACTIVE,
      activatedAt: now
    });
    const delegates = {
      pluginRuntimeRevision: { findUnique: vi.fn(async () => desired) },
      pluginRuntimeActivation: {
        upsert: vi.fn(async () => loading),
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUnique: vi.fn(async () => active)
      },
      pluginRuntimeDrainAck: {
        upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => create),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data)
      }
    };
    const service = new PluginRuntimeRevisionService({
      ...delegates,
      $transaction: vi.fn(async (operation: (client: typeof delegates) => Promise<unknown>) => operation(delegates))
    } as never, () => now);

    await service.markLoading({
      consumerKey: 'account-runtime:binding-1',
      consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME,
      processInstanceId: 'process-1',
      runtimeBindingId: 'binding-1',
      whatsAppAccountId: 'account-1'
    });
    expect(delegates.pluginRuntimeActivation.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        targetRevision: 3,
        loadedRevision: null,
        loadedFingerprint: null,
        effectiveFingerprint: null,
        state: PluginRuntimeActivationState.LOADING
      })
    }));

    const result = await service.markActive({
      consumerKey: 'account-runtime:binding-1',
      processInstanceId: 'process-1',
      loadedRevision: 3,
      loadedFingerprint: desired.desiredFingerprint,
      effectiveFingerprint: 'policy-filtered-fingerprint'
    });
    expect(result).toBe(active);
    expect(delegates.pluginRuntimeActivation.updateMany).toHaveBeenCalledWith({
      where: {
        consumerKey: 'account-runtime:binding-1',
        processInstanceId: 'process-1',
        targetRevision: 3,
        targetFingerprint: desired.desiredFingerprint
      },
      data: expect.objectContaining({
        loadedRevision: 3,
        loadedFingerprint: desired.desiredFingerprint,
        effectiveFingerprint: 'policy-filtered-fingerprint',
        state: PluginRuntimeActivationState.ACTIVE
      })
    });
  });

  it('rejects status writes from a process that no longer owns the consumer activation', async () => {
    const service = new PluginRuntimeRevisionService({
      pluginRuntimeActivation: {
        updateMany: vi.fn(async () => ({ count: 0 }))
      }
    } as never);

    await expect(service.markFailed({
      consumerKey: 'standalone-worker:binding-1',
      processInstanceId: 'old-process',
      error: 'load failed'
    })).rejects.toBeInstanceOf(PluginRuntimeActivationOwnershipError);
  });

  it('keeps exact old-process drain acknowledgements after a replacement owns the activation row', async () => {
    const now = new Date('2026-08-06T10:00:10.000Z');
    const replacement = activation({
      processInstanceId: 'replacement-process',
      state: PluginRuntimeActivationState.ACTIVE
    });
    let drainAck: Record<string, unknown> | undefined = {
      consumerKey: replacement.consumerKey,
      consumerKind: replacement.consumerKind,
      runtimeBindingId: replacement.runtimeBindingId,
      whatsAppAccountId: replacement.whatsAppAccountId,
      processInstanceId: 'old-process',
      startedAt: new Date('2026-08-06T10:00:00.000Z'),
      heartbeatAt: new Date('2026-08-06T10:00:00.000Z'),
      drainingAt: null,
      stoppedAt: null
    };
    const db = transactionalDrainDb({
      activation: replacement,
      get drainAck() { return drainAck; },
      set drainAck(value) { drainAck = value; }
    });
    const service = new PluginRuntimeRevisionService(db as never, () => now);

    await expect(service.markDraining({
      consumerKey: replacement.consumerKey,
      consumerKind: replacement.consumerKind,
      processInstanceId: 'old-process',
      runtimeBindingId: replacement.runtimeBindingId ?? undefined,
      whatsAppAccountId: replacement.whatsAppAccountId ?? undefined
    })).resolves.toBeUndefined();
    await expect(service.markStopped(replacement.consumerKey, 'old-process')).resolves.toBeUndefined();

    expect(drainAck).toEqual(expect.objectContaining({
      consumerKey: replacement.consumerKey,
      processInstanceId: 'old-process',
      drainingAt: now,
      stoppedAt: now
    }));
    expect(replacement).toEqual(expect.objectContaining({
      processInstanceId: 'replacement-process',
      state: PluginRuntimeActivationState.ACTIVE
    }));
  });

  it('does not commit a process drain acknowledgement when its transaction fails', async () => {
    const now = new Date('2026-08-06T10:00:10.000Z');
    const replacement = activation({ processInstanceId: 'replacement-process' });
    let drainAck: Record<string, unknown> | undefined = {
      consumerKey: replacement.consumerKey,
      processInstanceId: 'old-process',
      drainingAt: new Date('2026-08-06T10:00:05.000Z'),
      stoppedAt: null
    };
    const db = transactionalDrainDb({
      activation: replacement,
      get drainAck() { return drainAck; },
      set drainAck(value) { drainAck = value; },
      failActivationUpdate: true
    });
    const service = new PluginRuntimeRevisionService(db as never, () => now);

    await expect(service.markStopped(replacement.consumerKey, 'old-process'))
      .rejects.toThrow('activation write failed');
    expect(drainAck?.stoppedAt).toBeNull();
  });

  it('records a planned recycle only on the announcing process acknowledgement', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const service = new PluginRuntimeRevisionService({ pluginRuntimeDrainAck: { updateMany } } as never,
      () => new Date('2026-11-30T04:41:46.000Z'));

    await service.markRecycleRequested({ consumerKey: 'account-runtime:binding-1', processInstanceId: 'process-1', fromRevision: 259, toRevision: 260 });

    expect(updateMany).toHaveBeenCalledWith({
      where: { consumerKey: 'account-runtime:binding-1', processInstanceId: 'process-1' },
      data: { recycleFromRevision: 259, recycleRevision: 260, recycleRequestedAt: new Date('2026-11-30T04:41:46.000Z') }
    });
    await expect(service.markRecycleRequested({ consumerKey: 'account-runtime:binding-1', processInstanceId: 'process-1', fromRevision: 260, toRevision: 260 }))
      .rejects.toThrow('newer revision');
    expect(updateMany).toHaveBeenCalledOnce();
  });

  it('does not expose lagging consumers to a supervisor until activateAfter', async () => {
    const desired = revision({ activateAfter: new Date('2026-08-06T10:00:10.000Z') });
    const findMany = vi.fn(async () => [activation()]);
    const service = new PluginRuntimeRevisionService({
      pluginRuntimeRevision: { findUnique: vi.fn(async () => desired) },
      pluginRuntimeActivation: { findMany }
    } as never, () => new Date('2026-08-06T10:00:05.000Z'));

    await expect(service.listLagging()).resolves.toEqual([]);
    expect(findMany).not.toHaveBeenCalled();

    await service.listLagging({ includeBeforeActivateAfter: true });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          { loadedRevision: { not: desired.revision } },
          { loadedFingerprint: { not: desired.desiredFingerprint } }
        ])
      })
    }));
  });
});

describe('plugin runtime inventory identities', () => {
  it('produces stable fingerprints independent of input order and changes for a new immutable source', () => {
    const first = {
      pluginId: 'vendor.first',
      version: '1.0.0',
      sourceIdentity: 'installation-1',
      checksumSha256: 'ABC123',
      sourceKind: 'ARCHIVE',
      trustLevel: 'VERIFIED',
      loadable: true
    };
    const second = {
      pluginId: 'vendor.second',
      version: '2.0.0',
      sourceIdentity: 'installation-2',
      sourceKind: 'ARCHIVE',
      trustLevel: 'UNSAFE',
      loadable: false
    };

    expect(fingerprintPluginRuntimeInventory([first, second]))
      .toBe(fingerprintPluginRuntimeInventory([second, first]));
    expect(fingerprintPluginRuntimeInventory([first, second])).not.toBe(
      fingerprintPluginRuntimeInventory([{ ...first, sourceIdentity: 'installation-3' }, second])
    );
    expect(accountRuntimePluginConsumerKey(' binding-1 ')).toBe('account-runtime:binding-1');
    expect(standaloneWorkerPluginConsumerKey(' binding-1 ')).toBe('standalone-worker:binding-1');
  });

  it('fingerprints only active installations and includes trust changes in the global identity', () => {
    const installed = {
      id: 'installation-1',
      pluginId: 'vendor.first',
      version: '1.0.0',
      status: PluginInstallationStatus.INSTALLED,
      checksumSha256: 'abc123',
      sourceKind: PluginSourceKind.ARCHIVE,
      trustLevel: PluginTrustLevel.VERIFIED
    };
    const removed = {
      ...installed,
      id: 'installation-removed',
      status: PluginInstallationStatus.REMOVED
    };

    expect(fingerprintInstalledPluginRuntimeInventory([installed, removed]))
      .toBe(fingerprintInstalledPluginRuntimeInventory([installed]));
    expect(fingerprintInstalledPluginRuntimeInventory([installed])).not.toBe(
      fingerprintInstalledPluginRuntimeInventory([{ ...installed, trustLevel: PluginTrustLevel.UNSAFE }])
    );
  });
});

function transactionDb(tx: object) {
  return {
    $transaction: vi.fn(async (operation: (client: object) => Promise<unknown>) => operation(tx))
  };
}

function transactionalDrainDb(state: {
  activation: PluginRuntimeActivation;
  drainAck: Record<string, unknown> | undefined;
  failActivationUpdate?: boolean | undefined;
}) {
  return {
    $transaction: vi.fn(async (operation: (client: object) => Promise<unknown>) => {
      const stagedActivation = { ...state.activation };
      let stagedAck = state.drainAck ? { ...state.drainAck } : undefined;
      const tx = {
        pluginRuntimeDrainAck: {
          upsert: vi.fn(async ({ create, update }: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
            stagedAck = stagedAck ? { ...stagedAck, ...update } : { ...create };
            return stagedAck;
          }),
          update: vi.fn(async ({ where, data }: {
            where: { consumerKey_processInstanceId: { consumerKey: string; processInstanceId: string } };
            data: Record<string, unknown>;
          }) => {
            const key = where.consumerKey_processInstanceId;
            if (!stagedAck || stagedAck.consumerKey !== key.consumerKey || stagedAck.processInstanceId !== key.processInstanceId) {
              throw new Error('missing durable DRAINING record');
            }
            stagedAck = { ...stagedAck, ...data };
            return stagedAck;
          })
        },
        pluginRuntimeActivation: {
          updateMany: vi.fn(async ({ where, data }: {
            where: { consumerKey: string; processInstanceId: string };
            data: Partial<PluginRuntimeActivation>;
          }) => {
            if (state.failActivationUpdate) {
              throw new Error('activation write failed');
            }
            if (
              stagedActivation.consumerKey !== where.consumerKey
              || stagedActivation.processInstanceId !== where.processInstanceId
            ) {
              return { count: 0 };
            }
            Object.assign(stagedActivation, data);
            return { count: 1 };
          })
        }
      };
      const result = await operation(tx);
      Object.assign(state.activation, stagedActivation);
      state.drainAck = stagedAck;
      return result;
    })
  };
}

function revisionTransaction(current: PluginRuntimeRevision, update: ReturnType<typeof vi.fn>) {
  return {
    $executeRaw: vi.fn(async () => 1),
    pluginRuntimeRevision: {
      findUnique: vi.fn(async () => current),
      update
    }
  };
}

function revision(overrides: Partial<PluginRuntimeRevision> = {}): PluginRuntimeRevision {
  return {
    id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID,
    revision: 1,
    desiredFingerprint: 'fingerprint-1',
    reason: 'test',
    changeMetadataJson: {},
    requestedBy: null,
    requestedAt: new Date('2026-08-06T10:00:00.000Z'),
    activateAfter: new Date('2026-08-06T10:00:00.000Z'),
    createdAt: new Date('2026-08-06T10:00:00.000Z'),
    updatedAt: new Date('2026-08-06T10:00:00.000Z'),
    ...overrides
  };
}

function activation(overrides: Partial<PluginRuntimeActivation> = {}): PluginRuntimeActivation {
  return {
    consumerKey: 'account-runtime:binding-1',
    consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME,
    runtimeBindingId: 'binding-1',
    whatsAppAccountId: 'account-1',
    processInstanceId: 'process-1',
    targetRevision: 1,
    targetFingerprint: 'fingerprint-1',
    loadedRevision: null,
    loadedFingerprint: null,
    effectiveFingerprint: null,
    state: PluginRuntimeActivationState.LOADING,
    startedAt: new Date('2026-08-06T10:00:00.000Z'),
    heartbeatAt: new Date('2026-08-06T10:00:00.000Z'),
    activatedAt: null,
    failedAt: null,
    stoppedAt: null,
    lastError: null,
    createdAt: new Date('2026-08-06T10:00:00.000Z'),
    updatedAt: new Date('2026-08-06T10:00:00.000Z'),
    ...overrides
  };
}
