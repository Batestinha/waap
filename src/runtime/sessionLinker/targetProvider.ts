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
