import type { PluginRuntimeActivationSnapshot } from '../../platform/pluginRuntime/runtime/pluginRuntimeActivationSession';
import type { TransportAppStateStatus, TransportStatusSnapshot } from '../../platform/transport/transportTypes';
import type { RuntimeAppStateRecovery, RuntimeStatus } from './httpServer';

export type RuntimeStatusBackgroundPhase = 'primary-provider-refresh' | 'readiness-reconciliation';

export function createSingleFlightRuntimeReadinessReconciler(
  reconcile: (status: TransportStatusSnapshot | undefined, source: string) => Promise<void>
): (status: TransportStatusSnapshot | undefined, source: string) => Promise<void> {
  let inFlight: Promise<void> | undefined;
  return async (status, source) => {
    if (inFlight) {
      return inFlight;
    }
    const reconciliation = Promise.resolve().then(() => reconcile(status, source));
    inFlight = reconciliation;
    try {
      await reconciliation;
    } finally {
      if (inFlight === reconciliation) {
        inFlight = undefined;
      }
    }
  };
}

export function runtimeReadinessIdentityIsCurrent(input: {
  whatsappReady: boolean;
  runtimeBotWid?: string | undefined;
  currentBotIdentityId?: string | undefined;
  providerBotWid: string;
}): boolean {
  return input.whatsappReady
    && Boolean(input.currentBotIdentityId)
    && input.runtimeBotWid === input.providerBotWid;
}

export async function runtimeStatusSnapshot(input: {
  current: RuntimeStatus;
  pluginRuntime: PluginRuntimeActivationSnapshot;
  refreshPrimaryProvider(): Promise<unknown>;
  getTransportStatus(): Promise<TransportStatusSnapshot | undefined>;
  /** App state repairs waiting on the phone; failures hide the field instead of failing the status. */
  getAppStateRecovery?: (() => Promise<RuntimeAppStateRecovery[]>) | undefined;
  reconcileReadiness(status: TransportStatusSnapshot): Promise<void>;
  onBackgroundError(phase: RuntimeStatusBackgroundPhase, error: unknown): void;
}): Promise<RuntimeStatus> {
  settleInBackground(
    input.refreshPrimaryProvider(),
    'primary-provider-refresh',
    input.onBackgroundError
  );
  const transportStatus = await input.getTransportStatus();
  if (transportStatus) {
    settleInBackground(
      input.reconcileReadiness(transportStatus),
      'readiness-reconciliation',
      input.onBackgroundError
    );
  }
  const appStateRecovery = transportStatus && input.getAppStateRecovery
    ? await input.getAppStateRecovery().catch(() => undefined)
    : undefined;
  return {
    ...input.current,
    pluginRuntime: input.pluginRuntime,
    ...(transportStatus ? { transport: transportStatus } : {}),
    ...(appStateRecovery?.length ? { appStateRecovery } : {})
  };
}

/** The collection whatsmeow writes for favourite stickers; the only one the runtime watches today. */
export const WATCHED_APP_STATE_COLLECTIONS = ['regular_low'] as const;

/** Reduces a transport collection status to the repair the console cares about, or nothing when none was requested. */
export function appStateRecoveryFromStatus(status: TransportAppStateStatus): RuntimeAppStateRecovery | undefined {
  if (!status.recoveryRequestedAt) return undefined;
  const requested = Date.parse(status.recoveryRequestedAt);
  const completed = status.recoveryCompletedAt ? Date.parse(status.recoveryCompletedAt) : Number.NaN;
  return {
    collection: status.collection,
    requestedAt: status.recoveryRequestedAt,
    completedAt: status.recoveryCompletedAt ?? null,
    error: status.recoveryError ?? null,
    pending: !(Number.isFinite(completed) && completed >= requested)
  };
}

function settleInBackground(
  work: Promise<unknown>,
  phase: RuntimeStatusBackgroundPhase,
  onError: (phase: RuntimeStatusBackgroundPhase, error: unknown) => void
): void {
  void work.catch((error) => onError(phase, error));
}
