/**
 * Composer helpers for WhatsApp's own text formatting. The message is sent as
 * typed; WhatsApp clients render the markers, so formatting is only text edits.
 */
export type ComposerFormat = 'bold' | 'italic' | 'strike' | 'monospace' | 'code' | 'quote' | 'bullet' | 'numbered';

export interface ComposerEdit {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

const inlineMarkers: Partial<Record<ComposerFormat, string>> = { bold: '*', italic: '_', strike: '~', monospace: '```', code: '`' };

/** WhatsApp Web / Desktop shortcuts: Ctrl/⌘+B, Ctrl/⌘+I, Ctrl/⌘+Shift+X, Ctrl/⌘+Shift+M. */
export function composerShortcut(event: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): ComposerFormat | undefined {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return undefined;
  const key = event.key.toLowerCase();
  if (!event.shiftKey && key === 'b') return 'bold';
  if (!event.shiftKey && key === 'i') return 'italic';
  if (event.shiftKey && key === 'x') return 'strike';
  if (event.shiftKey && key === 'm') return 'monospace';
  return undefined;
}

export function applyComposerFormat(value: string, start: number, end: number, format: ComposerFormat): ComposerEdit {
  const marker = inlineMarkers[format];
  return marker ? wrapSelection(value, Math.min(start, end), Math.max(start, end), marker) : prefixLines(value, Math.min(start, end), Math.max(start, end), format);
}

function wrapSelection(value: string, rawStart: number, rawEnd: number, marker: string): ComposerEdit {
  let start = rawStart;
  let end = rawEnd;
  // Markers must touch the words, so leave surrounding spaces outside them.
  while (start < end && /\s/u.test(value[start]!)) start += 1;
  while (end > start && /\s/u.test(value[end - 1]!)) end -= 1;
  const size = marker.length;
  if (start === end) {
    return { value: `${value.slice(0, start)}${marker}${marker}${value.slice(end)}`, selectionStart: start + size, selectionEnd: start + size };
  }
  if (value.slice(start - size, start) === marker && value.slice(end, end + size) === marker) {
    return { value: `${value.slice(0, start - size)}${value.slice(start, end)}${value.slice(end + size)}`, selectionStart: start - size, selectionEnd: end - size };
  }
  const selected = value.slice(start, end);
  if (selected.length > 2 * size && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(size, -size);
    return { value: `${value.slice(0, start)}${inner}${value.slice(end)}`, selectionStart: start, selectionEnd: start + inner.length };
  }
  // Bold, italic, strikethrough and inline code never cross a line in WhatsApp; wrap each line.
  const wrapped = marker === '```'
    ? `${marker}${selected}${marker}`
    : selected.split('\n').map((line) => {
      const content = line.trim();
      if (!content) return line;
      const lead = line.slice(0, line.indexOf(content));
      return `${lead}${marker}${content}${marker}${line.slice(lead.length + content.length)}`;
    }).join('\n');
  const single = !selected.includes('\n') || marker === '```';
  return {
    value: `${value.slice(0, start)}${wrapped}${value.slice(end)}`,
    selectionStart: single ? start + size : start,
    selectionEnd: single ? start + size + selected.length : start + wrapped.length
  };
}

function prefixLines(value: string, start: number, end: number, format: ComposerFormat): ComposerEdit {
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const nextBreak = value.indexOf('\n', end > start && value[end - 1] === '\n' ? end - 1 : end);
  const lineEnd = nextBreak < 0 ? value.length : nextBreak;
  const lines = value.slice(lineStart, lineEnd).split('\n');
  const pattern = format === 'quote' ? /^> / : format === 'bullet' ? /^[*-] / : /^\d{1,9}\. /;
  const filled = lines.filter((line) => line.trim());
  const remove = filled.length > 0 && filled.every((line) => pattern.test(line));
  let number = 0;
  const next = lines.map((line) => {
    if (remove) return line.replace(pattern, '');
    if (!line.trim() && lines.length > 1) return line;
    number += 1;
    const prefix = format === 'quote' ? '> ' : format === 'bullet' ? '- ' : `${number}. `;
    return `${prefix}${line.replace(pattern, '')}`;
  }).join('\n');
  return {
    value: `${value.slice(0, lineStart)}${next}${value.slice(lineEnd)}`,
    selectionStart: start === end ? lineStart + next.length : lineStart,
    selectionEnd: lineStart + next.length
  };
}
