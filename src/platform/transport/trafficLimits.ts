import { GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS, RETIRED_GROUP_CONTROL_POLICY_KEYS, type GroupControlGovernorPolicy } from './groupControlGovernor';
import { PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS, RETIRED_PRIVATE_MESSAGE_SAFETY_POLICY_KEYS, type PrivateMessageSafetyPolicy } from './privateMessageSafety';
import { TRAFFIC_LIMIT_CEILING, trafficLimitFloor, structuralTrafficBounds, type TrafficLimitBounds } from './trafficLimitBounds';

/**
 * Traffic limits (user, 12-08: "make these all configurable without code changes"). How low or high each traffic
 * setting may be set for an account, stored as the runtime setting `transport.trafficLimits` (per account, with a
 * platform-wide row as the fallback):
 *
 *   { groupControlGovernor: { lookupIntervalMs: { min: 2500 }, ... }, privateMessageSafety: { privateSpacingMs: { min: 1000 } } }
 *
 * A missing bound is the default limit. The bots clamp every traffic setting into its limits, so a limit always holds,
 * and the console's controls offer only values inside them.
 */
export const TRAFFIC_LIMITS_SETTING_KEY = 'transport.trafficLimits';

export interface TrafficLimits {
  groupControlGovernor: Record<keyof GroupControlGovernorPolicy, TrafficLimitBounds>;
  privateMessageSafety: Record<keyof PrivateMessageSafetyPolicy, TrafficLimitBounds>;
}

export type TrafficLimitPolicy = keyof TrafficLimits;

export const DEFAULT_TRAFFIC_LIMITS: TrafficLimits = {
  groupControlGovernor: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS,
  privateMessageSafety: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS
};

/** No limit beyond what keeps a value meaningful: for checking what was saved, not for clamping it. */
export const STRUCTURAL_TRAFFIC_LIMITS: TrafficLimits = {
  groupControlGovernor: structuralTrafficBounds(GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS),
  privateMessageSafety: structuralTrafficBounds(PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS)
};

export const TRAFFIC_LIMIT_POLICIES = Object.keys(DEFAULT_TRAFFIC_LIMITS) as TrafficLimitPolicy[];

/** Limits of settings retired on 12-09 (hourly and daily budgets, now rates): still found in saved limits, ignored. */
const RETIRED_TRAFFIC_LIMIT_KEYS: Record<TrafficLimitPolicy, readonly string[]> = {
  groupControlGovernor: RETIRED_GROUP_CONTROL_POLICY_KEYS,
  privateMessageSafety: RETIRED_PRIVATE_MESSAGE_SAFETY_POLICY_KEYS
};

/** For the bots: a bound that isn't a usable whole number, or a pair whose lowest is above its highest, keeps its default. */
export function trafficLimitsFromSetting(value: unknown): TrafficLimits {
  return mergeTrafficLimits(value, () => undefined);
}

/** For saving: every bound a whole number from its floor to the timer ceiling, each lowest at most its highest, no unknown key. */
export function validateTrafficLimitsSetting(value: unknown): TrafficLimits {
  if (value !== undefined && !isRecord(value)) throw new Error('Traffic limits must be an object.');
  for (const [policy, entries] of Object.entries(value ?? {})) {
    if (!(TRAFFIC_LIMIT_POLICIES as string[]).includes(policy)) throw new Error(`Traffic limits: unknown policy ${policy}.`);
    if (!isRecord(entries)) throw new Error(`Traffic limits: ${policy} must be an object.`);
    for (const [key, bounds] of Object.entries(entries)) {
      if (RETIRED_TRAFFIC_LIMIT_KEYS[policy as TrafficLimitPolicy].includes(key)) continue;
      if (!Object.hasOwn(DEFAULT_TRAFFIC_LIMITS[policy as TrafficLimitPolicy], key)) throw new Error(`Traffic limits: unknown setting ${policy}.${key}.`);
      if (!isRecord(bounds) || Object.keys(bounds).some((end) => end !== 'min' && end !== 'max')) {
        throw new Error(`Traffic limits: ${policy}.${key} takes only min and max.`);
      }
    }
  }
  return mergeTrafficLimits(value, (message) => { throw new Error(message); });
}

/** Each value of a policy moved into its limits. */
export function clampToTrafficLimits<T extends object>(policy: T, limits: Record<string, TrafficLimitBounds>): T {
  const clamped = { ...policy } as Record<string, unknown>;
  for (const [key, bounds] of Object.entries(limits)) {
    const value = clamped[key];
    if (typeof value === 'number') clamped[key] = Math.min(bounds.max, Math.max(bounds.min, value));
  }
  return clamped as T;
}

function mergeTrafficLimits(value: unknown, invalid: (message: string) => void): TrafficLimits {
  const stored = isRecord(value) ? value : {};
  const merged = {} as Record<TrafficLimitPolicy, Record<string, TrafficLimitBounds>>;
  for (const policy of TRAFFIC_LIMIT_POLICIES) {
    const defaults = DEFAULT_TRAFFIC_LIMITS[policy] as Record<string, TrafficLimitBounds>;
    const entries = isRecord(stored[policy]) ? stored[policy] : {};
    merged[policy] = {};
    for (const [key, fallback] of Object.entries(defaults)) {
      const bounds = isRecord(entries[key]) ? entries[key] : {};
      const floor = trafficLimitFloor(fallback);
      const read = (end: 'min' | 'max'): number => {
        const candidate = bounds[end];
        if (candidate === undefined) return fallback[end];
        if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= floor && candidate <= TRAFFIC_LIMIT_CEILING) return candidate;
        invalid(`Traffic limit ${policy}.${key}.${end} must be a whole number from ${floor} to ${TRAFFIC_LIMIT_CEILING}.`);
        return fallback[end];
      };
      const min = read('min');
      const max = read('max');
      if (min > max) {
        invalid(`Traffic limit ${policy}.${key}: the lowest allowed (${min}) is above the highest allowed (${max}).`);
        merged[policy][key] = { ...fallback };
      } else {
        merged[policy][key] = { min, max };
      }
    }
  }
  return merged as unknown as TrafficLimits;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
