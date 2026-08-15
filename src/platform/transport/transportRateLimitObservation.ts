import { TransportRateLimitError } from './transportErrors';
import type { CreatedGroup } from './transportTypes';

const RATE_LIMIT_OBSERVATIONS = new WeakMap<object, TransportRateLimitError>();

/**
 * Associates a provider throttle with a successful structured result without
 * changing that result's public shape. This is used when WhatsApp completed a
 * parent operation (for example, group creation) but rejected one participant
 * row with 429. The created resource must be returned and must never be
 * replayed, while the account governor still needs to cool down subsequent
 * work.
 */
export function observeTransportRateLimit<T extends object>(
  result: T,
  error: TransportRateLimitError
): T {
  if (error.source !== 'provider') {
    throw new Error('Only provider rate limits may be attached to transport results.');
  }
  RATE_LIMIT_OBSERVATIONS.set(result, error);
  return result;
}

export function consumeTransportRateLimitObservation(
  result: unknown
): TransportRateLimitError | undefined {
  if (!isObject(result)) {
    return undefined;
  }
  const observation = RATE_LIMIT_OBSERVATIONS.get(result);
  RATE_LIMIT_OBSERVATIONS.delete(result);
  return observation;
}

export function observeCreatedGroupParticipantRateLimit<T extends CreatedGroup>(
  result: T,
  providerId: string,
  method: 'createGroup' | 'createCommunitySubgroupCandidate'
): T {
  const rateLimited = Object.values(result.participants).find(
    (participant) => participant.statusCode === 429
  );
  if (!rateLimited) {
    return result;
  }
  return observeTransportRateLimit(result, new TransportRateLimitError({
    providerId,
    method,
    source: 'provider',
    outcome: 'rejected',
    message: `${providerId} created the WhatsApp group, but a participant update was rate-limited.`,
    cause: rateLimited
  }));
}

function isObject(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}
