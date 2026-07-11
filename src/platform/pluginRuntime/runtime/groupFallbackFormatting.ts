import type { TransportFile } from '../../transport/transportTypes';

export interface TextDocumentGroupFallbackShape {
  chatId: string;
  text?: string | undefined;
  file: TransportFile;
}

export function textDocumentGroupFallbackKey(input: TextDocumentGroupFallbackShape): string {
  return JSON.stringify({
    chatId: input.chatId,
    text: input.text?.trim() ?? '',
    filename: input.file.filename,
    mimeType: input.file.mimeType,
    ...(input.file.path ? { path: input.file.path } : {})
  });
}

export function formatGroupFallbackMentionText(text: string | undefined, mentionedWids: string[]): string {
  const mentionPrefix = normalizeGroupFallbackMentionWids(mentionedWids)
    .map((wid) => `@${wid.split('@')[0]}`)
    .join(' ')
    .trim();
  const cleanText = text?.trim() ?? '';
  return [mentionPrefix, cleanText].filter(Boolean).join(' ');
}

export function normalizeGroupFallbackMentionWids(mentionedWids: string[]): string[] {
  return [...new Set(mentionedWids.map((wid) => wid.trim()).filter(Boolean))];
}
