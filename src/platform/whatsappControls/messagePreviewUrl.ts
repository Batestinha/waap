import { parseWhatsAppInline, type WhatsAppInline } from '@topomare/archive-ui/whatsapp-format';

// The WhatsApp daemon applies these limits to UTF-8 bytes.
export const messagePreviewLimits = { url: 2048, title: 512, description: 2048 } as const;

export function parsePreviewUrl(value: string): URL | undefined {
  if (value.length > messagePreviewLimits.url || !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) ||
      /[\s\\\x00-\x1f\x7f]/u.test(value) || new TextEncoder().encode(value).length > messagePreviewLimits.url) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password) return url;
  } catch { /* Invalid URL. */ }
}

export function* messagePreviewUrls(text: string): Generator<string> {
  function* links(tokens: WhatsAppInline[]): Generator<string> {
    for (const token of tokens) {
      if (token.type === 'link' && /^https:\/\//i.test(token.text)) yield token.text;
      else if ('children' in token) yield* links(token.children);
    }
  }
  yield* links(parseWhatsAppInline(text));
}
