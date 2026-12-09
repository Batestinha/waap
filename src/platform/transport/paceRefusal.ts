import { isPrivateMessageHeldError } from './privateMessageSafety';
import { findTransportRateLimitError } from './transportErrors';

/**
 * When an operation the account's pace (or WhatsApp's rate limit) refused may be tried again, if the refusal says
 * nothing was done: a held message, a local pace refusal, or a rate limit WhatsApp answered. A throttle whose outcome
 * is unknown may have gone through, so it is no refusal.
 */
export function paceRefusal(error: unknown, now: number): { retryAt: number; reason: string } | undefined {
  if (isPrivateMessageHeldError(error)) {
    return { retryAt: error.retryAt.getTime(), reason: `held by the account’s message pace (${error.reason})` };
  }
  const limit = findTransportRateLimitError(error);
  if (!limit || limit.outcome === 'unknown') return undefined;
  return {
    retryAt: limit.retryAt?.getTime() ?? now + (limit.retryAfterMs ?? 60_000),
    reason: limit.source === 'local_cooldown' ? 'held by the account’s pace' : 'WhatsApp rate limit'
  };
}
