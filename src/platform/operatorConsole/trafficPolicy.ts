import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY, type GroupControlGovernorPolicy } from '../transport/groupControlGovernor';

export const TRAFFIC_PRESET_ACTION = 'group-control-traffic.apply-preset';
export const TRAFFIC_CONTROL_PREFIX = 'runtime.transport.groupControlGovernor.';
export const READ_RECEIPT_CONTROL_IDS = [
  'runtime.transport.readReceipts.groups',
  'runtime.transport.readReceipts.privateChats'
] as const;
export const TRAFFIC_PRESETS = [
  { id: 'standard', label: 'Standard', description: 'The platform defaults, balancing responsiveness and pauses between operations.', multiplier: 1 },
  { id: 'cautious', label: 'Cautious', description: 'Longer pauses between operations and after rate limits. Group changes take more time.', multiplier: 2 },
  { id: 'extra-cautious', label: 'Extra cautious', description: 'The longest pauses. Useful when this account repeatedly encounters rate limits.', multiplier: 4 }
].map(({ multiplier, ...preset }) => ({
  ...preset,
  values: Object.fromEntries(Object.entries(DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY)
    .map(([key, value]) => [key, key === 'maxEligibilityWaitMs' ? value : value * multiplier])) as unknown as GroupControlGovernorPolicy
}));

export function trafficPresetPolicy(id: string): GroupControlGovernorPolicy {
  const preset = TRAFFIC_PRESETS.find((candidate) => candidate.id === id);
  if (!preset) throw Object.assign(new Error('Unknown traffic preset.'), { statusCode: 400 });
  return { ...preset.values };
}

export const TRAFFIC_CONTROL_LAYOUT = {
  groups: [
    { title: 'Read receipts', ids: [...READ_RECEIPT_CONTROL_IDS] },
    { title: 'Basic', ids: ['mutationSpacingMs', 'readSpacingMs', 'baseCooldownMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
    { title: 'Advanced', collapsed: true, ids: ['spacingJitterMs', 'maxCooldownMs', 'cooldownJitterMs', 'strikeResetAfterMs', 'maxEligibilityWaitMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) }
  ],
  presets: TRAFFIC_PRESETS.map(({ values, ...preset }) => ({
    ...preset,
    values: Object.fromEntries(Object.entries(values).map(([key, value]) => [TRAFFIC_CONTROL_PREFIX + key, value]))
  })),
  presetActionId: TRAFFIC_PRESET_ACTION
};
