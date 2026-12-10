import { markPortableError, hasPortableErrorKind, isPortableError } from './error-identity';
import type { CreatedCommunitySubgroupCandidate } from './transport';

export class TransportProviderUnavailableError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportProviderUnavailableError'); }

  constructor(
    readonly providerId: string,
    message: string
  ) {
    super(message);
    markPortableError(this, 'TransportProviderUnavailableError');
    this.name = 'TransportProviderUnavailableError';
  }
}

export type TransportRateLimitSource = 'provider' | 'local_cooldown';

/**
 * What the transport knows about a throttled operation when it reports the
 * failure. Only `not_attempted` proves that no provider mutation was sent.
 */
export type TransportRateLimitOutcome = 'not_attempted' | 'rejected' | 'unknown';

export interface TransportRateLimitErrorDetails {
  providerId: string;
  method: string;
  source: TransportRateLimitSource;
  outcome: TransportRateLimitOutcome;
  retryAfterMs?: number | undefined;
  retryAt?: Date | undefined;
  message?: string | undefined;
  cause?: unknown;
}

export interface NormalizeStructuredTransportRateLimitErrorDetails {
  providerId: string;
  method: string;
  outcome?: TransportRateLimitOutcome | undefined;
}

/**
 * A structured provider or platform throttle. Callers must use `outcome`
 * rather than inferring retry safety from the message or HTTP status text.
 */
export class TransportRateLimitError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportRateLimitError'); }

  readonly code = 'rate_overlimit';
  readonly statusCode = 429;
  readonly providerId: string;
  readonly method: string;
  readonly source: TransportRateLimitSource;
  readonly outcome: TransportRateLimitOutcome;
  readonly retryAfterMs: number | undefined;
  readonly retryAt: Date | undefined;
  readonly cause: unknown;

  constructor(details: TransportRateLimitErrorDetails) {
    super(
      details.message ??
      `${details.providerId} rate-limited transport method ${details.method}.`
    );
    markPortableError(this, 'TransportRateLimitError');
    this.name = 'TransportRateLimitError';
    this.providerId = details.providerId;
    this.method = details.method;
    this.source = details.source;
    this.outcome = details.outcome;
    this.retryAfterMs = normalizeRetryAfterMs(details.retryAfterMs);
    this.retryAt = validRetryAt(details.retryAt);
    this.cause = details.cause;
  }

  get definitelyNotAttempted(): boolean {
    return this.outcome === 'not_attempted';
  }
}

export function isTransportRateLimitError(error: unknown): error is TransportRateLimitError {
  return error instanceof TransportRateLimitError;
}

/**
 * Finds a typed throttle through standard Error cause chains without trusting
 * arbitrary error-shaped objects or looping on malformed cause graphs.
 */
export function findTransportRateLimitError(error: unknown): TransportRateLimitError | undefined {
  const visited = new Set<Error>();
  let current = error;
  while (isPortableError(current) && !visited.has(current)) {
    if (isTransportRateLimitError(current)) {
      return current;
    }
    visited.add(current);
    try {
      current = current.cause;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function isDefinitelyNotAttemptedTransportRateLimitError(
  error: unknown
): error is TransportRateLimitError {
  return isTransportRateLimitError(error) && error.definitelyNotAttempted;
}

/**
 * Normalizes only provider errors that expose a numeric 429 in a known
 * structured status field. Free-form messages are deliberately ignored.
 *
 * Existing wrappers with a typed rate-limit cause are returned intact so
 * their domain-specific recovery metadata is not discarded.
 */
export function normalizeStructuredTransportRateLimitError(
  error: unknown,
  details: NormalizeStructuredTransportRateLimitErrorDetails
): unknown {
  if (findTransportRateLimitError(error) || !hasStructuredRateLimitStatus(error)) {
    return error;
  }
  return new TransportRateLimitError({
    providerId: details.providerId,
    method: details.method,
    source: 'provider',
    outcome: details.outcome ?? 'unknown',
    cause: error
  });
}

function normalizeRetryAfterMs(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function validRetryAt(value: Date | undefined): Date | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const timestamp = value.getTime();
    // Governor clocks are non-negative safe integers, so keeping the provider
    // timestamp in the same range also keeps their computed delay safe.
    return Number.isSafeInteger(timestamp) && timestamp >= 0
      ? new Date(timestamp)
      : undefined;
  } catch {
    return undefined;
  }
}

function hasStructuredRateLimitStatus(value: unknown): boolean {
  const visited = new Set<object>();
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (!isNonArrayRecord(candidate) || visited.has(candidate)) {
      continue;
    }
    visited.add(candidate);
    try {
      if (
        isNumericRateLimitStatus(candidate.statusCode)
        || isNumericRateLimitStatus(candidate.status)
        || isNumericRateLimitStatus(candidate.code)
        || isNumericRateLimitStatus(candidate.data)
      ) {
        return true;
      }
      // These are the structured error envelopes used by Boom, HTTP clients,
      // and the supported WhatsApp providers. Do not recursively scan arbitrary
      // object properties, which could mistake application payload data for a
      // transport status.
      pending.push(candidate.output, candidate.response);
      if (isNonArrayRecord(candidate.data)) {
        pending.push(candidate.data);
      }
    } catch {
      // An exotic provider error may expose throwing accessors. Treat it as an
      // unrecognized shape and preserve the original error.
    }
  }
  return false;
}

function isNumericRateLimitStatus(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value === 429;
}

function isNonArrayRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
  | 'group_not_found'
  | 'group_not_member';

export class TransportDeliveryError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportDeliveryError'); }

  readonly cause: unknown;

  constructor(
    message: string,
    readonly certainty: TransportDeliveryCertainty,
    readonly code: TransportDeliveryErrorCode,
    options?: { cause?: unknown } | undefined
  ) {
    super(message);
    markPortableError(this, 'TransportDeliveryError');
    this.name = 'TransportDeliveryError';
    this.cause = options?.cause;
  }
}

export class TransportSendConstraintExpiredError extends TransportDeliveryError {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportSendConstraintExpiredError'); }

  constructor(message = 'The provider-bound send deadline expired before delivery began.') {
    super(message, 'not_sent', 'send_constraint_expired');
    markPortableError(this, 'TransportSendConstraintExpiredError');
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
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportGroupNotFoundError'); }

  constructor(message = 'WhatsApp group was not found.') {
    super(message, 'not_sent', 'group_not_found');
    markPortableError(this, 'TransportGroupNotFoundError');
    this.name = 'TransportGroupNotFoundError';
  }
}

export class TransportGroupNotMemberError extends TransportDeliveryError {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportGroupNotMemberError'); }

  constructor(message = 'This WhatsApp account is not a member of the group.') {
    super(message, 'not_sent', 'group_not_member');
    markPortableError(this, 'TransportGroupNotMemberError');
    this.name = 'TransportGroupNotMemberError';
  }
}

export function isTransportGroupNotMemberError(error: unknown): error is TransportGroupNotMemberError {
  return error instanceof TransportGroupNotMemberError;
}

export interface TransportFileTooLargeDetails {
  filename: string;
  operation: string;
  sizeBytes: number;
  maxBytes: number;
}

export class TransportFileTooLargeError extends TransportDeliveryError {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportFileTooLargeError'); }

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
    markPortableError(this, 'TransportFileTooLargeError');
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
 * A subgroup creation failure raised before WhatsApp returned an exact group.
 * Only `not_created` is safe to retry without a child-group checkpoint;
 * `unknown` may represent a lost response after WhatsApp applied the create.
 */
export class TransportCommunitySubgroupPreCreateError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportCommunitySubgroupPreCreateError'); }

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
    markPortableError(this, 'TransportCommunitySubgroupPreCreateError');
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
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportCommunityLinkError'); }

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
    markPortableError(this, 'TransportCommunityLinkError');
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
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportCommunityLinkPreconditionError'); }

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
    markPortableError(this, 'TransportCommunityLinkPreconditionError');
    this.name = 'TransportCommunityLinkPreconditionError';
  }
}

export class TransportCommunitySubgroupCandidateCreationError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportCommunitySubgroupCandidateCreationError'); }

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
    markPortableError(this, 'TransportCommunitySubgroupCandidateCreationError');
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
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'TransportPairingCodeNotAcknowledgedError'); }

  constructor(
    readonly providerId: string,
    message = `WhatsApp transport provider ${providerId} returned a pairing code before WhatsApp accepted the link request.`
  ) {
    super(message);
    markPortableError(this, 'TransportPairingCodeNotAcknowledgedError');
    this.name = 'TransportPairingCodeNotAcknowledgedError';
  }
}
