import type {
  TransportAdapter,
  TransportProviderRuntimeId
} from '../../platform/transport/transportTypes';

/** The one WhatsApp connection the linker links: WABP runs on whatsmeow only (12-09). */
export const SESSION_LINKER_PROVIDER_ID = 'whatsmeow';

/**
 * The provider a linker request names. The console names the WhatsApp connection (SESSION_LINKER_PROVIDER_ID=whatsmeow,
 * or a message's providerId); blank means the same. Anything else is refused: there is no second provider to link.
 */
export function sessionLinkerProviderId(raw: unknown, source = 'SESSION_LINKER_PROVIDER_ID'): typeof SESSION_LINKER_PROVIDER_ID {
  const providerId = String(raw ?? '').trim();
  if (providerId && providerId !== SESSION_LINKER_PROVIDER_ID) {
    throw new Error(
      `${source}=${providerId} is not a WhatsApp connection: the linker links ${SESSION_LINKER_PROVIDER_ID} only.`
    );
  }
  return SESSION_LINKER_PROVIDER_ID;
}

/**
 * Waits until the connection is starting, so a pairing code can be requested while its start still waits for
 * authentication; fails if the start fails first.
 */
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
