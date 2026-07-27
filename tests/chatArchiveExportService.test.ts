import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveExportService, type ChatArchiveSearchResult } from '../src/platform/chatArchive';

describe('ChatArchiveExportService', () => {
  it('exports the full retained chat as readable PDF by default', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => [{
        chatId: 'group@g.us',
        chatDisplayName: 'Launch Group',
        context: 'group',
        archivedMessageCount: 2,
        firstMessageAt: messageAt(0),
        lastMessageAt: messageAt(1),
        retired: true,
        communityDisplayName: 'Main Community'
      }]),
      listMessages: vi.fn(async (_input: unknown) => [message('one'), message('two')])
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const pdfRenderer = vi.fn(async (html: string) => Buffer.from(`%PDF-FAKE\n${html}`));
    const service = new ChatArchiveExportService(archive as never, access as never, pdfRenderer);

    const document = await service.exportChat({ actorWid: 'member@c.us', chatId: 'group@g.us' });

    expect(document).toMatchObject({
      filename: 'launch-group-archive.pdf',
      mimeType: 'application/pdf',
      messageCount: 2,
      messageTypeCounts: { chat: 2 },
      placeholderMessageTypeCounts: {},
      chatTitle: 'Launch Group',
      format: 'pdf'
    });
    expect(document.buffer.toString('utf8')).toContain('%PDF-FAKE');
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('<h1>Launch Group</h1>'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('Alice Display (wid: alice@c.us, lid: alice-device@lid)'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('one'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('two'));
    expect(access.canReadChat).toHaveBeenCalledWith('member@c.us', 'group@g.us', undefined);
    expect(archive.listMessages.mock.calls[0]?.[0]).not.toHaveProperty('limit');
  });

  it('retains system messages in exports while reporting their message types', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => []),
      listMessages: vi.fn(async (_input: unknown) => [
        message('[text]', { messageType: 'text' }),
        message('[e2e notification]', { messageType: 'e2e_notification' })
      ])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never,
      async (html) => Buffer.from(html)
    );

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'pdf'
    });

    expect(document.messageCount).toBe(2);
    expect(document.messageTypeCounts).toEqual({
      text: 1,
      e2e_notification: 1
    });
    expect(document.placeholderMessageTypeCounts).toEqual({ text: 1 });
    expect(document.buffer.toString('utf8')).toContain('[text]');
    expect(document.buffer.toString('utf8')).toContain('[e2e notification]');
  });

  it('exports the full retained chat as readable HTML when requested', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => [{
        chatId: 'group@g.us',
        chatDisplayName: 'Launch Group',
        context: 'group',
        archivedMessageCount: 2,
        firstMessageAt: messageAt(0),
        lastMessageAt: messageAt(1),
        retired: true,
        communityDisplayName: 'Main Community'
      }]),
      listMessages: vi.fn(async (_input: unknown) => [message('one'), message('two')])
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    const document = await service.exportChat({ actorWid: 'member@c.us', chatId: 'group@g.us', format: 'html' });

    expect(document).toMatchObject({
      filename: 'launch-group-archive.html',
      mimeType: 'text/html; charset=utf-8',
      messageCount: 2,
      chatTitle: 'Launch Group',
      format: 'html'
    });
    expect(document.buffer.toString('utf8')).toContain('<h1>Launch Group</h1>');
    expect(document.buffer.toString('utf8')).toContain('Alice Display (wid: alice@c.us, lid: alice-device@lid)');
    expect(document.buffer.toString('utf8')).toContain('one');
    expect(document.buffer.toString('utf8')).toContain('two');
    expect(access.canReadChat).toHaveBeenCalledWith('member@c.us', 'group@g.us', undefined);
    expect(archive.listMessages.mock.calls[0]?.[0]).not.toHaveProperty('limit');
  });

  it('applies excerpt dates and format without adding stricter export authorization', async () => {
    const since = new Date('2026-06-01T00:00:00.000Z');
    const until = new Date('2026-06-02T00:00:00.000Z');
    const archive = {
      listChats: vi.fn(async (_input: unknown) => []),
      listMessages: vi.fn(async (_input: unknown) => [message('excerpt')])
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    const document = await service.exportChat({ actorWid: 'member@c.us', chatId: 'group@g.us', format: 'txt', since, until });

    expect(document.filename).toBe('group-g.us-archive.txt');
    expect(document.buffer.toString('utf8')).toContain('Since: 2026-06-01T00:00:00.000Z');
    expect(document.buffer.toString('utf8')).toContain('Alice Display (wid: alice@c.us, lid: alice-device@lid): excerpt');
    expect(archive.listMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'group@g.us', since, until }));
  });

  it('embeds retained media in self-contained HTML and marks metadata-only media', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => [{
        chatId: 'group@g.us',
        chatDisplayName: 'Launch Group',
        context: 'group',
        archivedMessageCount: 1,
        firstMessageAt: messageAt(0),
        lastMessageAt: messageAt(0),
        retired: false
      }]),
      listMessages: vi.fn(async (_input: unknown) => [message('photo', {
        messageType: 'image',
        hasMedia: true,
        media: [{
          id: 'media-1',
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 1024,
          sha256: 'abc123',
          retentionClass: 'INDEFINITE',
          storedAt: messageAt(0),
          hasBinary: true
        }, {
          id: 'media-2',
          filename: 'voice.ogg',
          mimeType: 'audio/ogg',
          sizeBytes: 8,
          sha256: 'def456',
          retentionClass: 'INDEFINITE',
          storedAt: messageAt(0),
          hasBinary: true
        }, {
          id: 'media-3',
          filename: 'missing.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 2048,
          sha256: 'ghi789',
          retentionClass: 'METADATA_ONLY',
          storedAt: messageAt(0),
          hasBinary: false
        }]
      })]),
      getMediaDownload: vi.fn(async (mediaId: string) => {
        if (mediaId === 'media-1') {
          return {
            media: {
              id: 'media-1',
              filename: 'photo.jpg',
              mimeType: 'image/jpeg',
              sizeBytes: 1024,
              sha256: 'abc123',
              retentionClass: 'INDEFINITE',
              storedAt: messageAt(0),
              hasBinary: true
            },
            chatId: 'group@g.us',
            buffer: Buffer.from('photo')
          };
        }
        if (mediaId === 'media-2') {
          return {
            media: {
              id: 'media-2',
              filename: 'voice.ogg',
              mimeType: 'audio/ogg',
              sizeBytes: 8,
              sha256: 'def456',
              retentionClass: 'INDEFINITE',
              storedAt: messageAt(0),
              hasBinary: true
            },
            chatId: 'group@g.us',
            buffer: Buffer.from('voice')
          };
        }
        return null;
      })
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    });

    const html = document.buffer.toString('utf8');
    expect(document.filename).toBe('launch-group-archive.html');
    expect(document.mimeType).toBe('text/html; charset=utf-8');
    expect(html).toContain('Media (3)');
    expect(html).toContain('photo.jpg, image/jpeg, 1.0 KiB, sha256:abc123, retention:INDEFINITE');
    expect(html).toContain('src="data:image/jpeg;base64,cGhvdG8="');
    expect(html).toContain('<audio controls src="data:audio/ogg;base64,dm9pY2U=">');
    expect(html).toContain('missing.jpg, image/jpeg, 2.0 KiB, sha256:ghi789, metadata only');
    expect(html).toContain('Binary not retained');
    expect(html).not.toContain('/api/v1/chat/archive/media/media-1/download');
  });

  it('rejects unreadable chats before rendering export content', async () => {
    const archive = {
      listChats: vi.fn(),
      listMessages: vi.fn()
    };
    const access = { canReadChat: vi.fn(async () => false) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    await expect(service.exportChat({ actorWid: 'member@c.us', chatId: 'secret@g.us' }))
      .rejects.toThrow('You do not have access to that archived chat.');
    expect(archive.listMessages).not.toHaveBeenCalled();
  });
});

function message(bodyText: string, overrides: Partial<ChatArchiveSearchResult> = {}): ChatArchiveSearchResult {
  return {
    searchDocumentId: `search-${bodyText}`,
    waMessageId: `row-${bodyText}`,
    waMsgId: `msg-${bodyText}`,
    chatId: 'group@g.us',
    chatDisplayName: 'Launch Group',
    groupId: 'group-1',
    authorWid: 'alice@c.us',
    authorIdentity: {
      displayName: 'Alice Display',
      wids: ['alice@c.us'],
      lids: ['alice-device@lid'],
      aliases: ['alice@c.us', 'alice-device@lid']
    },
    fromMe: false,
    timestamp: messageAt(bodyText === 'one' ? 0 : 1),
    messageType: 'chat',
    bodyText,
    mentionedWids: [],
    quotedMsgId: null,
    hasMedia: false,
    ...overrides
  };
}

function messageAt(index: number): Date {
  return new Date(`2026-06-01T10:0${index}:00.000Z`);
}
