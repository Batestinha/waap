import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY, GROUP_CONTROL_BUDGET_KEYS, type GroupControlGovernorPolicy } from '../transport/groupControlGovernor';
import { PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES, type PrivateMessageSafetyPolicy } from '../transport/privateMessageSafety';
import { NATIVE_CONTROL_TYPES } from '../whatsappControls/nativeControlPolicy';

export const TRAFFIC_PRESET_ACTION = 'group-control-traffic.apply-preset';
export const TRAFFIC_CONTROL_PREFIX = 'runtime.transport.groupControlGovernor.';
export const PRIVATE_MESSAGE_CONTROL_PREFIX = 'runtime.transport.privateMessageSafety.';
/** 12-08: each traffic setting's lowest and highest allowed value, `<prefix><policy>.<key>.min|max`. */
export const TRAFFIC_LIMIT_CONTROL_PREFIX = 'runtime.transport.trafficLimits.';
const limitIds = (policy: 'groupControlGovernor' | 'privateMessageSafety', keys: readonly string[]) =>
  keys.flatMap((key) => ['max', 'min'].map((end) => `${TRAFFIC_LIMIT_CONTROL_PREFIX}${policy}.${key}.${end}`));
const LIMITS_DESCRIPTION = 'How far each setting above may go for this account. Beyond the defaults, WABP may use WhatsApp faster than a person would; every change asks first.';
export const READ_RECEIPT_CONTROL_IDS = [
  'runtime.transport.readReceipts.groups',
  'runtime.transport.readReceipts.privateChats'
] as const;
export const NATIVE_CONTROL_IDS = NATIVE_CONTROL_TYPES.map((type) => 'runtime.transport.nativeControls.' + type);
export const TRAFFIC_PRESETS = [
  { id: 'standard', label: 'Standard', description: 'The platform defaults, at human pace: at most 60 group changes, 60 group messages and 20 people messaged privately an hour, and at most 3 people messaged first a day.', multiplier: 1 },
  { id: 'cautious', label: 'Cautious', description: 'Longer pauses between operations and after rate limits, half the hourly budgets (30 group changes, 40 group messages, 12 people messaged privately an hour), and at most 2 people messaged first a day.', multiplier: 2 },
  { id: 'extra-cautious', label: 'Extra cautious', description: 'The longest pauses, a quarter of the hourly budgets, and at most 1 person messaged first a day. Useful when this account repeatedly encounters rate limits or was restricted.', multiplier: 4 }
].map(({ multiplier, ...preset }) => ({
  ...preset,
  values: Object.fromEntries(Object.entries(DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY)
    .map(([key, value]) => [key, key === 'maxEligibilityWaitMs' ? value
      // Budgets shrink as the pauses grow.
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
  groups: [
    { title: 'Read receipts', ids: [...READ_RECEIPT_CONTROL_IDS] },
    { title: 'Native WhatsApp controls', ids: NATIVE_CONTROL_IDS },
    { title: 'Basic', ids: ['mutationSpacingMs', 'readSpacingMs', 'baseCooldownMs', 'mutationsPerHour', 'mutationsPerDay', 'readsPerHour'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
    { title: 'Advanced', collapsed: true, ids: ['spacingJitterMs', 'maxCooldownMs', 'cooldownJitterMs', 'strikeResetAfterMs', 'maxEligibilityWaitMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
    { title: 'Private messages', ids: ['firstContactsPerDay', 'firstContactSpacingMs', 'messagesPerFirstContactPerDay', 'newChatMessagesPerHour',
      'privateMessagesPerHour', 'peopleMessagedPerHour', 'peopleMessagedPerDay'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
    { title: 'Group messages', ids: ['groupMessageSpacingMs', 'groupMessagesPerHour', 'groupMessagesPerDay'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
    { title: 'Private messages, advanced', collapsed: true, ids: ['privateSpacingMs', 'spacingJitterMs', 'throttlePauseMs', 'maxThrottlePauseMs', 'strikeResetAfterMs', 'requesterWindowMs', 'maxInlineWaitMs'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
    { title: 'Limits: group changes and lookups', collapsed: true, description: LIMITS_DESCRIPTION, ids: limitIds('groupControlGovernor', ['mutationsPerHour',
      'mutationsPerDay', 'readsPerHour', 'mutationSpacingMs', 'readSpacingMs', 'baseCooldownMs', 'spacingJitterMs', 'maxCooldownMs', 'cooldownJitterMs',
      'strikeResetAfterMs', 'maxEligibilityWaitMs']) },
    { title: 'Limits: messages', collapsed: true, description: LIMITS_DESCRIPTION, ids: limitIds('privateMessageSafety', ['firstContactsPerDay',
      'firstContactSpacingMs', 'messagesPerFirstContactPerDay', 'newChatMessagesPerHour', 'privateMessagesPerHour', 'peopleMessagedPerHour',
      'peopleMessagedPerDay', 'groupMessageSpacingMs', 'groupMessagesPerHour', 'groupMessagesPerDay', 'privateSpacingMs', 'spacingJitterMs',
      'throttlePauseMs', 'maxThrottlePauseMs', 'strikeResetAfterMs', 'requesterWindowMs', 'maxInlineWaitMs', 'newcomersPerDay', 'newcomerWindowMs']) }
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
