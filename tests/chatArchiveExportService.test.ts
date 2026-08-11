import { describe, expect, it, vi } from 'vitest';
import {
  assertChatArchiveExportRenderCharacters,
  assertChatArchiveExportSize,
  ChatArchiveExportMessageLimitError,
  ChatArchiveExportRenderLimitError,
  ChatArchiveExportService,
  ChatArchiveExportTooLargeError,
  MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS,
  type ChatArchiveExportSummary,
  type ChatArchiveSearchResult
} from '../src/platform/chatArchive';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../src/platform/transport/transportFileLoader';

describe('ChatArchiveExportService', () => {
  it('accepts exactly 100 MiB and rejects one byte more without allocating export fixtures', () => {
    const summary: ChatArchiveExportSummary = {
      filename: 'launch-group-archive.html',
      mimeType: 'text/html; charset=utf-8',
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      messageCount: 42,
      chatTitle: 'Launch Group',
      format: 'html'
    };

    expect(() => assertChatArchiveExportSize(summary, OUTBOUND_DOCUMENT_MAX_BYTES)).not.toThrow();
    expect(() => assertChatArchiveExportSize({
      ...summary,
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1
    }, OUTBOUND_DOCUMENT_MAX_BYTES)).toThrow(ChatArchiveExportTooLargeError);
  });

  it('reports rendered export metadata on typed oversized failures', async () => {
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('one'), message('two')])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never,
      vi.fn(async () => Buffer.from('12345'))
    );

    await expect(service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'pdf',
      maxBytes: 4
    })).rejects.toMatchObject({
      code: 'archive_export_too_large',
      filename: 'launch-group-archive.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 5,
      maxBytes: 4,
      messageCount: 2,
      chatTitle: 'Launch Group',
      format: 'pdf'
    });
  });

  it('rejects the default complete export before loading rows when the synchronous message limit is exceeded', async () => {
    const listMessages = vi.fn();
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({ messageCount: 20_001, bodyCharacterCount: 500_000 })),
      listMessages
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const exportPromise = service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    });
    await expect(exportPromise).rejects.toBeInstanceOf(ChatArchiveExportMessageLimitError);
    await expect(exportPromise).rejects.toMatchObject({
      code: 'archive_export_message_limit_exceeded',
      statusCode: 422,
      filename: 'launch-group-archive.html',
      totalMessageCount: 20_001,
      maxMessages: 20_000
    });
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('keeps the newest bounded rows and records exact partial coverage when truncating oldest messages', async () => {
    const archived = ['zero', 'one', 'two', 'three'].map((bodyText, index) => message(bodyText, {
      searchDocumentId: `search-${index}`,
      waMessageId: `row-${index}`,
      waMsgId: `msg-${index}`,
      timestamp: messageAt(index)
    }));
    const listMessages = vi.fn(async (input: { order?: 'asc' | 'desc'; limit?: number }) => {
      const ordered = input.order === 'desc' ? [...archived].reverse() : archived;
      return input.limit === undefined ? ordered : ordered.slice(0, input.limit);
    });
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({ messageCount: 4, bodyCharacterCount: 15 })),
      listMessages
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json',
      maxMessages: 2,
      overflowStrategy: 'truncate_oldest'
    });

    expect(document).toMatchObject({
      filename: 'launch-group-archive-partial.json',
      messageCount: 2,
      coverage: {
        completeness: 'partial',
        totalMessageCount: 4,
        includedMessageCount: 2,
        omittedMessageCount: 2,
        includedRange: {
          firstMessageAt: messageAt(2),
          lastMessageAt: messageAt(3)
        },
        omittedRange: {
          firstMessageAt: messageAt(0),
          lastMessageAt: messageAt(1)
        },
        overflowStrategy: 'truncate_oldest'
      }
    });
    const exported = JSON.parse(document.buffer.toString('utf8')) as {
      coverage: Record<string, unknown>;
      messages: Array<{ id: string }>;
    };
    expect(exported.coverage).toMatchObject({
      completeness: 'partial',
      totalMessageCount: 4,
      includedMessageCount: 2,
      omittedMessageCount: 2,
      includedRange: {
        firstMessageAt: messageAt(2).toISOString(),
        lastMessageAt: messageAt(3).toISOString()
      },
      omittedRange: {
        firstMessageAt: messageAt(0).toISOString(),
        lastMessageAt: messageAt(1).toISOString()
      },
      overflowStrategy: 'truncate_oldest'
    });
    expect(exported.messages.map((entry) => entry.id)).toEqual(['msg-2', 'msg-3']);
    expect(listMessages).toHaveBeenNthCalledWith(1, expect.objectContaining({
      excludeHidden: true,
      includeTimelineEventTargets: false,
      limit: 3,
      order: 'desc'
    }));
    expect(listMessages).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 1, order: 'asc' }));
  });

  it.each(['html', 'txt', 'json', 'pdf'] as const)(
    'labels newest-message truncation and coverage inside %s documents',
    async (format) => {
      const archived = ['zero', 'one', 'two', 'three'].map((bodyText, index) => message(bodyText, {
        searchDocumentId: `search-${index}`,
        waMessageId: `row-${index}`,
        waMsgId: `msg-${index}`,
        timestamp: messageAt(index)
      }));
      const archive = {
        listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
        measureMessages: vi.fn(async () => ({ messageCount: 4, bodyCharacterCount: 15 })),
        listMessages: vi.fn(async (input: { order?: 'asc' | 'desc'; limit?: number }) => {
          const ordered = input.order === 'desc' ? [...archived].reverse() : archived;
          return input.limit === undefined ? ordered : ordered.slice(0, input.limit);
        })
      };
      const service = new ChatArchiveExportService(
        archive as never,
        { canReadChat: vi.fn(async () => true) } as never,
        async (html) => Buffer.from(html)
      );

      const document = await service.exportChat({
        actorWid: 'member@c.us',
        chatId: 'group@g.us',
        format,
        maxMessages: 2,
        overflowStrategy: 'truncate_newest'
      });

      expect(document.filename).toBe(`launch-group-archive-partial.${format}`);
      expect(document.coverage).toMatchObject({
        completeness: 'partial',
        totalMessageCount: 4,
        includedMessageCount: 2,
        omittedMessageCount: 2,
        includedRange: {
          firstMessageAt: messageAt(0),
          lastMessageAt: messageAt(1)
        },
        omittedRange: {
          firstMessageAt: messageAt(2),
          lastMessageAt: messageAt(3)
        },
        overflowStrategy: 'truncate_newest'
      });
      const rendered = document.buffer.toString('utf8');
      if (format === 'json') {
        const exported = JSON.parse(rendered) as { coverage: Record<string, unknown> };
        expect(exported.coverage).toMatchObject({
          completeness: 'partial',
          includedMessageCount: 2,
          omittedMessageCount: 2,
          overflowStrategy: 'truncate_newest'
        });
      } else {
        expect(rendered).toContain('Partial archive');
        expect(rendered).toContain('Included messages: 2 of 4');
        expect(rendered).toContain('Omitted messages: 2');
        expect(rendered).toContain(`${messageAt(0).toISOString()} to ${messageAt(1).toISOString()}`);
        expect(rendered).toContain(`${messageAt(2).toISOString()} to ${messageAt(3).toISOString()}`);
        expect(rendered).toContain('Newest messages omitted; oldest messages included');
      }
    }
  );

  it.each(['html', 'txt', 'json', 'pdf'] as const)(
    'records complete coverage inside %s documents',
    async (format) => {
      const archive = {
        listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
        listMessages: vi.fn(async () => [message('one'), message('two')])
      };
      const service = new ChatArchiveExportService(
        archive as never,
        { canReadChat: vi.fn(async () => true) } as never,
        async (html) => Buffer.from(html)
      );

      const document = await service.exportChat({
        actorWid: 'member@c.us',
        chatId: 'group@g.us',
        format
      });

      expect(document.coverage).toMatchObject({
        completeness: 'complete',
        totalMessageCount: 2,
        includedMessageCount: 2,
        omittedMessageCount: 0,
        omittedRange: null,
        overflowStrategy: null
      });
      const rendered = document.buffer.toString('utf8');
      if (format === 'json') {
        expect(JSON.parse(rendered)).toMatchObject({
          coverage: {
            completeness: 'complete',
            totalMessageCount: 2,
            includedMessageCount: 2,
            omittedMessageCount: 0
          }
        });
      } else {
        expect(rendered).toContain('Completeness: Complete');
        expect(rendered).toContain('Included messages: 2 of 2');
        expect(rendered).toContain('Omitted messages: 0');
        expect(rendered).toContain('Omitted range: None');
      }
    }
  );

  it('rejects unsafe render estimates before loading message rows', async () => {
    const listMessages = vi.fn();
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({
        messageCount: 1,
        bodyCharacterCount: MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS
      })),
      listMessages
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    await expect(service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).rejects.toMatchObject({
      code: 'archive_export_render_limit_exceeded',
      statusCode: 413,
      messageCount: 1,
      maxEstimatedCharacters: MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS
    });
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('converts native string-length failures into a typed export error', async () => {
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('one')])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never,
      vi.fn(async () => {
        throw new RangeError('Invalid string length');
      })
    );

    await expect(service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'pdf'
    })).rejects.toBeInstanceOf(ChatArchiveExportRenderLimitError);
  });

  it('validates explicit render limits', () => {
    expect(() => assertChatArchiveExportRenderCharacters({
      filename: 'archive.html',
      mimeType: 'text/html',
      chatTitle: 'Archive',
      format: 'html',
      messageCount: 1,
      estimatedCharacters: 11,
      maxEstimatedCharacters: 10
    })).toThrow(ChatArchiveExportRenderLimitError);
  });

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
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('Alice Display'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('background: #0b141a'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('one'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('two'));
    expect(access.canReadChat).toHaveBeenCalledWith('member@c.us', 'group@g.us', undefined);
    expect(archive.listMessages.mock.calls[0]?.[0]).not.toHaveProperty('limit');
  });

  it('omits technical and incomplete rows from mixed exports and aligns summary counts', async () => {
    const structuredPoll = message('[poll]', {
      waMsgId: 'structured-poll',
      messageType: 'poll_creation',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Lunch?',
          options: [{ id: 'yes', name: 'Yes', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      },
      objectView: {
        kind: 'poll',
        question: 'Lunch?',
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: false,
        totalVoters: 0,
        options: [{ id: 'yes', name: 'Yes', ordinal: 1, voteCount: 0, voters: [] }]
      }
    });
    const archive = {
      listChats: vi.fn(async (_input: unknown) => []),
      listMessages: vi.fn(async (_input: unknown) => [
        message('hello', { waMsgId: 'visible-chat' }),
        message('[protocol]', { waMsgId: 'hidden-protocol', messageType: 'protocol' }),
        message('[message history bundle]', {
          waMsgId: 'hidden-history-bundle',
          messageType: 'message_history_bundle'
        }),
        message('[unknown]', { waMsgId: 'hidden-unknown', messageType: 'unknown' }),
        message('[album]', { waMsgId: 'hidden-album', messageType: 'album' }),
        message('[poll]', { waMsgId: 'hidden-poll', messageType: 'poll' }),
        message('[poll update]', { waMsgId: 'hidden-poll-update', messageType: 'poll_update' }),
        message('', { waMsgId: 'hidden-text', messageType: 'text' }),
        message('[location]', { waMsgId: 'hidden-location', messageType: 'location' }),
        message('This message was deleted', {
          waMsgId: 'visible-deletion',
          messageType: 'message_deleted'
        }),
        message('Disappearing messages were set to 7 days', {
          waMsgId: 'visible-disappearing',
          messageType: 'disappearing_messages'
        }),
        message('[pin]', { waMsgId: 'visible-pin', messageType: 'pin_in_chat' }),
        message('Where should we meet?', {
          waMsgId: 'visible-incomplete-poll',
          messageType: 'poll_creation',
          objectView: { kind: 'unsupported', detectedType: 'poll_creation' }
        }),
        structuredPoll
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
      format: 'json'
    });

    expect(document.messageCount).toBe(6);
    expect(document.messageTypeCounts).toEqual({
      chat: 1,
      message_deleted: 1,
      disappearing_messages: 1,
      pin_in_chat: 1,
      poll_creation: 2
    });
    expect(document.placeholderMessageTypeCounts).toEqual({});
    const exported = JSON.parse(document.buffer.toString('utf8')) as {
      messageCount: number;
      timelineEntryCount: number;
      messages: Array<{ id: string; direction: string }>;
    };
    expect(exported.messageCount).toBe(6);
    expect(exported.timelineEntryCount).toBe(6);
    expect(exported.messages.map((entry) => entry.id)).toHaveLength(6);
    expect(exported.messages.map((entry) => entry.id)).toEqual(expect.arrayContaining([
      'visible-chat',
      'visible-deletion',
      'visible-disappearing',
      'visible-pin',
      'visible-incomplete-poll',
      'structured-poll'
    ]));
    expect(exported.messages
      .filter((entry) => ['visible-deletion', 'visible-disappearing', 'visible-pin'].includes(entry.id))
      .map((entry) => entry.direction)).toEqual(['system', 'system', 'system']);
    expect(document.buffer.toString('utf8')).not.toContain('Unsupported WhatsApp object');
    expect(document.buffer.toString('utf8')).not.toContain('hidden-');
  });

  it('preserves literal bracketed user text instead of treating it as transport metadata', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => []),
      listMessages: vi.fn(async (_input: unknown) => [
        message('[text]', { waMsgId: 'literal-bracket-text', messageType: 'text' })
      ])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json'
    });

    expect(document.messageCount).toBe(1);
    expect(document.placeholderMessageTypeCounts).toEqual({});
    expect(document.buffer.toString('utf8')).toContain('[text]');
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
    expect(document.buffer.toString('utf8')).toContain('Alice Display');
    expect(document.buffer.toString('utf8')).toContain('--incoming: #202c33');
    expect(document.buffer.toString('utf8')).not.toContain('alice-device@lid');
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
    expect(document.buffer.toString('utf8')).toContain('Alice Display: excerpt');
    expect(archive.listMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'group@g.us', since, until }));
  });

  it('renders WhatsApp-style replies, readable mentions, reactions, and image captions', async () => {
    const archived = message('@87217984778477 porque a rocha tem este aspeto', {
      waMsgId: 'image-message',
      authorWid: 'sender@c.us',
      authorIdentity: {
        identityId: 'identity-sender',
        displayName: 'Diogo Batista',
        wids: ['sender@c.us'],
        lids: ['118000720031768@lid'],
        aliases: ['sender@c.us', '118000720031768@lid']
      },
      mentions: [{
        wid: 'david@c.us',
        token: '@87217984778477',
        start: 0,
        length: 15,
        identity: {
          identityId: 'identity-david',
          displayName: 'David Vieira',
          wids: ['david@c.us'],
          lids: ['87217984778477@lid'],
          aliases: ['david@c.us', '87217984778477@lid']
        }
      }],
      replyTo: {
        messageId: 'question-message',
        authorWid: 'diogo@c.us',
        authorIdentity: {
          identityId: 'identity-diogo',
          displayName: 'Diogo Felicíssimo',
          wids: ['diogo@c.us'],
          lids: [],
          aliases: ['diogo@c.us']
        },
        messageType: 'chat',
        bodyText: 'Como é que é a rocha?',
        hasMedia: false
      },
      reactions: [{
        sourceMessageId: 'reaction-message',
        reactorWid: 'david@c.us',
        reactorIdentity: {
          identityId: 'identity-david',
          displayName: 'David Vieira',
          wids: ['david@c.us'],
          lids: ['87217984778477@lid'],
          aliases: ['david@c.us', '87217984778477@lid']
        },
        emoji: '👍',
        removed: false,
        timestamp: messageAt(1)
      }],
      messageType: 'image',
      hasMedia: true,
      media: [{
        id: 'media-image',
        filename: 'rocha.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 4,
        sha256: 'abcd',
        retentionClass: 'INDEFINITE',
        storedAt: messageAt(1),
        hasBinary: true
      }]
    });
    const legacyStickerReply = message('Isso explica tudo', {
      waMsgId: 'legacy-sticker-reply',
      replyTo: {
        messageId: 'sticker-message',
        authorWid: 'david@c.us',
        messageType: 'sticker',
        bodyText: '[sticker]',
        hasMedia: true
      }
    });
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Topo & Maré' }]),
      listMessages: vi.fn(async () => [archived, legacyStickerReply]),
      avatarDataUrlsForMessages: vi.fn(async () => new Map([
        ['identity-sender', 'data:image/jpeg;base64,c2VuZGVy'],
        ['identity-david', 'data:image/jpeg;base64,ZGF2aWQ=']
      ])),
      getMediaDownload: vi.fn(async () => ({
        media: archived.media?.[0],
        chatId: 'group@g.us',
        buffer: Buffer.from('rock')
      }))
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    expect(html).toContain('Diogo Felicíssimo');
    expect(html).toContain('Como é que é a rocha?');
    expect(html).toContain('title="David Vieira"');
    expect(html).toContain('David Vieira reacted to:');
    expect(html).toContain('class="reaction-event-lead"');
    expect(html).toContain('class="reaction-event-emoji">👍');
    expect(html).toContain('aria-label="Diogo Batista profile picture"');
    expect(html).toContain('aria-label="David Vieira profile picture"');
    expect(html).toContain('data:image/jpeg;base64,');
    expect(html).toContain('porque a rocha tem este aspeto');
    expect(html).not.toContain('[reaction]');
    expect(html).not.toContain('[image] porque a rocha tem este aspeto image/jpeg');
    expect(html).not.toContain('87217984778477@lid');
    expect(html).not.toContain('118000720031768@lid');
    expect(html).toContain('Attachment · Sticker');
    expect(html).not.toContain('[sticker]');
    expect(html).not.toContain('sha256:abcd');
    expect(html).not.toContain('retention:INDEFINITE');
  });

  it('renders a poll snapshot on the original message and every vote change as a timeline event', async () => {
    const poll = message('Where should we meet?', {
      waMsgId: 'poll-1',
      messageType: 'poll_creation',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Where should we meet?',
          options: [
            { id: 'beach', name: 'Beach', ordinal: 1 },
            { id: 'park', name: 'Park', ordinal: 2 }
          ],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      },
      objectStateEvents: [
        {
          id: 'vote-row-1',
          sourceWaMsgId: 'vote-1',
          targetWaMsgId: 'poll-1',
          eventKind: 'POLL_VOTE',
          actorWid: 'bob@c.us',
          actorIdentity: {
            identityId: 'identity-bob',
            displayName: 'Bob',
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          },
          payload: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'beach', name: 'Beach', ordinal: 1 }] },
          occurredAt: new Date('2026-06-01T10:01:00.000Z'),
          removed: false
        },
        {
          id: 'vote-row-2',
          sourceWaMsgId: 'vote-2',
          targetWaMsgId: 'poll-1',
          eventKind: 'POLL_VOTE',
          actorWid: 'bob@c.us',
          actorIdentity: {
            identityId: 'identity-bob',
            displayName: 'Bob',
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          },
          payload: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'park', name: 'Park', ordinal: 2 }] },
          occurredAt: new Date('2026-06-01T10:02:00.000Z'),
          removed: false
        },
        {
          id: 'vote-row-3',
          sourceWaMsgId: 'vote-3',
          targetWaMsgId: 'poll-1',
          eventKind: 'POLL_VOTE',
          actorWid: 'bob@c.us',
          actorIdentity: {
            identityId: 'identity-bob',
            displayName: 'Bob',
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          },
          payload: { version: 1, kind: 'poll_vote', selectedOptions: [] },
          occurredAt: new Date('2026-06-01T10:03:00.000Z'),
          removed: true
        }
      ],
      pollState: {
        votes: [],
        options: [
          { id: 'beach', name: 'Beach', ordinal: 1, voteCount: 0, voterWids: [] },
          { id: 'park', name: 'Park', ordinal: 2, voteCount: 0, voterWids: [] }
        ],
        totalVoters: 0,
        asOf: new Date('2026-06-01T10:04:00.000Z')
      },
      objectView: {
        kind: 'poll',
        question: 'Where should we meet?',
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: false,
        totalVoters: 0,
        asOf: '2026-06-01T10:04:00.000Z',
        options: [
          { id: 'beach', name: 'Beach', ordinal: 1, voteCount: 0, voters: [] },
          { id: 'park', name: 'Park', ordinal: 2, voteCount: 0, voters: [] }
        ]
      }
    });
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [poll])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');
    const json = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json'
    })).buffer.toString('utf8');
    const text = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'txt'
    })).buffer.toString('utf8');

    expect(html).toContain('Poll · Where should we meet?');
    expect(html).toContain('Beach</span><strong>0</strong>');
    expect(html).toContain('Bob voted on:');
    expect(html).toContain('Bob changed their vote on:');
    expect(html).toContain('Bob cleared a vote on:');
    expect(html).toContain('cleared vote');
    expect(text).toContain('Poll snapshot: 0 voters');
    expect(text).toContain('*Bob voted on:*\n  > Alice Display: Where should we meet?\n  Beach');
    expect(text).toContain('*Bob changed their vote on:*\n  > Alice Display: Where should we meet?\n  Park');
    expect(text).toContain('*Bob cleared a vote on:*\n  > Alice Display: Where should we meet?\n  cleared vote');
    expect(json).toContain('"kind": "poll"');
    expect(json).toContain('"sourceWaMsgId": "vote-1"');
  });

  it('pseudonymizes hidden poll event identifiers in JSON exports', async () => {
    const serializedSource = 'false_group@g.us_vote_alice@c.us';
    const poll = message('Private vote', {
      waMsgId: 'poll-private',
      authorWid: 'bot@c.us',
      authorIdentity: {
        identityId: 'identity-bot',
        displayName: 'Bot',
        wids: ['bot@c.us'],
        lids: [],
        aliases: ['bot@c.us']
      },
      fromMe: true,
      messageType: 'poll_creation',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Private vote',
          options: [{ id: 'yes', name: 'Yes', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: true
        }
      },
      objectStateEvents: [{
        id: 'vote-row-alice',
        sourceWaMsgId: serializedSource,
        targetWaMsgId: 'poll-private',
        eventKind: 'POLL_VOTE',
        actorWid: 'alice@c.us',
        actorIdentity: {
          identityId: 'identity-alice',
          displayName: 'Alice',
          wids: ['alice@c.us'],
          lids: [],
          aliases: ['alice@c.us']
        },
        payload: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'yes', name: 'Yes', ordinal: 1 }] },
        occurredAt: new Date('2026-06-01T10:01:00.000Z'),
        removed: false
      }],
      objectView: {
        kind: 'poll',
        question: 'Private vote',
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: true,
        totalVoters: 1,
        options: [{ id: 'yes', name: 'Yes', ordinal: 1, voteCount: 1, voters: [] }]
      }
    });
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [poll])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const json = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json'
    })).buffer.toString('utf8');

    expect(json).toMatch(/"id": "anonymous:[a-f0-9]{64}"/);
    expect(json).toMatch(/"sourceWaMsgId": "anonymous:[a-f0-9]{64}"/);
    expect(json.toLowerCase()).not.toContain('alice');
    expect(json).not.toContain(serializedSource);
  });

  it('embeds retained media without exposing storage metadata in the visual archive', async () => {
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
          filename: 'false_group@g.us_message.bin',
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
              filename: 'false_group@g.us_message.bin',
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
    expect(html).toContain('src="data:image/jpeg;base64,cGhvdG8="');
    expect(html).toContain('alt="Image"');
    expect(html).toContain('<audio controls preload="none" src="data:audio/ogg;base64,dm9pY2U=">');
    expect(html).toContain('Attachment not retained');
    expect(html).not.toContain('false_group@g.us_message.bin');
    expect(html).not.toContain('image/jpeg, 1.0 KiB');
    expect(html).not.toContain('sha256:');
    expect(html).not.toContain('retention:');
    expect(html).not.toContain('metadata only');
    expect(html).not.toContain('/api/v1/chat/archive/media/media-1/download');
  });

  it('links retained HTML media without reading binaries and escapes every lazy media URL', async () => {
    const retainedMedia = [{
      id: 'linked-image',
      filename: 'picture.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 5,
      sha256: 'image-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }, {
      id: 'linked-video',
      filename: 'movie.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 5,
      sha256: 'video-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }, {
      id: 'linked-audio',
      filename: 'voice.ogg',
      mimeType: 'audio/ogg',
      sizeBytes: 5,
      sha256: 'audio-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }, {
      id: 'linked-document',
      filename: 'notes.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 5,
      sha256: 'document-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }, {
      id: 'linked-svg',
      filename: 'vector.svg',
      mimeType: 'image/svg+xml',
      sizeBytes: 5,
      sha256: 'svg-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }];
    const getMediaDownload = vi.fn();
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('linked attachments', {
        messageType: 'document',
        hasMedia: true,
        media: retainedMedia
      })]),
      getMediaDownload
    };
    const linkedMediaUrlForId = vi.fn((mediaId: string) =>
      `/archive-media/${mediaId}?runtime=a&note="<linked>"`
    );
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      linkedMediaUrlForId
    })).buffer.toString('utf8');

    expect(getMediaDownload).not.toHaveBeenCalled();
    expect(linkedMediaUrlForId.mock.calls.map((call) => call[0])).toEqual([
      'linked-image',
      'linked-video',
      'linked-audio',
      'linked-document',
      'linked-svg'
    ]);
    const linkedUrls = retainedMedia.map((media) =>
      `/archive-media/${media.id}?runtime=a&amp;note=&quot;&lt;linked&gt;&quot;`
    );
    expect(html).toContain(`<img loading="lazy" decoding="async" src="${linkedUrls[0]}" alt="picture.jpg">`);
    expect(html).toContain(`<video controls preload="none" src="${linkedUrls[1]}"></video>`);
    expect(html).toContain(`<audio controls preload="none" src="${linkedUrls[2]}"></audio>`);
    expect(html).toContain(`<a href="${linkedUrls[3]}" download="notes.pdf">Download notes.pdf</a>`);
    expect(html).toContain(`<a href="${linkedUrls[4]}" download="vector.svg">Download vector.svg</a>`);
    expect(html).not.toContain(`<img loading="lazy" decoding="async" src="${linkedUrls[4]}"`);
    for (const linkedUrl of linkedUrls) {
      expect(occurrences(html, linkedUrl)).toBe(1);
    }
  });

  it('budgets portable HTML media before reads, favors non-video media, and embeds accepted payloads once', async () => {
    const video = retainedMedia('budget-video', 'clip.mp4', 'video/mp4', 4);
    const document = retainedMedia('budget-document', 'notes.pdf', 'application/pdf', 2);
    const audio = retainedMedia('budget-audio', 'voice.ogg', 'audio/ogg', 2);
    const image = retainedMedia('budget-image', 'photo.jpg', 'image/jpeg', 3);
    const oversizedImage = retainedMedia('known-oversized', 'huge.jpg', 'image/jpeg', 20);
    const unknownSizeImage = { ...retainedMedia('unknown-size', 'unknown.jpg', 'image/jpeg', 1), sizeBytes: null };
    const downloads = new Map([
      [image.id, Buffer.from('img')],
      [audio.id, Buffer.from('au')],
      [document.id, Buffer.from('do')],
      [video.id, Buffer.from('vid!')],
      [oversizedImage.id, Buffer.from('an oversized image')],
      [unknownSizeImage.id, Buffer.from('unknown size image')]
    ]);
    const mediaById = new Map([video, document, audio, image, oversizedImage, unknownSizeImage].map((media) => [media.id, media]));
    const getMediaDownload = vi.fn(async (mediaId: string) => ({
      media: mediaById.get(mediaId),
      chatId: 'group@g.us',
      buffer: downloads.get(mediaId)
    }));
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('portable attachments', {
        messageType: 'document',
        hasMedia: true,
        // Video comes first to prove selection is based on media priority, not transcript order.
        media: [video, document, audio, image, oversizedImage, unknownSizeImage]
      })]),
      getMediaDownload
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxEmbeddedMediaBytes: 7
    })).buffer.toString('utf8');

    expect(getMediaDownload.mock.calls.map((call) => call[0])).toEqual([
      'budget-image',
      'budget-audio',
      'budget-document'
    ]);
    const acceptedDataUrls = [
      'data:image/jpeg;base64,aW1n',
      'data:audio/ogg;base64,YXU=',
      'data:application/pdf;base64,ZG8='
    ];
    for (const dataUrl of acceptedDataUrls) {
      expect(occurrences(html, dataUrl)).toBe(1);
    }
    expect(occurrences(html, 'Attachment retained; omitted from this export to keep it a manageable size.')).toBe(3);
    expect(html).not.toContain('Attachment not retained.');
    expect(occurrences(html, 'Show messages')).toBe(6);
    expect(html).toContain('<div>photo.jpg</div>');
    expect(html).toContain('<div>voice.ogg</div>');
  });

  it('deduplicates repeated avatar payloads while retaining accessible profile-picture labels', async () => {
    const repeatedAvatar = 'data:image/jpeg;base64,c2FtZS1hdmF0YXI=';
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [
        message('one'),
        message('two', {
          authorWid: 'bob@c.us',
          authorIdentity: {
            identityId: 'identity-bob',
            displayName: 'Bob & Co',
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          }
        })
      ]),
      avatarDataUrlsForMessages: vi.fn(async () => new Map([
        ['identity-alice', repeatedAvatar],
        ['identity-bob', repeatedAvatar]
      ]))
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    expect(occurrences(html, repeatedAvatar)).toBe(1);
    expect(html).toContain('role="img" aria-label="Alice Display profile picture"');
    expect(html).toContain('role="img" aria-label="Bob &amp; Co profile picture"');
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid embedded-media budget %s',
    async (maxEmbeddedMediaBytes) => {
      const archive = {
        listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
        listMessages: vi.fn(async () => [message('one')]),
        getMediaDownload: vi.fn()
      };
      const service = new ChatArchiveExportService(
        archive as never,
        { canReadChat: vi.fn(async () => true) } as never
      );

      await expect(service.exportChat({
        actorWid: 'member@c.us',
        chatId: 'group@g.us',
        format: 'html',
        maxEmbeddedMediaBytes
      })).rejects.toThrow('Archive embedded-media maximum size must be a non-negative safe integer.');
      expect(archive.getMediaDownload).not.toHaveBeenCalled();
    }
  );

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
      identityId: 'identity-alice',
      displayName: 'Alice Display',
      wids: ['alice@c.us'],
      lids: ['alice-device@lid'],
      aliases: ['alice@c.us', 'alice-device@lid']
    },
    fromMe: false,
    timestamp: messageAt(bodyText === 'one' ? 0 : 1),
    messageType: 'chat',
    bodyText,
    mentions: [],
    reactions: [],
    objectStateEvents: [],
    hasMedia: false,
    ...overrides
  };
}

function messageAt(index: number): Date {
  return new Date(`2026-06-01T10:0${index}:00.000Z`);
}

function retainedMedia(
  id: string,
  filename: string,
  mimeType: string,
  sizeBytes: number
): NonNullable<ChatArchiveSearchResult['media']>[number] {
  return {
    id,
    filename,
    mimeType,
    sizeBytes,
    sha256: `${id}-hash`,
    retentionClass: 'INDEFINITE',
    storedAt: messageAt(0),
    hasBinary: true
  };
}

function occurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}
