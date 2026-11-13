/**
 * Language models answer in Markdown even when asked not to. WhatsApp shows
 * Markdown-only syntax as raw symbols, so outgoing model text is rewritten into
 * WhatsApp's own formatting. Text that is already WhatsApp formatting (a single
 * *bold*, _italic_, ~strike~, ```monospace```, `code`, "- " lists, "> " quotes)
 * is left unchanged.
 */
export function whatsAppTextFromMarkdown(text: string): string {
  const parts = text.split(/(```[\s\S]*?```)/u);
  return parts.map((part, index) => {
    if (index % 2 === 1) {
      // A Markdown fence's language tag would show inside the monospace block.
      return part.replace(/^```[A-Za-z0-9_+.#-]{1,20}\n/u, '```\n');
    }
    return part.split('\n').map(markdownLine).join('\n');
  }).join('');
}

function markdownLine(line: string): string {
  const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line);
  if (heading) {
    const content = inlineMarkdown(heading[1]!.replace(/\*\*/gu, '')).replace(/^\*(.+)\*$/u, '$1');
    return `*${content}*`;
  }
  const bullet = /^(\s*)\+\s+/u.exec(line);
  const body = bullet ? `${bullet[1]}- ${line.slice(bullet[0].length)}` : line;
  return inlineMarkdown(body);
}

function inlineMarkdown(line: string): string {
  return line.split(/(`[^`\n]+`)/u).map((segment, index) => index % 2 === 1 ? segment : segment
    .replace(/!\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/gu, (_, alt: string, url: string) => (alt.trim() ? `${alt.trim()}: ${url}` : url))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gu, (_, label: string, url: string) => (label.trim() === url ? url : `${label.trim()} (${url})`))
    .replace(/(?<![\p{L}\p{N}])\*\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*\*(?![\p{L}\p{N}])/gu, '*_$1_*')
    .replace(/(?<![\p{L}\p{N}])\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*(?![\p{L}\p{N}])/gu, '*$1*')
    .replace(/(?<![\p{L}\p{N}_])__(?=\S)([^_\n]+?)(?<=\S)__(?![\p{L}\p{N}_])/gu, '*$1*')
    .replace(/(?<![\p{L}\p{N}])~~(?=\S)([^~\n]+?)(?<=\S)~~(?![\p{L}\p{N}])/gu, '~$1~')
  ).join('');
}
