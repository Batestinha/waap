import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY, GROUP_CONTROL_BUDGET_KEYS, type GroupControlGovernorPolicy } from '../transport/groupControlGovernor';
import { PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES, type PrivateMessageSafetyPolicy } from '../transport/privateMessageSafety';
import { PRIVATE_MESSAGE_CONTROL_PREFIX, TRAFFIC_CONTROL_GROUPS, TRAFFIC_CONTROL_PREFIX } from './trafficControlLayout';

export { NATIVE_CONTROL_IDS, PRIVATE_MESSAGE_CONTROL_PREFIX, TRAFFIC_CONTROL_PREFIX, TRAFFIC_LIMIT_CONTROL_PREFIX } from './trafficControlLayout';
export const TRAFFIC_PRESET_ACTION = 'group-control-traffic.apply-preset';
export const TRAFFIC_PRESETS = [
  { id: 'standard', label: 'Standard', description: 'The platform defaults: a lookup every 5 seconds, a group change every 10 seconds, a group message every 6 seconds and a private message every 3 seconds in the long run, with small bursts; a new person who never wrote every 90 minutes. After a WhatsApp rate limit, everything pauses 5 minutes, doubling up to an hour.', multiplier: 1 },
  { id: 'cautious', label: 'Cautious', description: 'Twice the waits and smaller bursts: a group change every 20 seconds, a group message every 12 seconds, a new person every 3 hours, and longer pauses after rate limits.', multiplier: 2 },
  { id: 'extra-cautious', label: 'Extra cautious', description: 'Four times the waits and the smallest bursts: a group change every 40 seconds, a new person every 6 hours, and the longest pauses. Useful when bots repeatedly encounter rate limits.', multiplier: 4 }
].map(({ multiplier, ...preset }) => ({
  ...preset,
  values: Object.fromEntries(Object.entries(DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY)
    .map(([key, value]) => [key, key === 'maxEligibilityWaitMs' ? value
      // Bursts shrink as the waits grow.
      : (GROUP_CONTROL_BUDGET_KEYS as readonly string[]).includes(key) ? Math.max(1, Math.round(value / multiplier))
        : value * multiplier])) as unknown as GroupControlGovernorPolicy,
  privateValues: { ...PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES[preset.id as keyof typeof PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES] } as PrivateMessageSafetyPolicy
}));

export function trafficPresetPolicy(id: string): GroupControlGovernorPolicy {
  const preset = TRAFFIC_PRESETS.find((candidate) => candidate.id === id);
  if (!preset) throw Object.assign(new Error('Unknown traffic preset.'), { statusCode: 400 });
  return { ...preset.values };
}

export function trafficPresetPrivatePolicy(id: string): PrivateMessageSafetyPolicy {
  const preset = TRAFFIC_PRESETS.find((candidate) => candidate.id === id);
  if (!preset) throw Object.assign(new Error('Unknown traffic preset.'), { statusCode: 400 });
  return { ...preset.privateValues };
}

export const TRAFFIC_CONTROL_LAYOUT = {
  groups: TRAFFIC_CONTROL_GROUPS,
  presets: TRAFFIC_PRESETS.map(({ values, privateValues, ...preset }) => ({
    ...preset,
    values: {
      ...Object.fromEntries(Object.entries(values).map(([key, value]) => [TRAFFIC_CONTROL_PREFIX + key, value])),
      ...Object.fromEntries(Object.entries(privateValues).map(([key, value]) => [PRIVATE_MESSAGE_CONTROL_PREFIX + key, value]))
    }
  })),
  presetActionId: TRAFFIC_PRESET_ACTION
};
