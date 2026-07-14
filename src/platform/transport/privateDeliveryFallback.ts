import type { PrivateDeliveryFallback } from './transportTypes';

export function normalizePrivateDeliveryFallback(
  fallback: PrivateDeliveryFallback | undefined
): PrivateDeliveryFallback | undefined {
  if (!fallback?.chatId.endsWith('@g.us')) {
    return undefined;
  }
  const mentionedWids = normalizeMentionWids(fallback.mentionedWids);
  if (mentionedWids.length === 0) {
    return undefined;
  }
  return {
    chatId: fallback.chatId.trim(),
    mentionedWids,
    ...(fallback.quotedMessageId?.trim() ? { quotedMessageId: fallback.quotedMessageId.trim() } : {})
  };
}

export function formatPrivateDeliveryFallbackText(text: string, mentionedWids: string[]): string {
  const mentionPrefix = normalizeMentionWids(mentionedWids)
    .map((wid) => `@${wid.split('@')[0]}`)
    .join(' ')
    .trim();
  return [mentionPrefix, text.trim()].filter(Boolean).join(' ');
}

function normalizeMentionWids(mentionedWids: string[]): string[] {
  return [...new Set(mentionedWids.map((wid) => wid.trim()).filter(Boolean))];
}
