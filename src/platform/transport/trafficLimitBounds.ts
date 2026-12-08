/**
 * Traffic limits (12-08): the lowest and highest value each traffic setting (group-control pacing, private and group
 * message safety) may take for an account are themselves settings (`transport.trafficLimits`), not code. What stays in
 * code is only what keeps a value meaningful: a whole number a timer can hold, and 0 only where 0 already meant
 * something (none, or no wait).
 */
export interface TrafficLimitBounds {
  min: number;
  max: number;
}

/** The largest delay Node's timers hold (2^31 - 1 ms, about 24.8 days); longer ones would fire at once. */
export const TRAFFIC_LIMIT_CEILING = 2_147_483_647;

/** 0 where the default limits already allow 0; otherwise at least 1. */
export function trafficLimitFloor(defaults: TrafficLimitBounds): number {
  return defaults.min === 0 ? 0 : 1;
}

/** The structural range of every key: from its floor to the timer ceiling. */
export function structuralTrafficBounds<K extends string>(defaults: Record<K, TrafficLimitBounds>): Record<K, TrafficLimitBounds> {
  return Object.fromEntries((Object.entries(defaults) as Array<[K, TrafficLimitBounds]>)
    .map(([key, bounds]) => [key, { min: trafficLimitFloor(bounds), max: TRAFFIC_LIMIT_CEILING }])) as Record<K, TrafficLimitBounds>;
}
