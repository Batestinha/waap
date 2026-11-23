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

    expect(html).toContain('Sticker pack · Sticker Thief');
    expect(html).toContain('Topo &amp; Maré · 3 stickers');
    expect(html).toContain('Animated');
    expect(occurrences(html, 'data-archive-media-id="sticker-a"')).toBe(2);
    expect(occurrences(html, 'data-archive-media-id="sticker-b"')).toBe(1);
    expect(occurrences(html, 'data-archive-media-id="thumb"')).toBe(1);
    expect(html.toLowerCase()).not.toContain('.zip');
    const card = html.slice(html.indexOf('class="object-card"'), html.indexOf('sticker-grid') + 'sticker-grid'.length);
    expect(card).not.toContain('href=');
    expect(card).not.toContain('download=');
  });

  it('embeds pack images in the pdf and keeps the name and count', async () => {
    const objectView = buildChatArchiveObjectView({
      messageType: 'sticker_pack',
      payload: packPayload,
      media: [media('sticker-a', 'a.webp', 'image/webp'), media('sticker-b', 'b.webp', 'image/webp')]
    });
    const archive = {
      getMediaDownload: vi.fn(async (id: string) => ({
        buffer: Buffer.from(id),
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

function media(id: string, filename: string, mimeType: string): NonNullable<ChatArchiveSearchResult['media']>[number] {
  return {
    id,
    filename,
    mimeType,
    sizeBytes: 4,
    sha256: `${id}-hash`,
    retentionClass: 'INDEFINITE',
    storedAt: new Date('2026-11-23T12:00:00.000Z'),
    hasBinary: true
  };
}

function occurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}
