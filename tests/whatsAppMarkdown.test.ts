import { describe, expect, it } from 'vitest';
import { whatsAppTextFromMarkdown } from '../src/platform/whatsapp/whatsAppMarkdown';

describe('whatsAppTextFromMarkdown', () => {
  it('rewrites Markdown-only syntax into WhatsApp formatting', () => {
    expect(whatsAppTextFromMarkdown('## Next **Saturday** climb\nBring ~~ropes~~ __shoes__ and ***chalk***.')).toBe('*Next Saturday climb*\nBring ~ropes~ *shoes* and *_chalk_*.');
    expect(whatsAppTextFromMarkdown('See [the forecast](https://example.com/w?a=1) or [https://x.pt](https://x.pt).')).toBe('See the forecast (https://example.com/w?a=1) or https://x.pt.');
    expect(whatsAppTextFromMarkdown('+ one\n  + two')).toBe('- one\n  - two');
    expect(whatsAppTextFromMarkdown('```ts\nconst a = **b**;\n```')).toBe('```\nconst a = **b**;\n```');
  });

  it('leaves WhatsApp formatting and plain text unchanged', () => {
    for (const text of ['*bold* _italic_ ~strike~ `**code**`', '- item\n* item\n1. item\n> quote', 'snake__case__name', '2**3**4 is 2·3·4? no', 'Olá! Até sábado.'])
      expect(whatsAppTextFromMarkdown(text)).toBe(text);
  });
});
