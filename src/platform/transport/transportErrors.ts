import type { CreatedCommunitySubgroupCandidate } from './transportTypes';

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
  | 'send_constraint_expired'
  | 'history_hold_owner_fenced'
  | 'poll_receipt_released'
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

export class TransportSendConstraintExpiredError extends TransportDeliveryError {
  constructor(message = 'The provider-bound send deadline expired before delivery began.') {
    super(message, 'not_sent', 'send_constraint_expired');
    this.name = 'TransportSendConstraintExpiredError';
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

/**
 * The transport-owned direction that callers may use after a community link
 * operation could not be verified. These values are derived from durable
 * provider state, never from free-form error text.
 */
export type TransportCommunityLinkRecoveryDisposition =
  | 'verify_only'
  | 'creator_membership_verify_only'
  | 'mutation_allowed'
  | 'operator_required';

/**
 * The transport's authoritative knowledge of whether the link mutation was
 * submitted. `outcome_unknown` includes provider responses, such as a
 * structured 429, that do not prove whether WhatsApp applied the mutation.
 */
export type TransportCommunityLinkMutationDisposition =
  | 'not_attempted'
  | 'acknowledged'
  | 'outcome_unknown';

export type TransportCommunitySubgroupPreCreateCertainty = 'not_created' | 'unknown';

export interface TransportCommunitySubgroupPreCreateDetails {
  phase: 'validate_request' | 'require_provider' | 'validate_parent' | 'group_create';
  title: string;
  participantCount: number;
  statusCode?: number | undefined;
  serverError?: string | undefined;
}

/**
 * A subgroup creation failure raised before Baileys returned an exact group.
 * Only `not_created` is safe to retry without a child-group checkpoint;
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
      `${providerId} failed before returning a community subgroup for ${parentCommunityJid} ` +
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
    readonly mutationDisposition: TransportCommunityLinkMutationDisposition,
    readonly attempts: readonly TransportCommunityLinkVerificationEvidence[],
    cause?: unknown,
    readonly recoveryDisposition?: TransportCommunityLinkRecoveryDisposition | undefined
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

export type TransportCommunityLinkPreconditionReason =
  | 'creator_membership_unreadable'
  | 'creator_membership_pending'
  | 'invite_pending'
  | 'creator_action_required';

/**
 * A required, authoritative pre-link condition has not converged. No community
 * mutation was submitted. The structured reason is persisted through the
 * managed provisioning error so recovery and user notices never infer privacy
 * outcomes from free-form text.
 */
export class TransportCommunityLinkPreconditionError extends Error {
  readonly code = 'community_link_precondition_failed';
  readonly mutationDisposition = 'not_attempted' as const;
  readonly recoveryDisposition = 'creator_membership_verify_only' as const;

  constructor(
    readonly childGroupJid: string,
    readonly parentCommunityJid: string,
    readonly reason: TransportCommunityLinkPreconditionReason,
    message: string,
    options?: { cause?: unknown } | undefined
  ) {
    super(message, options);
    this.name = 'TransportCommunityLinkPreconditionError';
  }
}

export class TransportCommunitySubgroupCandidateCreationError extends Error {
  readonly code = 'community_subgroup_candidate_creation_failed';
  readonly stage = 'create_candidate' as const;
  readonly cause: unknown;
  readonly recoveryDisposition: TransportCommunityLinkRecoveryDisposition | undefined;
  readonly mutationDisposition: TransportCommunityLinkMutationDisposition | undefined;

  constructor(
    readonly providerId: string,
    readonly intendedParentCommunityJid: string,
    readonly created: CreatedCommunitySubgroupCandidate,
    cause: unknown,
    disposition?: {
      recoveryDisposition?: TransportCommunityLinkRecoveryDisposition | undefined;
      mutationDisposition?: TransportCommunityLinkMutationDisposition | undefined;
    } | undefined
  ) {
    super(
      `${providerId} created community subgroup ${created.chatId}, but did not verify its ` +
      `readiness under intended community ${intendedParentCommunityJid}: ` +
      `${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.name = 'TransportCommunitySubgroupCandidateCreationError';
    this.cause = cause;
    this.recoveryDisposition = disposition?.recoveryDisposition ??
      communityLinkRecoveryDisposition(cause);
    this.mutationDisposition = disposition?.mutationDisposition ??
      communityLinkMutationDisposition(cause);
  }
}

export function isTransportCommunitySubgroupCandidateCreationError(
  error: unknown
): error is TransportCommunitySubgroupCandidateCreationError {
  return error instanceof TransportCommunitySubgroupCandidateCreationError;
}

/**
 * Projects the typed transport disposition through the one transport wrapper
 * that may carry a created subgroup. This deliberately does not inspect error
 * messages or arbitrary structural `cause` properties.
 */
export function communityLinkRecoveryDisposition(
  error: unknown
): TransportCommunityLinkRecoveryDisposition | undefined {
  if (error instanceof TransportCommunityLinkError) {
    return error.recoveryDisposition;
  }
  if (error instanceof TransportCommunitySubgroupCandidateCreationError) {
    return error.recoveryDisposition;
  }
  if (error instanceof TransportCommunityLinkPreconditionError) {
    return error.recoveryDisposition;
  }
  return undefined;
}

/** Projects only authoritative typed transport mutation evidence. */
export function communityLinkMutationDisposition(
  error: unknown
): TransportCommunityLinkMutationDisposition | undefined {
  if (error instanceof TransportCommunityLinkError) {
    return error.mutationDisposition;
  }
  if (error instanceof TransportCommunitySubgroupCandidateCreationError) {
    return error.mutationDisposition;
  }
  if (error instanceof TransportCommunityLinkPreconditionError) {
    return error.mutationDisposition;
  }
  return undefined;
}

/** Projects only authoritative typed pre-link prerequisite state. */
export function communityLinkPreconditionReason(
  error: unknown
): TransportCommunityLinkPreconditionReason | undefined {
  if (error instanceof TransportCommunityLinkPreconditionError) {
    return error.reason;
  }
  if (error instanceof TransportCommunitySubgroupCandidateCreationError) {
    return communityLinkPreconditionReason(error.cause);
  }
  return undefined;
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
