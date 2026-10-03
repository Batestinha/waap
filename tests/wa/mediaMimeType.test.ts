import { describe, expect, it } from 'vitest';
import { whatsappOutboundMimeType } from '../../src/platform/transport/mediaMimeType';

describe('whatsappOutboundMimeType', () => {
  it('removes MIME parameters before passing media metadata to WhatsApp providers', () => {
    expect(whatsappOutboundMimeType('text/html; charset=utf-8')).toBe('text/html');
    expect(whatsappOutboundMimeType(' IMAGE/JPEG ; name=photo.jpg')).toBe('image/jpeg');
    expect(whatsappOutboundMimeType('')).toBe('application/octet-stream');
  });
});
