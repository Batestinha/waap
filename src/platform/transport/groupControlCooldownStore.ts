export interface GroupControlCooldownState {
  untilMs: number;
  strikeCount: number;
  lastRateLimitAtMs: number;
}

export const GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS = 2_000;
export const GROUP_CONTROL_COOLDOWN_STORE_RETRY_BACKOFF_MS = 60_000;

export interface RecordGroupControlRateLimitInput {
  nowMs: number;
  baseCooldownMs: number;
  maxCooldownMs: number;
  jitterMs: number;
  jitterUnit: number;
  strikeResetAfterMs: number;
  providerRetryAfterMs?: number | undefined;
}

/**
 * Durable state used only to retain an account's provider cooldown across
 * runtime restarts. The live request queue remains in the sole account runtime.
 */
export interface GroupControlCooldownStore {
  read(accountId: string): Promise<GroupControlCooldownState | undefined>;
  recordRateLimit(
    accountId: string,
    input: RecordGroupControlRateLimitInput
  ): Promise<GroupControlCooldownState>;
}

export interface GroupControlCooldownStoreRuntimeStatus {
  backend: 'redis';
  connectionState: string;
  lastErrorAtMs?: number | undefined;
}

export interface GroupControlCooldownStoreRuntime {
  store: GroupControlCooldownStore;
  status(): GroupControlCooldownStoreRuntimeStatus;
  close(): Promise<void>;
}

export class MemoryGroupControlCooldownStore implements GroupControlCooldownStore {
  private readonly states = new Map<string, GroupControlCooldownState>();

  async read(accountId: string): Promise<GroupControlCooldownState | undefined> {
    validateAccountId(accountId);
    return this.states.get(accountId);
  }

  async recordRateLimit(
    accountId: string,
    input: RecordGroupControlRateLimitInput
  ): Promise<GroupControlCooldownState> {
    validateAccountId(accountId);
    validateRecordInput(input);
    const previous = this.states.get(accountId);
    const strikeCount = previous && input.nowMs - previous.lastRateLimitAtMs <= input.strikeResetAfterMs
      ? previous.strikeCount + 1
      : 1;
    const adaptiveCooldownMs = adaptiveCooldown(input, strikeCount);
    const untilMs = Math.max(previous?.untilMs ?? 0, input.nowMs + adaptiveCooldownMs);
    const state = {
      untilMs,
      strikeCount,
      lastRateLimitAtMs: input.nowMs
    } satisfies GroupControlCooldownState;
    this.states.set(accountId, state);
    return state;
  }
}

export function adaptiveCooldown(
  input: RecordGroupControlRateLimitInput,
  strikeCount: number
): number {
  validateRecordInput(input);
  if (!Number.isSafeInteger(strikeCount) || strikeCount <= 0) {
    throw new Error('Group-control cooldown strike count must be a positive integer.');
  }
  const exponent = Math.min(strikeCount - 1, 30);
  const exponentialMs = Math.min(
    input.maxCooldownMs,
    input.baseCooldownMs * (2 ** exponent)
  );
  const jitteredAdaptiveMs = Math.min(
    input.maxCooldownMs,
    exponentialMs + Math.floor(input.jitterMs * input.jitterUnit)
  );
  return Math.max(input.providerRetryAfterMs ?? 0, jitteredAdaptiveMs);
}

export function validateGroupControlCooldownState(
  value: unknown
): GroupControlCooldownState {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid persisted group-control cooldown state.');
  }
  const candidate = value as Partial<GroupControlCooldownState>;
  if (!isNonNegativeSafeInteger(candidate.untilMs)) {
    throw new Error('Invalid persisted group-control cooldown deadline.');
  }
  if (!Number.isSafeInteger(candidate.strikeCount) || (candidate.strikeCount ?? 0) <= 0) {
    throw new Error('Invalid persisted group-control cooldown strike count.');
  }
  if (!isNonNegativeSafeInteger(candidate.lastRateLimitAtMs)) {
    throw new Error('Invalid persisted group-control cooldown timestamp.');
  }
  return {
    untilMs: candidate.untilMs,
    strikeCount: candidate.strikeCount,
    lastRateLimitAtMs: candidate.lastRateLimitAtMs
  } as GroupControlCooldownState;
}

export function validateRecordInput(input: RecordGroupControlRateLimitInput): void {
  requireNonNegativeSafeInteger(input.nowMs, 'current time');
  requirePositiveSafeInteger(input.baseCooldownMs, 'base cooldown');
  requirePositiveSafeInteger(input.maxCooldownMs, 'maximum cooldown');
  requireNonNegativeSafeInteger(input.jitterMs, 'cooldown jitter');
  requirePositiveSafeInteger(input.strikeResetAfterMs, 'strike reset interval');
  if (input.maxCooldownMs < input.baseCooldownMs) {
    throw new Error('Group-control maximum cooldown must be at least the base cooldown.');
  }
  if (!Number.isFinite(input.jitterUnit) || input.jitterUnit < 0 || input.jitterUnit >= 1) {
    throw new Error('Group-control cooldown jitter unit must be in the range [0, 1).');
  }
  if (input.providerRetryAfterMs !== undefined) {
    requireNonNegativeSafeInteger(input.providerRetryAfterMs, 'provider retry interval');
  }
}

function validateAccountId(accountId: string): void {
  if (!accountId.trim()) {
    throw new Error('Group-control cooldown account ID is required.');
  }
}

function requirePositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Group-control ${label} must be a positive integer.`);
  }
}

function requireNonNegativeSafeInteger(value: number, label: string): void {
  if (!isNonNegativeSafeInteger(value)) {
    throw new Error(`Group-control ${label} must be a non-negative integer.`);
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
