import type { SendTextOptions } from '../../../packages/plugin-sdk/src/transport';
import { splitTransportText } from '../transport/textChunking';
import { paginateResolvedTemplate, type ResolvedTemplateMessage, type ResolvedTemplateSegment } from '../../../packages/plugin-sdk/src/templates';

/** Split an already resolved body without reparsing template source or splitting a mention. */
export function paginateInlineMentionMessage(message: ResolvedTemplateMessage, limit = 3500): ResolvedTemplateMessage[] {
  const tokens = new Map<string, ResolvedTemplateSegment>();
  for (const wid of message.mentionedWids ?? []) {
    const text = `@${wid.split('@')[0]}`;
    tokens.set(text, { text, mentionedWids: [...(tokens.get(text)?.mentionedWids ?? []), wid], atomic: true });
  }
  for (const group of message.groupMentions ?? []) {
    const text = `@${group.groupJid}`;
    tokens.set(text, { text, groupMentions: [group], atomic: true });
  }
  if (message.mentionAll) tokens.set('@all', { text: '@all', mentionAll: true, atomic: true });
  if (!tokens.size) return paginateResolvedTemplate([{ text: message.text }], limit);
  const pattern = [...tokens.keys()].sort((a, b) => b.length - a.length)
    .map(token => token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
  const segments: ResolvedTemplateSegment[] = [];
  let offset = 0;
  for (const match of message.text.matchAll(new RegExp(`(?:${pattern})(?![A-Za-z0-9_])`, 'gu'))) {
    segments.push({ text: message.text.slice(offset, match.index) }, tokens.get(match[0])!);
    offset = match.index + match[0].length;
  }
  segments.push({ text: message.text.slice(offset) });
  return paginateResolvedTemplate(segments, limit);
}

/** Legacy receipts retain their original chunk boundaries and metadata. */
export function splitTemplateTransportText(text: string, options?: SendTextOptions): Array<{ text: string; options?: SendTextOptions | undefined }> {
  if (!options?.inlineMentions) return splitTransportText(text).map(chunk => ({ text: chunk, options }));
  const { mentionedWids: _people, mentionAll: _all, groupMentions: _groups, ...otherOptions } = options;
  return paginateInlineMentionMessage({ ...options, text }).map(({ text: chunk, ...mentions }) => ({ text: chunk, options: { ...otherOptions, ...mentions } }));
}
