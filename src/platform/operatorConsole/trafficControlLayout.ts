import { NATIVE_CONTROL_TYPES } from '../whatsappControls/nativeControlPolicy';

export const TRAFFIC_CONTROL_PREFIX = 'runtime.transport.groupControlGovernor.';
export const PRIVATE_MESSAGE_CONTROL_PREFIX = 'runtime.transport.privateMessageSafety.';
/** 12-08: each traffic setting's lowest and highest allowed value, `<prefix><policy>.<key>.min|max`. */
export const TRAFFIC_LIMIT_CONTROL_PREFIX = 'runtime.transport.trafficLimits.';
const limitIds = (policy: 'groupControlGovernor' | 'privateMessageSafety', keys: readonly string[]) =>
  keys.flatMap((key) => ['max', 'min'].map((end) => `${TRAFFIC_LIMIT_CONTROL_PREFIX}${policy}.${key}.${end}`));
const LIMITS_DESCRIPTION = 'How far each setting above may go for all bots. Beyond the defaults, WAAP may use WhatsApp faster than a person would; every change asks first.';
export const NATIVE_CONTROL_IDS = NATIVE_CONTROL_TYPES.map((type) => 'runtime.transport.nativeControls.' + type);

export const TRAFFIC_CONTROL_GROUPS = [
  { title: 'Lookups and group changes', ids: ['readSpacingMs', 'lookupIntervalMs', 'lookupBurst', 'mutationSpacingMs', 'changeIntervalMs', 'changeBurst',
    'contactSaveIntervalMs', 'contactSaveBurst', 'createSpacingMs', 'createIntervalMs', 'createBurst', 'baseCooldownMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
  { title: 'Coordinated reading', ids: ['firstReaderMinMs', 'firstReaderMaxMs', 'nextReaderMinMs', 'nextReaderMaxMs'].map(key => TRAFFIC_CONTROL_PREFIX + key) },
  { title: 'Downloads, read receipts and typing', ids: ['mediaIntervalMs', 'mediaBurst', 'receiptIntervalMs', 'receiptBurst', 'presenceIntervalMs',
    'presenceBurst'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
  { title: 'Lookups and group changes, advanced', collapsed: true, ids: ['spacingJitterMs', 'maxCooldownMs', 'cooldownJitterMs', 'strikeResetAfterMs', 'maxEligibilityWaitMs'].map((key) => TRAFFIC_CONTROL_PREFIX + key) },
  { title: 'Private messages', ids: ['privateSpacingMs', 'privateIntervalMs', 'privateBurst', 'personIntervalMs', 'personBurst', 'newPersonIntervalMs',
    'newPersonBurst', 'newPersonSpacingMs'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
  { title: 'Group messages', ids: ['groupMessageSpacingMs', 'groupMessageIntervalMs', 'groupMessageBurst', 'groupChatIntervalMs', 'groupChatBurst'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
  { title: 'Private messages, advanced', collapsed: true, ids: ['spacingJitterMs', 'throttlePauseMs', 'maxThrottlePauseMs', 'strikeResetAfterMs', 'requesterWindowMs', 'newcomerWindowMs', 'maxInlineWaitMs'].map((key) => PRIVATE_MESSAGE_CONTROL_PREFIX + key) },
  { title: 'Limits: group changes and lookups', collapsed: true, description: LIMITS_DESCRIPTION, ids: limitIds('groupControlGovernor', ['readSpacingMs',
    'lookupIntervalMs', 'lookupBurst', 'mutationSpacingMs', 'changeIntervalMs', 'changeBurst', 'contactSaveIntervalMs', 'contactSaveBurst', 'createSpacingMs',
    'createIntervalMs', 'createBurst', 'mediaIntervalMs', 'mediaBurst', 'firstReaderMinMs', 'firstReaderMaxMs', 'nextReaderMinMs', 'nextReaderMaxMs', 'receiptIntervalMs', 'receiptBurst', 'presenceIntervalMs', 'presenceBurst',
    'baseCooldownMs', 'spacingJitterMs', 'maxCooldownMs', 'cooldownJitterMs', 'strikeResetAfterMs', 'maxEligibilityWaitMs']) },
  { title: 'Limits: messages', collapsed: true, description: LIMITS_DESCRIPTION, ids: limitIds('privateMessageSafety', ['privateSpacingMs', 'privateIntervalMs',
    'privateBurst', 'personIntervalMs', 'personBurst', 'newPersonIntervalMs', 'newPersonBurst', 'newPersonSpacingMs',
    'groupMessageSpacingMs', 'groupMessageIntervalMs', 'groupMessageBurst', 'groupChatIntervalMs', 'groupChatBurst', 'spacingJitterMs', 'throttlePauseMs',
    'maxThrottlePauseMs', 'strikeResetAfterMs', 'requesterWindowMs', 'newcomerWindowMs', 'maxInlineWaitMs']) }
];
