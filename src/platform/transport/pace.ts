/**
 * Pacing by rate, not by quota (user 12-09: "instead of enforcing hourly or daily limits, it simply prevents quick
 * bursts ... no more quota, just a rate"). Every kind of traffic WABP sends to WhatsApp has a token bucket per account:
 *
 * - `intervalMs`: the long-run pace, one call per interval (a token comes back every interval);
 * - `burst`: how many calls may go back to back after a quiet spell (the bucket's size); 0 stops the kind entirely;
 * - a minimum gap between two calls, kept by the caller (the spacing settings).
 *
 * There is no hour or day that fills up and resets: what is over the pace waits its turn (see docs/private-message-safety.md
 * for the figures and the evidence behind them).
 */
export interface PaceBucketPolicy {
  intervalMs: number;
  burst: number;
}

/** A bucket's level at `at`; an absent bucket is full. */
export interface PaceBucket {
  tokens: number;
  at: number;
}

/** The traffic classes (user 12-09 figures). Each has its own bucket per account. */
export const PACE_CLASSES = [
  'lookup', 'groupChange', 'groupCreate', 'contactSave', 'groupMessage', 'privateKnown', 'privateNew'
] as const;
export type PaceClass = (typeof PACE_CLASSES)[number];

/**
 * Who is waiting (user 12-09: "the pacing can have no exceptions", priority instead):
 * - `critical`: system work that must not wait (login codes) and plugins an operator granted queue priority. It never
 *   waits for the pace, but always counts (the bucket may go below zero, so everything else slows down to make up for
 *   it), and it still stops when WhatsApp itself says stop (a rate limit, a time-lock).
 * - `interactive`: direct requests (replies to someone who just wrote or used a command, operator actions). It goes
 *   ahead of background work and may use the reserve.
 * - `background`: everything else. It leaves the reserve (BACKGROUND_RESERVE_SHARE of each burst) untouched, so it can
 *   never starve the two above.
 */
export type PaceTier = 'critical' | 'interactive' | 'background';
export const PACE_TIERS = ['critical', 'interactive', 'background'] as const satisfies readonly PaceTier[];

/** The share of each burst background work leaves for interactive and critical work. */
export const BACKGROUND_RESERVE_SHARE = 0.2;

/** Tokens a call of this tier must leave in a bucket of this burst: a fifth of it for background work, rounded down. */
export function paceReserve(tier: PaceTier, burst: number): number {
  if (tier !== 'background' || burst <= 1) return 0;
  return Math.min(burst - 1, Math.floor(burst * BACKGROUND_RESERVE_SHARE));
}

/** Tokens in the bucket at `now`: what it held, plus one per interval since, up to the burst. */
export function bucketLevel(bucket: PaceBucket | undefined, now: number, policy: PaceBucketPolicy): number {
  if (policy.burst <= 0) return 0;
  if (!bucket) return policy.burst;
  const refilled = bucket.tokens + Math.max(0, now - bucket.at) / policy.intervalMs;
  return Math.min(policy.burst, refilled);
}

/**
 * When the bucket next holds a whole token above `reserve` (paceReserve): `now` if it does already, Infinity if the kind
 * is stopped (burst 0).
 */
export function bucketReadyAt(bucket: PaceBucket | undefined, now: number, policy: PaceBucketPolicy, reserve = 0): number {
  if (policy.burst <= 0) return Number.POSITIVE_INFINITY;
  const needed = 1 + Math.max(0, Math.min(reserve, policy.burst - 1));
  const level = bucketLevel(bucket, now, policy);
  if (level >= needed) return now;
  return now + Math.ceil((needed - level) * policy.intervalMs);
}

/** The bucket after one call at `now`. Call it when bucketReadyAt(...) <= now, or for critical work (it may go below zero). */
export function bucketTake(bucket: PaceBucket | undefined, now: number, policy: PaceBucketPolicy): PaceBucket {
  return { tokens: bucketLevel(bucket, now, policy) - 1, at: now };
}

/** Whether the bucket is full at `now`, so it can be forgotten (an absent bucket is full). */
export function bucketIsFull(bucket: PaceBucket | undefined, now: number, policy: PaceBucketPolicy): boolean {
  return !bucket || bucketLevel(bucket, now, policy) >= policy.burst;
}

/**
 * When `count` calls queued now would start and finish, at this bucket's pace and with `spacingMs` between calls (the
 * first waits for `notBefore`, e.g. the last call's spacing). Infinity when the kind is stopped.
 */
export function bucketOutlook(
  bucket: PaceBucket | undefined,
  now: number,
  policy: PaceBucketPolicy,
  count: number,
  spacingMs = 0,
  notBefore = now
): { startAt: number; doneAt: number } {
  if (policy.burst <= 0) return { startAt: Number.POSITIVE_INFINITY, doneAt: Number.POSITIVE_INFINITY };
  let state = bucket;
  let at = Math.max(now, notBefore);
  let startAt = at;
  for (let index = 0; index < Math.max(1, count); index += 1) {
    at = Math.max(at, bucketReadyAt(state, at, policy));
    if (index === 0) startAt = at;
    state = bucketTake(state, at, policy);
    if (index < count - 1) at += spacingMs;
  }
  return { startAt, doneAt: at };
}
