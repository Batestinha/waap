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

export class TransportGroupNotFoundError extends Error {
  readonly code = 'group_not_found';

  constructor(message = 'WhatsApp group was not found.') {
    super(message);
    this.name = 'TransportGroupNotFoundError';
  }
}

export function isTransportGroupNotFoundError(error: unknown): error is TransportGroupNotFoundError {
  return error instanceof TransportGroupNotFoundError;
}

export interface TransportProviderIqErrorDetails {
  code: number;
  text: string;
  errorNodeTag?: string | undefined;
  errorNodeAttributes?: Record<string, string> | undefined;
  rawResponseTag?: string | undefined;
  rawResponseAttributes?: Record<string, string> | undefined;
}

export interface TransportProviderRequestErrorDetails {
  httpStatus: number;
  rpcCode?: string | undefined;
  iqError?: TransportProviderIqErrorDetails | undefined;
}

export class TransportProviderRequestError extends Error {
  constructor(
    readonly providerId: string,
    message: string,
    readonly details: TransportProviderRequestErrorDetails
  ) {
    super(message);
    this.name = 'TransportProviderRequestError';
  }
}

export function isTransportProviderRequestError(
  error: unknown
): error is TransportProviderRequestError {
  return error instanceof TransportProviderRequestError;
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
