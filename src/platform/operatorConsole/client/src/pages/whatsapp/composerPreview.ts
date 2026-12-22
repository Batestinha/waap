import { parseWhatsAppText, type WhatsAppInline } from '../../../../../integrations/archiveFormatting';

const markers = { bold: '*', italic: '_', strike: '~', monospace: '```', code: '`' };
const styles = {
  bold: 'font-weight: 700;',
  italic: 'font-style: italic;',
  strike: 'text-decoration: line-through;',
  monospace: 'font-family: var(--composer-monospace);',
  code: 'font-family: var(--composer-monospace);',
};
const markerStyle = 'color: var(--console-text-muted);';

export interface ComposerPreviewRun {
  start: number;
  end: number;
  style: string;
}

/** Recover source offsets from the archive parser's tokens, including its hidden markers. */
export function composerPreview(text: string): ComposerPreviewRun[] {
  const runs: ComposerPreviewRun[] = [];
  let start = 0;
  function add(length: number, style: string) {
    if (!length) return;
    const end = start + length;
    const previous = runs.at(-1);
    if (previous?.style === style) previous.end = end;
    else runs.push({ start, end, style });
    start = end;
  }
  function inline(tokens: WhatsAppInline[], style: string) {
    for (const token of tokens) {
      if (token.type === 'text' || token.type === 'link') {
        add(token.text.length, style);
        continue;
      }
      const marker = markers[token.type];
      const innerStyle = style + styles[token.type];
      add(marker.length, style + markerStyle);
      if ('children' in token) inline(token.children, innerStyle);
      else add(token.text.length, innerStyle);
      add(marker.length, style + markerStyle);
    }
  }
  for (const [index, line] of parseWhatsAppText(text, { links: false }).entries()) {
    if (index) add(1, '');
    if (line.type !== 'text') {
      const prefix = line.type === 'numbered' ? /^\d{1,9}\. /u.exec(text.slice(start))?.[0].length ?? 0 : 2;
      add(prefix, markerStyle);
    }
    inline(line.content, '');
  }
  return runs;
}
