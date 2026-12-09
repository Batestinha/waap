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
  { id: 'standard', label: 'Standard', description: 'The platform defaults: a lookup every 5 seconds, a group change every 10 seconds, a group message every 6 seconds and a private message every 3 seconds in the long run, with small bursts; a new person who never wrote every 90 minutes, one message each until they reply. After a WhatsApp rate limit, everything pauses 5 minutes, doubling up to an hour.', multiplier: 1 },
  { id: 'cautious', label: 'Cautious', description: 'Twice the waits and smaller bursts: a group change every 20 seconds, a group message every 12 seconds, a new person every 3 hours, and longer pauses after rate limits.', multiplier: 2 },
  { id: 'extra-cautious', label: 'Extra cautious', description: 'Four times the waits and the smallest bursts: a group change every 40 seconds, a new person every 6 hours, and the longest pauses. Useful when this account repeatedly encounters rate limits or was restricted.', multiplier: 4 }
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
  groups: [
    { title: 'Read receipts', ids: [...READ_RECEIPT_CONTROL_IDS] },
    { title: 'Native WhatsApp controls', ids: NATIVE_CONTROL_IDS },
    { title: 'Lookups and group changes', ids: ['readSpacingMs', 'lookupIntervalMs', 'lookupBurst', 'mutationSpacingMs', 'changeIntervalMs', 'changeBurst',
      'contactSaveIntervalMs', 'contactSaveBurst', 'createSpacingMs', 'createIntervalMs', 'createBurst', 'baseCooldownMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
    { title: 'Downloads, read receipts and typing', ids: ['mediaIntervalMs', 'mediaBurst', 'receiptIntervalMs', 'receiptBurst', 'presenceIntervalMs',
      'presenceBurst'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
    { title: 'Lookups and group changes, advanced', collapsed: true, ids: ['spacingJitterMs', 'maxCooldownMs', 'cooldownJitterMs', 'strikeResetAfterMs', 'maxEligibilityWaitMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
    { title: 'Private messages', ids: ['privateSpacingMs', 'privateIntervalMs', 'privateBurst', 'personIntervalMs', 'personBurst', 'newPersonIntervalMs',
      'newPersonBurst', 'newPersonSpacingMs', 'messagesUntilReply'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
    { title: 'Group messages', ids: ['groupMessageSpacingMs', 'groupMessageIntervalMs', 'groupMessageBurst', 'groupChatIntervalMs', 'groupChatBurst'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
    { title: 'Private messages, advanced', collapsed: true, ids: ['spacingJitterMs', 'throttlePauseMs', 'maxThrottlePauseMs', 'strikeResetAfterMs', 'requesterWindowMs', 'newcomerWindowMs', 'maxInlineWaitMs'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
    { title: 'Limits: group changes and lookups', collapsed: true, description: LIMITS_DESCRIPTION, ids: limitIds('groupControlGovernor', ['readSpacingMs',
      'lookupIntervalMs', 'lookupBurst', 'mutationSpacingMs', 'changeIntervalMs', 'changeBurst', 'contactSaveIntervalMs', 'contactSaveBurst', 'createSpacingMs',
      'createIntervalMs', 'createBurst', 'mediaIntervalMs', 'mediaBurst', 'receiptIntervalMs', 'receiptBurst', 'presenceIntervalMs', 'presenceBurst',
      'baseCooldownMs', 'spacingJitterMs', 'maxCooldownMs', 'cooldownJitterMs', 'strikeResetAfterMs', 'maxEligibilityWaitMs']) },
    { title: 'Limits: messages', collapsed: true, description: LIMITS_DESCRIPTION, ids: limitIds('privateMessageSafety', ['privateSpacingMs', 'privateIntervalMs',
      'privateBurst', 'personIntervalMs', 'personBurst', 'newPersonIntervalMs', 'newPersonBurst', 'newPersonSpacingMs', 'messagesUntilReply',
      'groupMessageSpacingMs', 'groupMessageIntervalMs', 'groupMessageBurst', 'groupChatIntervalMs', 'groupChatBurst', 'spacingJitterMs', 'throttlePauseMs',
      'maxThrottlePauseMs', 'strikeResetAfterMs', 'requesterWindowMs', 'newcomerWindowMs', 'maxInlineWaitMs']) }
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
