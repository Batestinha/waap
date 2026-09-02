import type { PluginRuntimeActivationSnapshot } from '../../platform/pluginRuntime/runtime/pluginRuntimeActivationSession';
import type { TransportStatusSnapshot } from '../../platform/transport/transportTypes';
import type { RuntimeStatus } from './httpServer';

export type RuntimeStatusBackgroundPhase = 'primary-provider-refresh' | 'readiness-reconciliation';

export async function runtimeStatusSnapshot(input: {
  current: RuntimeStatus;
  pluginRuntime: PluginRuntimeActivationSnapshot;
  refreshPrimaryProvider(): Promise<unknown>;
  getTransportStatus(): Promise<TransportStatusSnapshot | undefined>;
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
  return {
    ...input.current,
    pluginRuntime: input.pluginRuntime,
    ...(transportStatus ? { transport: transportStatus } : {})
  };
}

function settleInBackground(
  work: Promise<unknown>,
  phase: RuntimeStatusBackgroundPhase,
  onError: (phase: RuntimeStatusBackgroundPhase, error: unknown) => void
): void {
  void work.catch((error) => onError(phase, error));
}
