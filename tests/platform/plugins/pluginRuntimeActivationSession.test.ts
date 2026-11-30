import {
  PluginRuntimeActivationState,
  PluginRuntimeConsumerKind,
  type PluginRuntimeRevision
} from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  PluginRuntimeActivationSession,
  createPluginRuntimeActivationRequester,
  fingerprintEffectivePluginRuntime,
  loadInstalledPluginRuntimeFingerprint,
  revisionRequiresRecycle
} from '../../../src/platform/pluginRuntime/runtime/pluginRuntimeActivationSession';
import { fingerprintPluginRuntimeInventory } from '../../../src/platform/pluginRuntime/runtime/pluginRuntimeRevisionService';
import { PLUGIN_MANIFESTS } from '../../../src/platform/pluginRuntime/registry';

const TEST_PLUGIN_MANIFEST = PLUGIN_MANIFESTS[0]!;

describe('PluginRuntimeActivationSession', () => {
  it('captures one target revision and reports the immutable graph active', async () => {
    const desired = revision({ revision: 4, desiredFingerprint: 'desired-4' });
    const service = {
      ensure: vi.fn(async () => ({
        desired,
        revisionChanged: false,
        scheduleChanged: false,
        coalesced: true
      })),
      markLoading: vi.fn(async () => ({})),
      markActive: vi.fn(async () => ({}))
    };
    const db = installationDb([]);
    const session = await PluginRuntimeActivationSession.begin({
      db: db as never,
      consumerKey: 'account-runtime:binding-1',
      consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME,
      runtimeBindingId: 'binding-1',
      whatsAppAccountId: 'account-1',
      processInstanceId: 'process-1',
      logger: { info: vi.fn(), warn: vi.fn() },
      service: service as never
    });

    await session.markActive([TEST_PLUGIN_MANIFEST]);

    expect(service.markLoading).toHaveBeenCalledWith(expect.objectContaining({
      target: { revision: 4, desiredFingerprint: 'desired-4' },
      processInstanceId: 'process-1'
    }));
    expect(service.markActive).toHaveBeenCalledWith({
      consumerKey: 'account-runtime:binding-1',
      processInstanceId: 'process-1',
      loadedRevision: 4,
      loadedFingerprint: 'desired-4',
      effectiveFingerprint: fingerprintEffectivePluginRuntime([TEST_PLUGIN_MANIFEST])
    });
    expect(session.snapshot()).toEqual(expect.objectContaining({
      state: PluginRuntimeActivationState.ACTIVE,
      targetRevision: 4,
      loadedRevision: 4,
      desiredRevision: 4,
      activationPending: false
    }));
  });

  it('turns a structural mutation into a delayed durable desired revision', async () => {
    const desired = revision({
      revision: 8,
      desiredFingerprint: 'desired-8',
      activateAfter: new Date('2026-08-06T10:00:05.000Z')
    });
    const service = {
      requestChange: vi.fn(async () => ({
        desired,
        revisionChanged: true,
        scheduleChanged: true,
        coalesced: false
      }))
    };
    const requester = createPluginRuntimeActivationRequester({
      db: installationDb([]) as never,
      service: service as never,
      graceMs: 5_000,
      now: () => new Date('2026-08-06T10:00:00.000Z')
    });

    await expect(requester({
      reason: 'plugin.reload',
      pluginIds: ['vendor.one'],
      requestedBy: 'identity-1',
      force: true
    })).resolves.toEqual({
      desiredRevision: 8,
      activateAfter: desired.activateAfter,
      revisionChanged: true,
      coalesced: false
    });
    expect(service.requestChange).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'plugin.reload',
      requestedBy: 'identity-1',
      activateAfter: new Date('2026-08-06T10:00:05.000Z'),
      force: true,
      changeMetadata: { pluginIds: ['vendor.one'], force: true }
    }));
  });

  it('requests one graceful recycle after the desired revision becomes eligible', async () => {
    const loaded = revision({ revision: 2, desiredFingerprint: 'loaded-2' });
    const desired = revision({
      revision: 3,
      desiredFingerprint: 'desired-3',
      activateAfter: new Date('2026-08-06T09:59:59.000Z')
    });
    const service = {
      ensure: vi.fn(async () => ({
        desired: loaded,
        revisionChanged: false,
        scheduleChanged: false,
        coalesced: true
      })),
      markLoading: vi.fn(async () => ({})),
      current: vi.fn(async () => desired),
      heartbeat: vi.fn(async () => ({}))
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const session = await PluginRuntimeActivationSession.begin({
      db: installationDb([]) as never,
      consumerKey: 'account-runtime:binding-1',
      consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME,
      runtimeBindingId: 'binding-1',
      processInstanceId: 'process-1',
      logger,
      service: service as never
    });
    const recycle = vi.fn(async () => undefined);

    session.startMonitor(recycle, { pollIntervalMs: 60_000 });
    await vi.waitFor(() => expect(recycle).toHaveBeenCalledWith(desired));
    session.stopMonitor();

    expect(recycle).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
      loadedRevision: 2,
      desiredRevision: 3
    }), expect.stringContaining('graceful process recycle'));
    expect(session.snapshot().activationPending).toBe(true);
  });

  it('records the planned recycle on its own process before asking to exit', async () => {
    const loaded = revision({ revision: 259, desiredFingerprint: 'loaded-259' });
    const desired = revision({ revision: 260, desiredFingerprint: 'desired-260', activateAfter: new Date('2026-08-06T09:59:59.000Z') });
    const order: string[] = [];
    const service = {
      ensure: vi.fn(async () => ({ desired: loaded, revisionChanged: false, scheduleChanged: false, coalesced: true })),
      markLoading: vi.fn(async () => ({})),
      current: vi.fn(async () => desired),
      heartbeat: vi.fn(async () => ({})),
      markRecycleRequested: vi.fn(async () => { order.push('announce'); })
    };
    const session = await PluginRuntimeActivationSession.begin({
      db: installationDb([]) as never,
      consumerKey: 'account-runtime:binding-1',
      consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME,
      runtimeBindingId: 'binding-1',
      processInstanceId: 'process-1',
      logger: { info: vi.fn(), warn: vi.fn() },
      service: service as never
    });
    const recycle = vi.fn(async () => { order.push('recycle'); });

    session.startMonitor(recycle, { pollIntervalMs: 60_000 });
    await vi.waitFor(() => expect(recycle).toHaveBeenCalledOnce());
    session.stopMonitor();

    expect(service.markRecycleRequested).toHaveBeenCalledWith({
      consumerKey: 'account-runtime:binding-1',
      processInstanceId: 'process-1',
      fromRevision: 259,
      toRevision: 260
    });
    expect(order).toEqual(['announce', 'recycle']);
  });

  it('still recycles when the planned-recycle record cannot be written', async () => {
    const loaded = revision({ revision: 2, desiredFingerprint: 'loaded-2' });
    const desired = revision({ revision: 3, desiredFingerprint: 'desired-3', activateAfter: new Date('2026-08-06T09:59:59.000Z') });
    const service = {
      ensure: vi.fn(async () => ({ desired: loaded, revisionChanged: false, scheduleChanged: false, coalesced: true })),
      markLoading: vi.fn(async () => ({})),
      current: vi.fn(async () => desired),
      heartbeat: vi.fn(async () => ({})),
      markRecycleRequested: vi.fn(async () => { throw new Error('column "recycleRevision" does not exist'); })
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const session = await PluginRuntimeActivationSession.begin({
      db: installationDb([]) as never,
      consumerKey: 'account-runtime:binding-1',
      consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME,
      runtimeBindingId: 'binding-1',
      processInstanceId: 'process-1',
      logger,
      service: service as never
    });
    const recycle = vi.fn(async () => undefined);

    session.startMonitor(recycle, { pollIntervalMs: 60_000 });
    await vi.waitFor(() => expect(recycle).toHaveBeenCalledWith(desired));
    session.stopMonitor();

    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ consumerKey: 'account-runtime:binding-1' }),
      expect.stringContaining('report the exit as unexpected'));
  });

  it('does not announce a recycle that does not move to a newer revision', async () => {
    const loaded = revision({ revision: 5, desiredFingerprint: 'loaded-5' });
    const desired = revision({ revision: 5, desiredFingerprint: 'changed-5', activateAfter: new Date('2026-08-06T09:59:59.000Z') });
    const service = {
      ensure: vi.fn(async () => ({ desired: loaded, revisionChanged: false, scheduleChanged: false, coalesced: true })),
      markLoading: vi.fn(async () => ({})),
      current: vi.fn(async () => desired),
      heartbeat: vi.fn(async () => ({})),
      markRecycleRequested: vi.fn(async () => undefined)
    };
    const session = await PluginRuntimeActivationSession.begin({
      db: installationDb([]) as never,
      consumerKey: 'account-runtime:binding-1',
      consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME,
      runtimeBindingId: 'binding-1',
      processInstanceId: 'process-1',
      logger: { info: vi.fn(), warn: vi.fn() },
      service: service as never
    });
    const recycle = vi.fn(async () => undefined);

    session.startMonitor(recycle, { pollIntervalMs: 60_000 });
    await vi.waitFor(() => expect(recycle).toHaveBeenCalledOnce());
    session.stopMonitor();

    expect(service.markRecycleRequested).not.toHaveBeenCalled();
  });
});

describe('plugin runtime inventory fingerprints', () => {
  it('loads the complete durable installed inventory through the shared fingerprint helper', async () => {
    const newest = installation({ id: 'new', pluginId: 'vendor.one', version: '2.0.0' });
    const older = installation({ id: 'old', pluginId: 'vendor.one', version: '1.0.0' });
    const second = installation({ id: 'second', pluginId: 'vendor.two', version: '1.0.0' });

    await expect(loadInstalledPluginRuntimeFingerprint(installationDb([newest, older, second]) as never))
      .resolves.toBe(fingerprintPluginRuntimeInventory([
        inventoryIdentity(newest),
        inventoryIdentity(older),
        inventoryIdentity(second)
      ]));
  });

  it('requires a recycle when either revision or immutable inventory differs', () => {
    expect(revisionRequiresRecycle(
      { revision: 2, desiredFingerprint: 'same' },
      { revision: 2, desiredFingerprint: 'same' }
    )).toBe(false);
    expect(revisionRequiresRecycle(
      { revision: 2, desiredFingerprint: 'same' },
      { revision: 3, desiredFingerprint: 'same' }
    )).toBe(true);
    expect(revisionRequiresRecycle(
      { revision: 2, desiredFingerprint: 'old' },
      { revision: 2, desiredFingerprint: 'new' }
    )).toBe(true);
  });
});

function installationDb(rows: ReturnType<typeof installation>[]) {
  return {
    pluginInstallation: {
      findMany: vi.fn(async () => rows)
    }
  };
}

function installation(overrides: Partial<{
  id: string;
  pluginId: string;
  version: string;
  checksumSha256: string | null;
  status: 'INSTALLED';
  sourceKind: 'ARCHIVE';
  trustLevel: 'VERIFIED';
}> = {}) {
  return {
    id: 'installation-1',
    pluginId: 'vendor.plugin',
    version: '1.0.0',
    checksumSha256: 'abc123',
    status: 'INSTALLED' as const,
    sourceKind: 'ARCHIVE' as const,
    trustLevel: 'VERIFIED' as const,
    ...overrides
  };
}

function inventoryIdentity(row: ReturnType<typeof installation>) {
  return {
    pluginId: row.pluginId,
    version: row.version,
    sourceIdentity: row.id,
    ...(row.checksumSha256 ? { checksumSha256: row.checksumSha256 } : {}),
    sourceKind: row.sourceKind,
    trustLevel: row.trustLevel,
    loadable: true
  };
}

function revision(overrides: Partial<PluginRuntimeRevision> = {}): PluginRuntimeRevision {
  return {
    id: 'global',
    revision: 1,
    desiredFingerprint: fingerprintPluginRuntimeInventory([]),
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
