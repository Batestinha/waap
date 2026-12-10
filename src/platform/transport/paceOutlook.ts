import { bucketOutlook, type PaceBucket, type PaceClass } from './pace';
import type { GroupControlBudgetStore, GroupControlPaceClass } from './groupControlBudgetStore';
import type { GroupControlCooldownStore } from './groupControlCooldownStore';
import { groupControlBucketPolicy, type GroupControlGovernorPolicy } from './groupControlGovernor';
import { emptyPrivateMessageSafetyState, type PrivateMessageSafetyPolicy, type PrivateMessageSafetyState, type PrivateMessageSafetyStore } from './privateMessageSafety';

/**
 * When an account could do `count` more calls of a kind, at its pace: the crew's routing (12-09 agreement with the
 * crew session) asks this of each member, so work goes to the bot that gets it done soonest instead of "getting around"
 * one bot's pace by piling it onto another. Read-only and without locks: the answer may be a moment old, and the
 * account's own pace still decides when the work runs.
 */
export interface PaceOutlook {
  /** When the first of the calls could start. */
  startAt: number;
  /** When the last of them could start. */
  doneAt: number;
  /** Calls of this kind already waiting on the account, when known (0 otherwise); they go first. */
  queued: number;
  /** WhatsApp paused the account (a rate limit) until then; nothing of this kind starts before. */
  pausedUntil?: number | undefined;
}

export type PaceOutlookReader = (accountId: string, paceClass: PaceClass, count: number, now: number) => Promise<PaceOutlook>;

export interface PaceOutlookDeps {
  groupPace: GroupControlBudgetStore;
  messagePace: PrivateMessageSafetyStore;
  groupPolicy(accountId: string): Promise<GroupControlGovernorPolicy>;
  messagePolicy(accountId: string): Promise<PrivateMessageSafetyPolicy>;
  /** WhatsApp's pause on the account's group operations. */
  groupCooldown?: Pick<GroupControlCooldownStore, 'read'> | undefined;
  /** Calls of a kind already waiting on the account (its outbox, its deferred actions); 0 when not given. */
  queued?: ((accountId: string, paceClass: PaceClass) => Promise<number>) | undefined;
  /** Continuation decisions require positive evidence of pace and honor a hold on either private account. */
  requirePrivateSafetyState?: boolean | undefined;
}

const GROUP_CLASSES: ReadonlySet<PaceClass> = new Set<PaceClass>(['lookup', 'groupChange', 'groupCreate', 'contactSave']);

export function createPaceOutlook(deps: PaceOutlookDeps): PaceOutlookReader {
  return async (accountId, paceClass, count, now) => {
    const queued = Math.max(0, await deps.queued?.(accountId, paceClass) ?? 0);
    const calls = Math.max(1, Math.floor(count));
    if (GROUP_CLASSES.has(paceClass)) {
      const groupClass = paceClass as GroupControlPaceClass;
      const policy = await deps.groupPolicy(accountId);
      const classPolicy = groupControlBucketPolicy(policy, groupClass);
      // The governor's own gap between two reads or two changes applies on top of the class's.
      const bucket = { ...classPolicy, spacingMs: Math.max(classPolicy.spacingMs,
        groupClass === 'lookup' ? policy.readSpacingMs : policy.mutationSpacingMs + policy.spacingJitterMs) };
      const cooldown = await deps.groupCooldown?.read(accountId).catch(() => undefined);
      const pausedUntil = cooldown && cooldown.untilMs > now ? cooldown.untilMs : undefined;
      const from = Math.max(now, pausedUntil ?? now);
      const startAt = (await deps.groupPace.outlook(accountId, groupClass, from, bucket, queued + 1)).doneAt;
      const doneAt = calls > 1 ? (await deps.groupPace.outlook(accountId, groupClass, from, bucket, queued + calls)).doneAt : startAt;
      return { startAt, doneAt, queued, ...(pausedUntil !== undefined ? { pausedUntil } : {}) };
    }
    const policy = await deps.messagePolicy(accountId);
    const state = await (deps.messagePace.peek
      ? deps.messagePace.peek(accountId)
      : deps.messagePace.update(accountId, (current) => ({ state: current, result: current })))
      .catch((error: unknown) => {
        if (deps.requirePrivateSafetyState) throw error;
        return emptyPrivateMessageSafetyState();
      });
    if (deps.requirePrivateSafetyState && paceClass !== 'groupMessage' && (state.pauseUntil ?? 0) > now) {
      return { queued, startAt: state.pauseUntil!, doneAt: state.pauseUntil!, pausedUntil: state.pauseUntil };
    }
    const forecast = messageOutlook(state, policy, paceClass as 'groupMessage' | 'privateKnown' | 'privateNew', queued, calls, now);
    if (paceClass !== 'privateNew') return forecast;
    // A first private contact consumes both buckets, as the eventual send does.
    const allPrivate = Math.max(queued, await deps.queued?.(accountId, 'privateKnown') ?? 0);
    const shared = messageOutlook(state, policy, 'privateKnown', allPrivate, calls, now);
    return { ...forecast, startAt: Math.max(forecast.startAt, shared.startAt), doneAt: Math.max(forecast.doneAt, shared.doneAt) };
  };
}

/** The message kinds' outlook on one account's state; the spacing counts its full jitter, so it errs on the slow side. */
export function messageOutlook(
  state: PrivateMessageSafetyState,
  policy: PrivateMessageSafetyPolicy,
  paceClass: 'groupMessage' | 'privateKnown' | 'privateNew',
  queued: number,
  calls: number,
  now: number
): PaceOutlook {
  const pausedUntil = paceClass === 'privateNew' && state.pauseUntil !== undefined && state.pauseUntil > now ? state.pauseUntil : undefined;
  let bucket: PaceBucket | undefined;
  let bucketPolicy: { intervalMs: number; burst: number };
  let spacingMs: number;
  let last: number | undefined;
  if (paceClass === 'groupMessage') {
    bucket = state.groupBucket;
    bucketPolicy = { intervalMs: policy.groupMessageIntervalMs, burst: policy.groupMessageBurst };
    spacingMs = policy.groupMessageSpacingMs + policy.spacingJitterMs;
    last = state.lastGroupSendAt;
  } else if (paceClass === 'privateKnown') {
    bucket = state.privateBucket;
    bucketPolicy = { intervalMs: policy.privateIntervalMs, burst: policy.privateBurst };
    spacingMs = policy.privateSpacingMs + policy.spacingJitterMs;
    last = state.lastSendAt;
  } else {
    bucket = state.newPersonBucket;
    bucketPolicy = { intervalMs: policy.newPersonIntervalMs, burst: policy.newPersonBurst };
    spacingMs = Math.max(policy.newPersonSpacingMs, policy.privateSpacingMs + policy.spacingJitterMs);
    last = state.lastNewPersonAt;
  }
  const notBefore = Math.max(now, last !== undefined ? last + spacingMs : now, pausedUntil ?? now);
  const first = bucketOutlook(bucket, now, bucketPolicy, queued + 1, spacingMs, notBefore);
  const all = calls > 1 ? bucketOutlook(bucket, now, bucketPolicy, queued + calls, spacingMs, notBefore) : first;
  return { startAt: first.doneAt, doneAt: all.doneAt, queued, ...(pausedUntil !== undefined ? { pausedUntil } : {}) };
}
