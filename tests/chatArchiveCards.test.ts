import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveExportService, type ChatArchiveSearchResult } from '../src/platform/chatArchive';
import { buildChatArchiveObjectView } from '../src/platform/chatArchive/chatArchiveObjectView';
import { classifyChatArchiveRow, isChatArchiveRowVisible } from '../src/platform/chatArchive/chatArchiveVisibility';
import type { NormalizedMessagePayload } from '../src/platform/transport/transportTypes';

const packPayload: NormalizedMessagePayload = {
  version: 1,
  kind: 'sticker_pack',
  stickerPack: {
    name: 'Sticker Thief',
    publisher: 'Topo & Maré',
    description: 'Ridge walk',
    caption: 'look',
    thumbnailFileName: 'thumbnail.jpg',
    stickers: [
      { fileName: 'a.webp', emoji: '🌲' },
      { fileName: 'b.webp', emoji: '🏔', animated: true },
      { fileName: 'a.webp', emoji: '🌲' }
    ]
  }
};

describe('archive cards', () => {
  it('renders one deferred sticker image per pack entry and no zip', async () => {
    const objectView = buildChatArchiveObjectView({
      messageType: 'sticker_pack',
      payload: packPayload,
      media: [
        media('thumb', 'thumbnail.jpg', 'image/jpeg'),
        media('sticker-a', 'a.webp', 'image/webp'),
        media('sticker-b', 'b.webp', 'image/webp')
      ]
    });
    expect(objectView?.kind).toBe('sticker_pack');
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'group@g.us',
      chatTitle: 'Packs',
      format: 'html',
      presentation: 'embedded',
      deferredMedia: true,
      messages: [row('look', {
        messageType: 'sticker_pack',
        payload: packPayload,
        hasMedia: true,
        objectView,
        media: [
          media('thumb', 'thumbnail.jpg', 'image/jpeg'),
          media('sticker-a', 'a.webp', 'image/webp'),
          media('sticker-b', 'b.webp', 'image/webp')
        ]
      })]
    })).buffer.toString();

    expect(html).toContain('Sticker Thief');
    expect(html).not.toContain('Sticker pack · Sticker Thief');
    expect(html).toContain('View sticker pack');
    expect(html).toContain('3 stickers');
    expect(html).toContain('Created by Topo &amp; Maré');
    expect(html).not.toContain('Topo &amp; Maré · 3 stickers');
    expect(html).toContain('details.sticker-pack:not([open]) > :not(summary) { display: none; }');
    expect(html).toContain("type: 'send-sticker-pack'");
    expect(html).toContain('sticker-pack-sheet-open');
    expect(html).toContain('details.sticker-pack.sticker-pack-sheet-open > .sticker-pack-sheet { position: absolute; inset: 0; display: flex; flex-direction: column; min-height: 0; gap: 0; padding: 0; overflow: hidden; }');
    expect(html).toContain('details.sticker-pack.sticker-pack-sheet-open .sticker-pack-send { position: absolute; z-index: 2; left: 12px; right: 12px; bottom: 12px; width: auto; margin: 0; min-height: 44px; border-radius: 10px; }');
    expect(html).toContain('details.sticker-pack.sticker-pack-sheet-open { inset: 0; height: 100dvh; width: 100%; border: 0; border-radius: 0; box-shadow: none; }');
    expect(html).toContain('inset: 8px; bottom: 0; height: calc(100dvh - 8px)');
    expect(html).toContain('A enviar…');
    expect(html).toContain('Sending…');
    expect(html).toContain("message.type === 'send-sticker-pack-result'");
    expect(html).toContain('const clearPackSelection = (pack) => {');
    expect(html).toContain('} else clearPackSelection(details);');
    expect(html).toContain("type: 'sticker-sheet'");
    expect(occurrences(html, 'data-archive-media-id="sticker-a"')).toBe(4);
    expect(occurrences(html, 'data-archive-media-id="sticker-b"')).toBe(2);
    expect(occurrences(html, 'data-archive-media-id="thumb"')).toBe(0);
    expect(html).not.toContain('data-archive-host-action="send-sticker-pack"');
    expect(html.toLowerCase()).not.toContain('.zip');
    const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>'));
    expect(summary).toContain('Sticker Thief');
    expect(summary).toContain('View sticker pack');
    expect(summary).toContain('3 stickers');
    expect(summary).toContain('12:00');
    expect(summary).toContain('data-archive-media-id="sticker-a"');
    expect(summary).toContain('data-archive-media-id="sticker-b"');
    expect(summary).not.toContain('sticker-pack-grid');
    expect(summary).not.toContain('Created by');
    expect(summary).not.toContain('send-sticker-pack');
    const card = html.slice(html.indexOf('<details class="sticker-pack"'), html.indexOf('</details>'));
    expect(card).not.toContain('href=');
    expect(card).not.toContain('download=');
  });

  it('opens the full pack and offers send only when every retained WebP can be sent', async () => {
    const sha = (name: string) => name.repeat(64);
    const payload: NormalizedMessagePayload = {
      version: 1,
      kind: 'sticker_pack',
      stickerPack: {
        name: 'Linha',
        publisher: 'Topo & Maré',
        stickers: [{ fileName: 'a.webp' }, { fileName: 'b.webp', lottie: true }]
      }
    };
    const kept = [
      media('first', 'a.webp', 'image/webp', sha('a')),
      media('second', 'b.webp', 'image/webp', sha('b'))
    ];
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Packs', format: 'html', presentation: 'embedded', deferredMedia: true, locale: 'pt-PT',
      messages: [row('linha', { messageType: 'sticker_pack', payload, hasMedia: true, objectView: buildChatArchiveObjectView({ messageType: 'sticker_pack', payload, media: kept }), media: kept })]
    })).buffer.toString();
    const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>'));
    const opened = html.slice(html.indexOf('sticker-pack-sheet'), html.indexOf('</details>'));
    expect(summary).toContain('Linha');
    expect(summary).toContain('Ver pacote de autocolantes');
    expect(summary).toContain('2 autocolantes');
    expect(summary).toContain('data-archive-media-id="first"');
    expect(summary).not.toContain('sticker-choice');
    expect(summary).not.toContain('send-sticker-pack');
    expect(opened).toContain('Criado por Topo &amp; Maré');
    expect(opened).toContain('data-archive-media-id="second"');
    expect(opened).toContain('data-archive-sticker-id="first"');
    expect(opened).not.toContain('data-archive-sticker-id="second"');
    expect(opened).toContain('Lottie');
    expect(opened).toContain('data-archive-host-action="send-sticker-pack" data-archive-message-id="search-linha"');
    expect(opened).toContain('Envia-me este pacote de autocolantes');
    expect(opened).toContain('Envia-me os autocolantes selecionados');

    const broken = {
      ...payload,
      stickerPack: { ...payload.stickerPack, stickers: [{ fileName: 'missing.webp' }] }
    };
    const refused = (await service.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Packs', format: 'html', presentation: 'embedded', deferredMedia: true,
      messages: [row('missing', { messageType: 'sticker_pack', payload: broken, hasMedia: true, objectView: buildChatArchiveObjectView({ messageType: 'sticker_pack', payload: broken, media: kept }), media: kept })]
    })).buffer.toString();
    expect(refused).not.toContain('data-archive-host-action="send-sticker-pack"');
  });

  it('keeps the pack sheet on the operator console and does not offer send', async () => {
    const sha = (name: string) => name.repeat(64);
    const payload: NormalizedMessagePayload = {
      version: 1,
      kind: 'sticker_pack',
      stickerPack: { name: 'Linha', publisher: 'Topo & Maré', stickers: [{ fileName: 'a.webp' }, { fileName: 'b.webp' }] }
    };
    const kept = [
      media('first', 'a.webp', 'image/webp', sha('a')),
      media('second', 'b.webp', 'image/webp', sha('b'))
    ];
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Packs', format: 'html', presentation: 'embedded', deferredMedia: true, locale: 'pt-PT',
      offerStickerSend: false,
      messages: [row('linha', { messageType: 'sticker_pack', payload, hasMedia: true, objectView: buildChatArchiveObjectView({ messageType: 'sticker_pack', payload, media: kept }), media: kept })]
    })).buffer.toString();
    const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>'));
    const opened = html.slice(html.indexOf('sticker-pack-sheet'), html.indexOf('</details>'));
    expect(summary).toContain('Ver pacote de autocolantes');
    expect(summary).toContain('Linha');
    expect(opened).toContain('sticker-pack-grid');
    expect(opened).toContain('data-archive-media-id="first"');
    expect(opened).toContain('data-archive-media-id="second"');
    // The stylesheet and frame script always know the class; no selectable sticker button is rendered.
    expect(html).not.toContain('class="sticker-choice"');
    expect(html).not.toContain('data-archive-host-action="send-sticker-pack"');
    expect(html).not.toContain('Envia-me este pacote de autocolantes');
    expect(html).not.toContain('Envia-me os autocolantes selecionados');
  });

  it('renders a video sticker so the open pack can play it', async () => {
    const payload: NormalizedMessagePayload = {
      version: 1,
      kind: 'sticker_pack',
      stickerPack: { name: 'Motion', stickers: [{ fileName: 'clip.mp4', animated: true }, { fileName: 'a.webp' }] }
    };
    const kept = [
      media('clip', 'clip.mp4', 'video/mp4', 'd'.repeat(64)),
      media('still', 'a.webp', 'image/webp', 'a'.repeat(64))
    ];
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Packs', format: 'html', presentation: 'embedded', deferredMedia: true,
      messages: [row('motion', { messageType: 'sticker_pack', payload, hasMedia: true, objectView: buildChatArchiveObjectView({ messageType: 'sticker_pack', payload, media: kept }), media: kept })]
    })).buffer.toString();
    const card = html.slice(html.indexOf('<details class="sticker-pack"'), html.indexOf('</details>'));
    const video = card.slice(card.indexOf('<video class="sticker-video"'), card.indexOf('</video>'));
    expect(video).toContain('data-archive-media-id="clip"');
    expect(video).toContain('autoplay');
    expect(video).toContain('loop');
    expect(video).toContain('muted');
    expect(video).toContain('playsinline');
    expect(video).not.toContain('controls');
    expect(card).toContain('data-archive-media-id="still"');
    expect(card).not.toContain('sticker-choice');
    expect(card).not.toContain('data-archive-host-action="send-sticker-pack"');
  });

  it('does not add a send control to a historical pack with no payload and no media', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Packs', format: 'html', presentation: 'embedded', deferredMedia: true,
      messages: [row('old', {
        messageType: 'sticker_pack', hasMedia: false, payload: undefined,
        objectView: buildChatArchiveObjectView({
          messageType: 'sticker_pack',
          payload: { version: 1, kind: 'sticker_pack', stickerPack: { name: 'Old pack', stickers: [] } }
        }),
        media: []
      })]
    })).buffer.toString();
    expect(html).toContain('Sticker pack · Old pack');
    expect(html).not.toContain('data-archive-host-action="send-sticker-pack"');
    expect(html).not.toContain('class="sticker-grid"');
  });

  it('embeds pack images in the pdf and keeps the name and count', async () => {
    const objectView = buildChatArchiveObjectView({
      messageType: 'sticker_pack',
      payload: packPayload,
      media: [media('sticker-a', 'a.webp', 'image/webp'), media('sticker-b', 'b.webp', 'image/webp')]
    });
    // PDF previews are decoded and re-encoded with bounded pixels, so the stickers must be real images.
    const sticker = await sharp({ create: { width: 2, height: 2, channels: 3, background: { r: 88, g: 197, b: 157 } } }).webp().toBuffer();
    const archive = {
      getMediaDownload: vi.fn(async (id: string) => ({
        buffer: sticker,
        media: { mimeType: 'image/webp', filename: `${id}.webp` }
      }))
    };
    const service = new ChatArchiveExportService(archive as never, {} as never, async (html) => Buffer.from(html));
    const pdf = (await service.exportAuthorizedMessages({
      chatId: 'group@g.us',
      chatTitle: 'Packs',
      format: 'pdf',
      messages: [row('look', {
        messageType: 'sticker_pack',
        payload: packPayload,
        hasMedia: true,
        objectView,
        media: [media('sticker-a', 'a.webp', 'image/webp'), media('sticker-b', 'b.webp', 'image/webp')]
      })]
    })).buffer.toString();
    expect(pdf).toContain('Sticker pack · Sticker Thief');
    expect(pdf).toContain('3 stickers');
    expect(pdf).toContain('data:image/webp;base64,');
    expect(pdf).not.toContain('data-archive-media-id');
    expect(pdf.toLowerCase()).not.toContain('.zip');
  });

  it('keeps a named pack with no bytes visible', () => {
    const payload: NormalizedMessagePayload = {
      version: 1,
      kind: 'sticker_pack',
      stickerPack: { name: 'Sticker Thief', stickers: [] }
    };
    const rowInput = {
      messageType: 'sticker_pack',
      bodyText: '',
      hasMedia: false,
      payload
    };
    expect(classifyChatArchiveRow(rowInput)).toEqual({ disposition: 'user_content' });
    expect(isChatArchiveRowVisible(rowInput)).toBe(true);
    expect(classifyChatArchiveRow(rowInput).reason).not.toBe('missing_media');
  });

  it('renders prompt, invite, call and product cards without secrets', async () => {
    const cards = [
      row('Pick one', {
        messageType: 'buttons',
        payload: { version: 1, kind: 'prompt', prompt: { controlType: 'buttons', text: 'Pick one', options: ['Yes'] } },
        objectView: buildChatArchiveObjectView({
          messageType: 'buttons',
          payload: { version: 1, kind: 'prompt', prompt: { controlType: 'buttons', text: 'Pick one', options: ['Yes'] } }
        })
      }),
      row('Choose', {
        messageType: 'list',
        payload: { version: 1, kind: 'prompt', prompt: { controlType: 'list', title: 'Menu', text: 'Choose', options: ['Soup'] } },
        objectView: buildChatArchiveObjectView({
          messageType: 'list',
          payload: { version: 1, kind: 'prompt', prompt: { controlType: 'list', title: 'Menu', text: 'Choose', options: ['Soup'] } }
        })
      }),
      row('come along', {
        messageType: 'group_invite',
        payload: { version: 1, kind: 'group_invite', groupInvite: { groupName: 'Sunday walk', caption: 'come along' } },
        objectView: buildChatArchiveObjectView({
          messageType: 'group_invite',
          payload: { version: 1, kind: 'group_invite', groupInvite: { groupName: 'Sunday walk', caption: 'come along' } }
        })
      }),
      row('Video call · missed', {
        messageType: 'call_log',
        payload: { version: 1, kind: 'call_log', callLog: { callType: 'video', outcome: 'missed', durationSeconds: 12 } },
        objectView: buildChatArchiveObjectView({
          messageType: 'call_log',
          payload: { version: 1, kind: 'call_log', callLog: { callType: 'video', outcome: 'missed', durationSeconds: 12 } }
        })
      }),
      row('Rope', {
        messageType: 'product',
        payload: { version: 1, kind: 'product', product: { title: 'Rope', description: '30 m', price: '1.99 EUR' } },
        objectView: buildChatArchiveObjectView({
          messageType: 'product',
          payload: { version: 1, kind: 'product', product: { title: 'Rope', description: '30 m', price: '1.99 EUR' } }
        })
      })
    ];
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'group@g.us',
      chatTitle: 'Cards',
      format: 'html',
      presentation: 'embedded',
      deferredMedia: true,
      messages: cards
    })).buffer.toString();
    expect(html).toContain('Buttons');
    expect(html).toContain('Yes');
    expect(html).toContain('Soup');
    expect(html).toContain('Group invite · Sunday walk');
    expect(html).toContain('Video call');
    expect(html).toContain('missed');
    expect(html).toContain('Product · Rope');
    expect(html).toContain('1.99 EUR');
    expect(html).not.toContain('INVITECODE123');
    expect(html).not.toContain('15551212@s.whatsapp.net');
    expect(html).not.toContain('order-token-secret');
  });
});

function row(bodyText: string, overrides: Partial<ChatArchiveSearchResult> = {}): ChatArchiveSearchResult {
  return {
    searchDocumentId: `search-${bodyText}`,
    waMessageId: `row-${bodyText}`,
    waMsgId: `msg-${bodyText}`,
    chatId: 'group@g.us',
    chatDisplayName: 'Launch Group',
    groupId: 'group-1',
    authorWid: 'alice@c.us',
    authorIdentity: {
      identityId: 'identity-alice',
      displayName: 'Alice',
      wids: ['alice@c.us'],
      lids: [],
      aliases: []
    },
    fromMe: false,
    timestamp: new Date('2026-11-23T12:00:00.000Z'),
    messageType: 'chat',
    bodyText,
    mentions: [],
    reactions: [],
    objectStateEvents: [],
    hasMedia: false,
    ...overrides
  };
}

function media(id: string, filename: string, mimeType: string, sha256 = `${id}-hash`): NonNullable<ChatArchiveSearchResult['media']>[number] {
  return {
    id,
    filename,
    mimeType,
    sizeBytes: 4,
    sha256,
    retentionClass: 'INDEFINITE',
    storedAt: new Date('2026-11-23T12:00:00.000Z'),
    hasBinary: true
  };
}

function occurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}
