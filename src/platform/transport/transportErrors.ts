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
