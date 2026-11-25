import { describe, expect, it } from 'vitest';
import { attachmentPreviewItems } from '../../../src/platform/operatorConsole/client/src/builders/attachmentPreview';

describe('saved attachment previews', () => {
  it('shows the sticker image and every sticker in a pack', () => {
    expect(attachmentPreviewItems('bot-1', {
      kind: 'sticker', mediaId: '11111111-1111-4111-8111-111111111111', filename: 'favorite-sticker.webp', mimeType: 'image/webp'
    })).toEqual([{
      id: '11111111-1111-4111-8111-111111111111',
      url: '/api/v1/whatsapp/attachments/11111111-1111-4111-8111-111111111111?runtimeBindingId=bot-1',
      label: 'favorite-sticker.webp',
      kind: 'image'
    }]);
    expect(attachmentPreviewItems('bot-1', {
      kind: 'sticker-pack', packName: 'Linha', packMediaIds: ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']
    }).map(item => item.label)).toEqual(['Linha, sticker 1', 'Linha, sticker 2']);
    expect(attachmentPreviewItems('bot-1', { kind: 'poll' })).toEqual([]);
  });
});
