import type { CreatedGroup } from './transportTypes';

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

export interface TransportCommunityLinkVerificationEvidence {
  attempt: number;
  childParentCommunityJid: string | null;
  parentListsChild: boolean | null;
  childMetadataError?: string | undefined;
  parentLinkedGroupsError?: string | undefined;
}

export type TransportCommunitySubgroupPreCreateCertainty = 'not_created' | 'unknown';

export interface TransportCommunitySubgroupPreCreateDetails {
  phase: 'validate_request' | 'require_provider' | 'group_create';
  title: string;
  participantCount: number;
  statusCode?: number | undefined;
  serverError?: string | undefined;
}

/**
 * A subgroup creation failure raised before Baileys returned a standalone
 * group. Only `not_created` is safe to retry without a child-group checkpoint;
 * `unknown` may represent a lost response after WhatsApp applied the create.
 */
export class TransportCommunitySubgroupPreCreateError extends Error {
  readonly code = 'community_subgroup_pre_create_failed';
  readonly stage = 'create_standalone' as const;
  readonly cause: unknown;

  constructor(
    readonly providerId: string,
    readonly parentCommunityJid: string,
    readonly certainty: TransportCommunitySubgroupPreCreateCertainty,
    readonly details: TransportCommunitySubgroupPreCreateDetails,
    cause: unknown
  ) {
    super(
      `${providerId} failed before returning a standalone group for ${parentCommunityJid} ` +
      `during ${details.phase} (${certainty}): ${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.name = 'TransportCommunitySubgroupPreCreateError';
    this.cause = cause;
  }

  get retryableWithoutCheckpoint(): boolean {
    return this.certainty === 'not_created';
  }
}

export function isTransportCommunitySubgroupPreCreateError(
  error: unknown
): error is TransportCommunitySubgroupPreCreateError {
  return error instanceof TransportCommunitySubgroupPreCreateError;
}

export class TransportCommunityLinkError extends Error {
  readonly code = 'community_link_failed';
  readonly cause: unknown;

  constructor(
    readonly operation: 'link' | 'unlink',
    readonly providerId: string,
    readonly childGroupJid: string,
    readonly parentCommunityJid: string,
    readonly mutationAcknowledged: boolean,
    readonly attempts: readonly TransportCommunityLinkVerificationEvidence[],
    cause?: unknown
  ) {
    const action = operation === 'link' ? 'link' : 'unlink';
    const detail = cause instanceof Error ? `: ${cause.message}` : '';
    super(
      `${providerId} could not verify that WhatsApp ${action}ed ${childGroupJid} ` +
      `${operation === 'link' ? 'to' : 'from'} ${parentCommunityJid}${detail}`
    );
    this.name = 'TransportCommunityLinkError';
    this.cause = cause;
  }
}

export class TransportCommunitySubgroupCreationError extends Error {
  readonly code = 'community_subgroup_creation_failed';
  readonly stage = 'link_parent' as const;
  readonly cause: unknown;

  constructor(
    readonly providerId: string,
    readonly parentCommunityJid: string,
    readonly created: CreatedGroup,
    cause: unknown
  ) {
    super(
      `${providerId} created standalone group ${created.chatId}, but did not verify its ` +
      `community link to ${parentCommunityJid}: ${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.name = 'TransportCommunitySubgroupCreationError';
    this.cause = cause;
  }
}

export function isTransportCommunitySubgroupCreationError(
  error: unknown
): error is TransportCommunitySubgroupCreationError {
  return error instanceof TransportCommunitySubgroupCreationError;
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
