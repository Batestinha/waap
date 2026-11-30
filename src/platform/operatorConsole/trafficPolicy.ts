import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY, type GroupControlGovernorPolicy } from '../transport/groupControlGovernor';
import { PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES, type PrivateMessageSafetyPolicy } from '../transport/privateMessageSafety';

export const TRAFFIC_PRESET_ACTION = 'group-control-traffic.apply-preset';
export const TRAFFIC_CONTROL_PREFIX = 'runtime.transport.groupControlGovernor.';
export const PRIVATE_MESSAGE_CONTROL_PREFIX = 'runtime.transport.privateMessageSafety.';
export const READ_RECEIPT_CONTROL_IDS = [
  'runtime.transport.readReceipts.groups',
  'runtime.transport.readReceipts.privateChats'
] as const;
export const TRAFFIC_PRESETS = [
  { id: 'standard', label: 'Standard', description: 'The platform defaults. Group changes balance responsiveness and pauses; private messages stay very slow: at most 3 people messaged first a day.', multiplier: 1 },
  { id: 'cautious', label: 'Cautious', description: 'Longer pauses between operations and after rate limits, and at most 2 people messaged first a day. Group changes take more time.', multiplier: 2 },
  { id: 'extra-cautious', label: 'Extra cautious', description: 'The longest pauses and at most 1 person messaged first a day. Useful when this account repeatedly encounters rate limits or was restricted.', multiplier: 4 }
].map(({ multiplier, ...preset }) => ({
  ...preset,
  values: Object.fromEntries(Object.entries(DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY)
    .map(([key, value]) => [key, key === 'maxEligibilityWaitMs' ? value : value * multiplier])) as unknown as GroupControlGovernorPolicy,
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
  groups: [
    { title: 'Read receipts', ids: [...READ_RECEIPT_CONTROL_IDS] },
    { title: 'Basic', ids: ['mutationSpacingMs', 'readSpacingMs', 'baseCooldownMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
    { title: 'Advanced', collapsed: true, ids: ['spacingJitterMs', 'maxCooldownMs', 'cooldownJitterMs', 'strikeResetAfterMs', 'maxEligibilityWaitMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
    { title: 'Private messages', ids: ['firstContactsPerDay', 'firstContactSpacingMs', 'messagesPerFirstContactPerDay', 'newChatMessagesPerHour'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
    { title: 'Private messages, advanced', collapsed: true, ids: ['privateSpacingMs', 'spacingJitterMs', 'throttlePauseMs', 'maxThrottlePauseMs', 'strikeResetAfterMs', 'requesterWindowMs', 'maxInlineWaitMs'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) }
  ],
  presets: TRAFFIC_PRESETS.map(({ values, privateValues, ...preset }) => ({
    ...preset,
    values: {
      ...Object.fromEntries(Object.entries(values).map(([key, value]) => [TRAFFIC_CONTROL_PREFIX + key, value])),
      ...Object.fromEntries(Object.entries(privateValues).map(([key, value]) => [PRIVATE_MESSAGE_CONTROL_PREFIX + key, value]))
    }
  })),
  presetActionId: TRAFFIC_PRESET_ACTION
};
