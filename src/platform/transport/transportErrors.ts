export class TransportProviderUnavailableError extends Error {
  constructor(
    readonly providerId: string,
    message: string
  ) {
    super(message);
    this.name = 'TransportProviderUnavailableError';
  }
}

/**
 * Whether a failed transport operation is known not to have reached WhatsApp.
 *
 * Callers may retry only `not_sent` failures. `unknown` means that retrying could
 * duplicate a message that WhatsApp already accepted.
 */
export type TransportDeliveryCertainty = 'not_sent' | 'unknown';

export type TransportDeliveryErrorCode =
  | 'file_too_large'
  | 'poll_content_invalid'
  | 'private_address_unavailable'
  | 'remote_verification_failed'
  | 'delivery_rejected'
  | 'http_client_rejected'
  | 'delivery_unknown'
  | 'group_not_found';

export class TransportDeliveryError extends Error {
  readonly cause: unknown;

  constructor(
    message: string,
    readonly certainty: TransportDeliveryCertainty,
    readonly code: TransportDeliveryErrorCode,
    options?: { cause?: unknown } | undefined
  ) {
    super(message);
    this.name = 'TransportDeliveryError';
    this.cause = options?.cause;
  }
}

export function isDefinitelyNotSentTransportError(error: unknown): error is TransportDeliveryError {
  return error instanceof TransportDeliveryError && error.certainty === 'not_sent';
}

export function isPrivateAddressUnavailableTransportError(error: unknown): error is TransportDeliveryError {
  return isDefinitelyNotSentTransportError(error) && error.code === 'private_address_unavailable';
}

export function isTransportProviderUnavailableError(error: unknown): error is TransportProviderUnavailableError {
  return error instanceof TransportProviderUnavailableError;
}

export class TransportGroupNotFoundError extends TransportDeliveryError {
  constructor(message = 'WhatsApp group was not found.') {
    super(message, 'not_sent', 'group_not_found');
    this.name = 'TransportGroupNotFoundError';
  }
}

export interface TransportFileTooLargeDetails {
  filename: string;
  operation: string;
  sizeBytes: number;
  maxBytes: number;
}

export class TransportFileTooLargeError extends TransportDeliveryError {
  readonly filename: string;
  readonly operation: string;
  readonly sizeBytes: number;
  readonly maxBytes: number;

  constructor(details: TransportFileTooLargeDetails) {
    super(
      `${details.operation} rejected ${details.filename}: ${details.sizeBytes} bytes exceeds the ${details.maxBytes}-byte limit.`,
      'not_sent',
      'file_too_large'
    );
    this.name = 'TransportFileTooLargeError';
    this.filename = details.filename;
    this.operation = details.operation;
    this.sizeBytes = details.sizeBytes;
    this.maxBytes = details.maxBytes;
  }
}

export function isTransportFileTooLargeError(error: unknown): error is TransportFileTooLargeError {
  return error instanceof TransportFileTooLargeError;
}

export function isTransportGroupNotFoundError(error: unknown): error is TransportGroupNotFoundError {
  return error instanceof TransportGroupNotFoundError;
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
