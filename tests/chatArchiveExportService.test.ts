import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveExportService, type ChatArchiveSearchResult } from '../src/platform/chatArchive';

describe('ChatArchiveExportService', () => {
  it('exports the full retained chat as readable HTML by default', async () => {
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

    const document = await service.exportChat({ actorWid: 'member@c.us', chatId: 'group@g.us' });

    expect(document).toMatchObject({
      filename: 'launch-group-archive.html',
      mimeType: 'text/html; charset=utf-8',
      messageCount: 2,
      chatTitle: 'Launch Group',
      format: 'html'
    });
    expect(document.buffer.toString('utf8')).toContain('<h1>Launch Group</h1>');
    expect(document.buffer.toString('utf8')).toContain('Alice Display (alice@c.us)');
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
    expect(document.buffer.toString('utf8')).toContain('Alice Display (alice@c.us): excerpt');
    expect(archive.listMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'group@g.us', since, until }));
  });

  it('renders retained media download links on messages and in a media tab', async () => {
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
        }]
      })])
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      mediaBaseUrl: 'https://console.example'
    });

    const html = document.buffer.toString('utf8');
    expect(document.filename).toBe('launch-group-archive.html');
    expect(document.mimeType).toBe('text/html; charset=utf-8');
    expect(html).toContain('Media (1)');
    expect(html).toContain('photo.jpg, image/jpeg, 1.0 KiB, sha256:abc123, retention:INDEFINITE');
    const link = 'https://console.example/api/v1/chat/archive/media/media-1/download';
    expect(html.match(new RegExp(link, 'g'))?.length).toBe(2);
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
    authorDisplayName: 'Alice Display',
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
