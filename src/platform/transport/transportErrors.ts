export class TransportProviderUnavailableError extends Error {
  constructor(
    readonly providerId: string,
    message: string
  ) {
    super(message);
    this.name = 'TransportProviderUnavailableError';
  }
}

export function isTransportProviderUnavailableError(error: unknown): error is TransportProviderUnavailableError {
  return error instanceof TransportProviderUnavailableError;
}

export class TransportPairingCodeNotAcknowledgedError extends Error {
  constructor(
    readonly providerId: string,
    message = `WhatsApp transport provider ${providerId} returned a pairing code before WhatsApp accepted the link request.`
  ) {
    super(message);
    this.name = 'TransportPairingCodeNotAcknowledgedError';
  }
}
