import { describe, expect, it, vi } from 'vitest';
import { defaultRuntimeStatus } from '../src/runtime/accountRuntime/httpServer';
import {
  appStateRecoveryFromStatus,
  createSingleFlightRuntimeReadinessReconciler,
  runtimeReadinessIdentityIsCurrent,
  runtimeStatusSnapshot
} from '../src/runtime/accountRuntime/runtimeStatusSnapshot';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import type { PluginRuntimeActivationSnapshot } from '../src/platform/pluginRuntime/runtime/pluginRuntimeActivationSession';
import type { TransportStatusSnapshot } from '../src/platform/transport/transportTypes';

describe('account runtime status snapshot', () => {
  it('does not wait for provider refresh or readiness reconciliation', async () => {
    const never = new Promise<never>(() => undefined);
    const transportStatus: TransportStatusSnapshot = {
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      fallbackActive: false,
      components: [{
        providerId: 'whatsmeow',
        role: 'primary',
        ready: true,
        connected: true,
        state: 'ready'
      }]
    };
    const refreshPrimaryProvider = vi.fn(async () => never);
    const reconcileReadiness = vi.fn(async () => never);
    const onBackgroundError = vi.fn();
    const current = defaultRuntimeStatus({
      WA_PRIMARY_TRANSPORT_PROVIDER: 'whatsmeow',
      WHATSAPP_SESSION_ID: 'session-a',
      RUNTIME_BINDING_ID: 'runtime-a',
      WHATSAPP_ACCOUNT_ID: 'account-a'
    } as AppConfig);

    const result = await runtimeStatusSnapshot({
      current,
      pluginRuntime: {
        consumerKey: 'account-runtime:runtime-a',
        processInstanceId: 'process-a',
        state: 'ACTIVE',
        targetRevision: 1,
        loadedRevision: 1,
        desiredRevision: 1,
        activationPending: false,
        requestedAt: '2026-09-02T00:00:00.000Z',
        activateAfter: '2026-09-02T00:00:00.000Z',
        reason: 'test',
        effectiveFingerprint: 'fingerprint-a',
        loadedPlugins: [],
        skippedPlugins: [],
        lastError: null
      },
      refreshPrimaryProvider,
      getTransportStatus: async () => transportStatus,
      reconcileReadiness,
      onBackgroundError
    });

    expect(result.transport).toBe(transportStatus);
    expect(result.pluginRuntime?.state).toBe('ACTIVE');
    expect(refreshPrimaryProvider).toHaveBeenCalledOnce();
    expect(reconcileReadiness).toHaveBeenCalledWith(transportStatus);
    expect(onBackgroundError).not.toHaveBeenCalled();
  });

  it('reports app state repairs waiting on the phone and hides the field when the lookup fails', async () => {
    const base = {
      current: defaultRuntimeStatus({ WA_PRIMARY_TRANSPORT_PROVIDER: 'whatsmeow', WHATSAPP_SESSION_ID: 's', RUNTIME_BINDING_ID: 'r', WHATSAPP_ACCOUNT_ID: 'a' } as AppConfig),
      pluginRuntime: { consumerKey: 'k', processInstanceId: 'p', state: 'ACTIVE', targetRevision: 1, loadedRevision: 1, desiredRevision: 1, activationPending: false,
        requestedAt: '2026-09-02T00:00:00.000Z', activateAfter: '2026-09-02T00:00:00.000Z', reason: 'test', effectiveFingerprint: null, loadedPlugins: [], skippedPlugins: [], lastError: null } as PluginRuntimeActivationSnapshot,
      refreshPrimaryProvider: async () => undefined,
      getTransportStatus: async () => ({ mode: 'hybrid', activeProviderId: 'whatsmeow', fallbackActive: false, components: [] } as TransportStatusSnapshot),
      reconcileReadiness: async () => undefined,
      onBackgroundError: vi.fn()
    };
    const pending = { collection: 'regular_low', requestedAt: '2026-11-03T17:00:00.000Z', completedAt: null, error: null, pending: true };
    const withRecovery = await runtimeStatusSnapshot({ ...base, getAppStateRecovery: async () => [pending] });
    expect(withRecovery.appStateRecovery).toEqual([pending]);
    const failing = await runtimeStatusSnapshot({ ...base, getAppStateRecovery: async () => { throw new Error('daemon not ready'); } });
    expect(failing.appStateRecovery).toBeUndefined();
    const nothing = await runtimeStatusSnapshot({ ...base, getAppStateRecovery: async () => [] });
    expect('appStateRecovery' in nothing).toBe(false);
    expect(base.onBackgroundError).not.toHaveBeenCalled();
  });

  it('derives the pending repair from the transport collection status', () => {
    expect(appStateRecoveryFromStatus({ collection: 'regular_low', version: 60, hasHash: true })).toBeUndefined();
    expect(appStateRecoveryFromStatus({ collection: 'regular_low', version: 58, hasHash: true,
      recoveryRequestedAt: '2026-11-03T17:00:00.000Z', recoveryRequestId: 'req-1' })).toEqual({
      collection: 'regular_low', requestedAt: '2026-11-03T17:00:00.000Z', completedAt: null, error: null, pending: true });
    expect(appStateRecoveryFromStatus({ collection: 'regular_low', version: 60, hasHash: true,
      recoveryRequestedAt: '2026-11-03T17:00:00.000Z', recoveryCompletedAt: '2026-11-03T17:24:00.000Z', recoveryVersion: 60 })).toMatchObject({ pending: false, completedAt: '2026-11-03T17:24:00.000Z' });
    // A repair requested after the last completed one is pending again.
    expect(appStateRecoveryFromStatus({ collection: 'regular_low', version: 60, hasHash: true,
      recoveryRequestedAt: '2026-11-03T18:00:00.000Z', recoveryCompletedAt: '2026-11-03T17:24:00.000Z', recoveryError: 'send failed' })).toMatchObject({ pending: true, error: 'send failed' });
  });

  it('coalesces overlapping background readiness reconciliations', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = vi.fn(async () => gate);
    const reconcile = createSingleFlightRuntimeReadinessReconciler(work);
    const status = {} as TransportStatusSnapshot;

    const first = reconcile(status, 'first');
    const second = reconcile(status, 'second');
    await Promise.resolve();

    expect(work).toHaveBeenCalledOnce();
    expect(work).toHaveBeenCalledWith(status, 'first');

    release();
    await Promise.all([first, second]);
    await reconcile(status, 'third');

    expect(work).toHaveBeenCalledTimes(2);
    expect(work).toHaveBeenLastCalledWith(status, 'third');
  });

  it('skips stable identity work when the ready provider already matches the runtime', () => {
    expect(runtimeReadinessIdentityIsCurrent({
      whatsappReady: true,
      runtimeBotWid: '351999000101@c.us',
      currentBotIdentityId: 'identity:bot',
      providerBotWid: '351999000101@c.us'
    })).toBe(true);
    expect(runtimeReadinessIdentityIsCurrent({
      whatsappReady: true,
      runtimeBotWid: '351999000101@c.us',
      providerBotWid: '351999000101@c.us'
    })).toBe(false);
    expect(runtimeReadinessIdentityIsCurrent({
      whatsappReady: false,
      runtimeBotWid: '351999000101@c.us',
      currentBotIdentityId: 'identity:bot',
      providerBotWid: '351999000101@c.us'
    })).toBe(false);
  });
});
