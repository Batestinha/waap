export type ChatArchiveDisposition =
  | 'user_content'
  | 'semantic_system'
  | 'technical_hidden'
  | 'unsupported_diagnostic';

export type ChatArchiveDiagnosticReason =
  | 'technical_message_type'
  | 'empty_unknown'
  | 'empty_text_shell'
  | 'album_envelope'
  | 'object_update_shell'
  | 'missing_media'
  | 'incomplete_structured_object'
  | 'unsupported_provider_object';

export interface ChatArchiveRowDisposition {
  disposition: ChatArchiveDisposition;
  reason?: ChatArchiveDiagnosticReason | undefined;
}

export interface ChatArchiveVisibilityInput {
  messageType: string;
  bodyText: string;
  hasMedia: boolean;
  media?: unknown | readonly unknown[] | undefined;
  payload?: { kind: string } | undefined;
  objectView?: { kind: string } | undefined;
  pollState?: { options?: readonly unknown[] | undefined } | undefined;
  archiveDisposition?: ChatArchiveDisposition | undefined;
  archiveDiagnosticType?: string | null | undefined;
}

const SEMANTIC_SYSTEM_MESSAGE_TYPES = new Set([
  'disappearing',
  'disappearing_message',
  'disappearing_messages',
  'disappearing_mode',
  'ephemeral_setting',
  'ephemeral_setting_change',
  'message_deleted',
  'pin',
  'keep_in_chat',
  'unkeep_in_chat',
  'pin_in_chat',
  'pin_in_chat_message',
  'pin_message',
  'reaction',
  'revoked',
  'unpin',
  'unpin_in_chat',
  'unpin_message'
]);

const TECHNICAL_MESSAGE_TYPES = new Set([
  'app_state_sync_key_share',
  'ciphertext',
  'debug',
  'device_sent',
  'device_sent_message',
  'e2e_notification',
  'gp2',
  'history_sync_notification',
  'initial_security_notification_setting_sync',
  'media_notify',
  'medianotify',
  'message_history_bundle',
  'multi_device_sync',
  'notification',
  'protocol',
  'protocol_message',
  'protocolmessage',
  'sender_key_distribution',
  'sender_key_distribution_message',
  'senderkeydistributionmessage',
  'system'
]);

const MEDIA_MESSAGE_TYPES = new Set([
  'audio',
  'document',
  'image',
  'media',
  'ptt',
  'sticker',
  'video'
]);

const TEXT_MESSAGE_TYPES = new Set([
  'conversation',
  'extended_text',
  'extended_text_message',
  'extendedtextmessage',
  'text'
]);

const EMPTY_UNKNOWN_BODY_TOKENS = new Set([
  '',
  'text',
  'unknown'
]);

const EMPTY_ALBUM_BODY_TOKENS = new Set([
  '',
  'album',
  'media'
]);

const EMPTY_POLL_BODY_TOKENS = new Set([
  '',
  'poll',
  'poll creation',
  'poll update'
]);

/**
 * Classifies whether an archived row belongs in user-facing projections such
 * as the operator transcript and exported history. The durable archive ledger
 * remains untouched so hidden transport rows can still be diagnosed or
 * replayed later.
 */
export function classifyChatArchiveRow(
  row: ChatArchiveVisibilityInput
): ChatArchiveRowDisposition {
  if (row.archiveDisposition) {
    return {
      disposition: row.archiveDisposition,
      ...(row.archiveDiagnosticType
        ? { reason: diagnosticReason(row.archiveDiagnosticType) }
        : {})
    };
  }
  const messageType = normalizeChatArchiveMessageType(row.messageType);
  if (SEMANTIC_SYSTEM_MESSAGE_TYPES.has(messageType)) {
    return { disposition: 'semantic_system' };
  }
  if (TECHNICAL_MESSAGE_TYPES.has(messageType)) {
    return { disposition: 'technical_hidden', reason: 'technical_message_type' };
  }
  if (messageType === 'poll_update') {
    return { disposition: 'technical_hidden', reason: 'object_update_shell' };
  }
  if (hasStructuredContent(row) || hasRetainedMedia(row)) {
    return { disposition: 'user_content' };
  }

  const bodyToken = normalizedBracketToken(row.bodyText);
  if (messageType === 'unknown' && EMPTY_UNKNOWN_BODY_TOKENS.has(bodyToken)) {
    return { disposition: 'unsupported_diagnostic', reason: 'empty_unknown' };
  }
  if (messageType === 'unknown' && isBracketPlaceholder(row.bodyText)) {
    return { disposition: 'unsupported_diagnostic', reason: 'unsupported_provider_object' };
  }
  if (messageType === 'album' && EMPTY_ALBUM_BODY_TOKENS.has(bodyToken)) {
    return { disposition: 'technical_hidden', reason: 'album_envelope' };
  }
  if (messageType === 'poll' && EMPTY_POLL_BODY_TOKENS.has(bodyToken)) {
    return { disposition: 'unsupported_diagnostic', reason: 'incomplete_structured_object' };
  }
  if (
    (messageType === 'poll_creation' && EMPTY_POLL_BODY_TOKENS.has(bodyToken))
    || (messageType === 'location' && ['', 'location'].includes(bodyToken))
  ) {
    return { disposition: 'unsupported_diagnostic', reason: 'incomplete_structured_object' };
  }
  if (TEXT_MESSAGE_TYPES.has(messageType) && row.bodyText.trim() === '') {
    return { disposition: 'technical_hidden', reason: 'empty_text_shell' };
  }
  if (MEDIA_MESSAGE_TYPES.has(messageType) && row.bodyText.trim() === '') {
    return { disposition: 'unsupported_diagnostic', reason: 'missing_media' };
  }
  if (row.objectView?.kind === 'unsupported' && !hasMeaningfulBody(row.bodyText)) {
    return { disposition: 'unsupported_diagnostic', reason: 'unsupported_provider_object' };
  }
  return { disposition: 'user_content' };
}

export function isChatArchiveRowVisible(row: ChatArchiveVisibilityInput): boolean {
  const disposition = classifyChatArchiveRow(row).disposition;
  return disposition === 'user_content' || disposition === 'semantic_system';
}

export const classifyChatArchiveRowVisibility = classifyChatArchiveRow;

export function normalizeChatArchiveMessageType(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-z0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function hasStructuredContent(row: ChatArchiveVisibilityInput): boolean {
  return row.payload !== undefined
    || (row.objectView !== undefined && row.objectView.kind !== 'unsupported')
    || Boolean(row.pollState?.options?.length);
}

function hasRetainedMedia(row: ChatArchiveVisibilityInput): boolean {
  return row.hasMedia
    || (row.media !== undefined
      && (Array.isArray(row.media) ? row.media.length > 0 : Boolean(row.media)));
}

function normalizedBracketToken(value: string): string {
  const normalized = value.trim().toLowerCase();
  const match = /^\[([^\]\r\n]+)\]$/.exec(normalized);
  return (match?.[1] ?? normalized)
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function isBracketPlaceholder(value: string): boolean {
  return /^\[[^\]\r\n]+\]$/.test(value.trim());
}

function hasMeaningfulBody(value: string): boolean {
  const normalized = value.trim();
  return normalized.length > 0 && !isBracketPlaceholder(normalized);
}

function diagnosticReason(value: string): ChatArchiveDiagnosticReason {
  const normalized = value.split(':', 1)[0];
  switch (normalized) {
    case 'technical_message_type':
    case 'empty_unknown':
    case 'empty_text_shell':
    case 'album_envelope':
    case 'object_update_shell':
    case 'missing_media':
    case 'incomplete_structured_object':
    case 'unsupported_provider_object':
      return normalized;
    case 'missing_payload':
      return 'incomplete_structured_object';
    default:
      return 'unsupported_provider_object';
  }
}
