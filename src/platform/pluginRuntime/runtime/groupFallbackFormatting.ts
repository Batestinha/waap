import type { TransportFile } from '../../transport/transportTypes';
import {
  formatPrivateDeliveryFallbackText,
  normalizePrivateDeliveryFallback
} from '../../transport/privateDeliveryFallback';

export interface TextDocumentGroupFallbackShape {
  chatId: string;
  text?: string | undefined;
  file: TransportFile;
  quotedMessageId?: string | undefined;
}

export function textDocumentGroupFallbackKey(input: TextDocumentGroupFallbackShape): string {
  return JSON.stringify({
    chatId: input.chatId,
    text: input.text?.trim() ?? '',
    filename: input.file.filename,
    mimeType: input.file.mimeType,
    ...(input.quotedMessageId ? { quotedMessageId: input.quotedMessageId } : {}),
    ...(input.file.path ? { path: input.file.path } : {})
  });
}

export function formatGroupFallbackMentionText(text: string | undefined, mentionedWids: string[]): string {
  return formatPrivateDeliveryFallbackText(text ?? '', mentionedWids);
}

export function normalizeGroupFallbackMentionWids(mentionedWids: string[]): string[] {
  return normalizePrivateDeliveryFallback({ chatId: 'fallback@g.us', mentionedWids })?.mentionedWids ?? [];
}
