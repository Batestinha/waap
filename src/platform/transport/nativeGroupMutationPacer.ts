import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY } from './groupControlGovernor';

export interface NativeGroupMutationPacingPolicy {
  quietPeriodMs: number;
  jitterMs: number;
}

export type NativeGroupMutationPacingPolicyProvider = () =>
  NativeGroupMutationPacingPolicy | Promise<NativeGroupMutationPacingPolicy>;

export interface NativeGroupMutationPacerOptions {
  policy?: NativeGroupMutationPacingPolicyProvider | undefined;
  now?: (() => number) | undefined;
  sleep?: ((milliseconds: number, signal: AbortSignal) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
}

/**
 * Paces primitive provider mutations that belong to one public transport
 * operation. The router governor paces public calls; this closes the smaller
 * gap where one call deliberately contains multiple native mutations.
 *
 * Each mutation is attempted exactly once. Rejections, including structured
 * provider throttles, propagate unchanged.
 */
export class NativeGroupMutationPacer {
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly policy: NativeGroupMutationPacingPolicyProvider;
  private lastCompletedAtMs: number | undefined;
  private tail: Promise<void> = Promise.resolve();
  private readonly closeController = new AbortController();
  private closed = false;

  constructor(options: NativeGroupMutationPacerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? sleep;
    this.random = options.random ?? Math.random;
    this.policy = options.policy ?? defaultNativeGroupMutationPacingPolicy;
  }

  run<T>(mutation: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('Native group mutation pacer is closed.'));
    }
    const result = this.tail.then(() => this.runNext(mutation));
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeController.abort();
  }

  private async runNext<T>(mutation: () => Promise<T>): Promise<T> {
    if (this.lastCompletedAtMs !== undefined) {
      const policy = normalizePolicy(await this.policy());
      // Policy can be loaded dynamically (for example from the live account
      // configuration). Measure elapsed quiet time after that await so a slow
      // policy read does not cause an unnecessary extra delay.
      const nowMs = safeNow(this.now);
      const nextEligibleAtMs = this.lastCompletedAtMs
        + policy.quietPeriodMs
        + boundedJitter(this.random, policy.jitterMs);
      const waitMs = Math.max(0, nextEligibleAtMs - nowMs);
      if (waitMs > 0) {
        await this.sleep(waitMs, this.closeController.signal);
      }
    }
    if (this.closed) {
      throw new Error('Native group mutation pacer is closed.');
    }
    try {
      return await mutation();
    } finally {
      this.lastCompletedAtMs = safeNow(this.now);
    }
  }
}

export function defaultNativeGroupMutationPacingPolicy(): NativeGroupMutationPacingPolicy {
  return {
    quietPeriodMs: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.mutationSpacingMs,
    jitterMs: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.spacingJitterMs
  };
}

function normalizePolicy(policy: NativeGroupMutationPacingPolicy): NativeGroupMutationPacingPolicy {
  const defaults = defaultNativeGroupMutationPacingPolicy();
  return {
    quietPeriodMs: nonNegativeSafeInteger(policy.quietPeriodMs)
      ? policy.quietPeriodMs
      : defaults.quietPeriodMs,
    jitterMs: nonNegativeSafeInteger(policy.jitterMs)
      ? policy.jitterMs
      : defaults.jitterMs
  };
}

function boundedJitter(random: () => number, jitterMs: number): number {
  try {
    const unit = random();
    if (!Number.isFinite(unit) || unit < 0 || unit >= 1) {
      return 0;
    }
    return Math.floor(unit * jitterMs);
  } catch {
    return 0;
  }
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function safeNow(now: () => number): number {
  try {
    const value = now();
    return Number.isSafeInteger(value) && value >= 0 ? value : Date.now();
  } catch {
    return Date.now();
  }
}

function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new Error('Native group mutation pacing was cancelled.'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Native group mutation pacing was cancelled.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
