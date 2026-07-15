import {
  optionalQuotePolicy,
  requiredQuotePolicy,
  type PrivateDeliveryFallback,
  type QuotePolicy
} from './transportTypes';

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
    ...(normalizeQuotePolicy(fallback.quotePolicy) ? { quotePolicy: normalizeQuotePolicy(fallback.quotePolicy) } : {}),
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

function normalizeQuotePolicy(policy: QuotePolicy | undefined): QuotePolicy | undefined {
  if (!policy) {
    return undefined;
  }
  if (policy.mode === 'none') {
    return policy.reason.trim() ? { mode: 'none', reason: policy.reason.trim() } : undefined;
  }
  const messageId = policy.messageId.trim();
  if (!messageId) {
    return undefined;
  }
  return policy.mode === 'required'
    ? requiredQuotePolicy(messageId, policy.sourceChatId?.trim(), policy.reason?.trim())
    : optionalQuotePolicy(messageId, policy.sourceChatId?.trim(), policy.reason?.trim());
}
