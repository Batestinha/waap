import type { NormalizedMessage } from './transportTypes';

const PLACEHOLDER_TEXT = new Set(['[text]', '[unknown]']);
const TEXTUAL_MESSAGE_TYPES = new Set(['chat', 'text', 'unknown']);

type PlaceholderMessageInput = Pick<NormalizedMessage,
  'fromMe' |
  'type' |
  'body' |
  'displayText' |
  'hasMedia' |
  'decodeStatus'
>;

export function normalizeTransportText(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

export function isTransportUndecodedPlaceholder(message: PlaceholderMessageInput): boolean {
  if (message.decodeStatus === 'undecoded-placeholder') {
    return true;
  }
  if (message.fromMe || message.hasMedia) {
    return false;
  }
  const type = message.type.trim().toLowerCase();
  if (!TEXTUAL_MESSAGE_TYPES.has(type)) {
    return false;
  }
  const body = normalizeTransportText(message.body);
  const displayText = normalizeTransportText(message.displayText);
  return PLACEHOLDER_TEXT.has(body) || PLACEHOLDER_TEXT.has(displayText);
}

export function transportDecodeStatus(message: PlaceholderMessageInput): NormalizedMessage['decodeStatus'] {
  return isTransportUndecodedPlaceholder(message) ? 'undecoded-placeholder' : 'decoded';
}
