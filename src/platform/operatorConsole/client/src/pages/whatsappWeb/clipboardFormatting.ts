const markers: Readonly<Record<string, string>> = {
  B: '*', STRONG: '*', I: '_', EM: '_', S: '~', STRIKE: '~', DEL: '~', CODE: '`', PRE: '```'
};

const ignored = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'SVG', 'MATH']);
const blocks = new Set(['DIV', 'P', 'UL', 'OL', 'BLOCKQUOTE', 'PRE']);

export function formatWhatsAppPaste(html: string, text: string): string {
  if (!html || html.length > 65_536) return text;
  const template = document.createElement('template');
  template.innerHTML = html;

  function render(node: Node, active = new Set<string>(), depth = 0): string {
    if (depth > 64) return '';
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const element = node as Element;
    const tag = element.tagName.toUpperCase();
    if (ignored.has(tag)) return '';
    if (tag === 'BR') return '\n';
    const marker = markers[tag];
    const nested = marker ? new Set([...active, marker]) : active;
    let value = Array.from(element.childNodes, child => render(child, nested, depth + 1)).join('');
    if (tag === 'A') {
      const href = webLink(element.getAttribute('href') ?? '');
      if (href && value.trim() !== href) value = value.trim() ? value + ' (' + href + ')' : href;
    }
    if (marker && !active.has(marker) && value.trim() && !value.includes(marker)) {
      value = value.replace(/^(\s*)([\s\S]*?\S)(\s*)$/u, (_, before, content, after) => before + marker + content + marker + after);
    }
    if (tag === 'LI') {
      const parent = element.parentElement;
      const prefix = parent?.tagName === 'OL'
        ? (Array.from(parent.children).indexOf(element) + 1) + '. '
        : '- ';
      return prefix + value.trim() + '\n';
    }
    if (tag === 'BLOCKQUOTE') value = value.trim().split('\n').map(line => '> ' + line).join('\n');
    return blocks.has(tag) ? value.replace(/\n*$/u, '') + '\n' : value;
  }

  return Array.from(template.content.childNodes, node => render(node)).join('').trimEnd() || text;
}

export function webLink(value: string): string | undefined {
  if (!value || value.length > 2048) return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href;
  } catch {
    // Invalid or non-web URL.
  }
}

export function pasteCommands(value: string): { kind: 'insertText'; text: string }[] {
  const commands: { kind: 'insertText'; text: string }[] = [];
  let text = '';
  for (const character of value) {
    if (commands.length * 2000 + text.length + character.length > 65_536) break;
    if (text.length + character.length > 2000) {
      commands.push({ kind: 'insertText', text });
      text = '';
    }
    text += character;
  }
  if (text) commands.push({ kind: 'insertText', text });
  return commands;
}
