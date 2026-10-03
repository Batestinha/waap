import type {
  TransportAdapter,
  TransportEventHandlers,
  TransportProviderRuntimeId
} from '../../platform/transport/transportTypes';

export function linkerTargetIsReady(
  targetProviderId: string | undefined,
  readyProviderId: string | undefined
): boolean {
  return !targetProviderId || targetProviderId === readyProviderId;
}

export async function startSessionLinkerTransport(input: {
  transport: TransportAdapter;
  handlers: TransportEventHandlers;
  mode: 'link' | 'unlink';
  targetProviderId?: TransportProviderRuntimeId | undefined;
  primaryProviderId: TransportProviderRuntimeId;
}): Promise<void> {
  await input.transport.start(input.handlers);
  if (
    input.mode !== 'link' ||
    !input.targetProviderId ||
    input.targetProviderId === input.primaryProviderId
  ) {
    return;
  }
  if (!input.transport.requestProviderQrCode) {
    throw new Error('Current transport does not support provider-specific QR setup.');
  }
  await input.transport.requestProviderQrCode(input.targetProviderId);
}

export async function waitForSessionLinkerProviderCommand(input: {
  transport: TransportAdapter;
  transportStart: Promise<void>;
  providerId: TransportProviderRuntimeId;
  timeoutMs?: number | undefined;
  pollIntervalMs?: number | undefined;
}): Promise<void> {
  const timeoutMs = Math.max(1, input.timeoutMs ?? 30_000);
  const pollIntervalMs = Math.max(1, input.pollIntervalMs ?? 100);
  const deadline = Date.now() + timeoutMs;
  const startup = input.transportStart.then(
    () => ({ status: 'completed' as const }),
    (error: unknown) => ({ status: 'failed' as const, error })
  );

  while (Date.now() < deadline) {
    const snapshot = await input.transport.getTransportStatus?.().catch(() => undefined);
    const provider = snapshot?.components.find((component) => component.providerId === input.providerId);
    if (provider?.connected || provider?.ready || provider?.state === 'starting') {
      return;
    }
    const outcome = await Promise.race([
      startup,
      sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()))).then(() => ({ status: 'waiting' as const }))
    ]);
    if (outcome.status === 'failed') {
      throw outcome.error;
    }
    if (outcome.status === 'completed') {
      return;
    }
  }
  throw new Error(`Timed out waiting for ${input.providerId} provider setup before requesting a pairing code.`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
