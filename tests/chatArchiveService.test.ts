import { EnrollmentStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveService, type ChatArchiveMediaStore } from '../src/platform/chatArchive';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('ChatArchiveService', () => {
  it('skips bot, command, and unmanaged group messages by default', async () => {
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      }
    } as never);

    await expect(service.archiveMessageIfEligible(
      message({ fromMe: true, body: 'hello' }),
      { scopeIds: ['scope-1'], scopePolicies: { 'scope-1': {} } }
    ))
      .resolves.toMatchObject({ archived: false, reason: 'bot-message' });
    await expect(service.archiveMessageIfEligible(
      message({ body: '/help' }),
      { scopeIds: ['scope-1'], scopePolicies: { 'scope-1': {} } }
    ))
      .resolves.toMatchObject({ archived: false, reason: 'command-message' });
    const unmanagedService = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => null)
      }
    } as never);
    await expect(unmanagedService.archiveMessageIfEligible(message({ body: 'hello' }), { scopeIds: ['scope-1'] }))
      .resolves.toMatchObject({ archived: false, reason: 'unmanaged-group' });
  });

  it('archives transport-declared system and protocol messages without content inference', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot');
    const policy = {
      scopeIds: ['scope-1'],
      scopePolicies: {
        'scope-1': {
          includeBotMessages: true
        }
      }
    };

    await expect(service.archiveMessageIfEligible(message({
      id: 'e2e-msg',
      type: 'e2e_notification',
      body: ''
    }), policy)).resolves.toMatchObject({ archived: true });
    await expect(service.archiveMessageIfEligible(message({
      id: 'disappearing-msg',
      type: 'disappearing_messages',
      body: 'Disappearing messages were turned off'
    }), policy)).resolves.toMatchObject({ archived: true });
    await expect(service.archiveMessageIfEligible(message({
      id: 'protocol-msg',
      type: 'protocol',
      fromMe: true,
      body: ''
    }), policy)).resolves.toMatchObject({ archived: true });

    expect(tx.waMessage.upsert).toHaveBeenCalledTimes(3);
    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledTimes(3);
  });

  it('archives a literal declared [text] body without rewriting it', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessage(message({
      id: 'literal-token',
      body: '[text]'
    }), { groupId: 'group-1' })).resolves.toMatchObject({ archived: true });

    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ bodyText: '[text]', bodyLength: 6 }),
      update: expect.objectContaining({ bodyText: '[text]', bodyLength: 6 })
    }));
  });

  it('enriches an empty archived observation when decoded content arrives later', async () => {
    const tx = transactionHarness();
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us',
      authorWid: 'alice@c.us',
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'chat',
      payloadJson: null,
      hasMedia: false,
      searchDocument: {
        bodyText: '',
        language: null,
        expiresAt: null
      },
      reply: null
    });
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessage(message({
      id: 'duplicate-1',
      body: 'decoded message'
    }), { groupId: 'group-1' })).resolves.toMatchObject({ archived: true });

    expect(tx.waMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({
        messageType: 'chat',
        bodyHash: expect.any(String)
      })
    }));
    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({
        bodyText: 'decoded message',
        bodyLength: 15,
        messageType: 'chat'
      })
    }));
  });

  it('archives an empty protocol observation without degrading decoded archive content', async () => {
    const tx = transactionHarness();
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us',
      authorWid: 'bot@c.us',
      fromMe: true,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'chat',
      payloadJson: { source: 'outbound' },
      hasMedia: false,
      searchDocument: {
        bodyText: 'weather report',
        language: 'pt-PT',
        expiresAt: null
      },
      reply: {
        targetWaMsgId: 'question-1',
        targetAuthorWid: 'alice@c.us',
        targetMessageType: 'chat',
        targetBodyText: 'weather?',
        targetHasMedia: false
      }
    });
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessage(message({
      id: 'duplicate-2',
      authorWid: 'bot@c.us',
      senderWid: 'bot@c.us',
      fromMe: true,
      type: 'protocol',
      body: ''
    }), { groupId: 'group-1' })).resolves.toMatchObject({ archived: true });

    expect(tx.waMessage.upsert).toHaveBeenCalledOnce();
    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ bodyText: 'weather report' })
    }));
    expect(tx.waMessageReply.deleteMany).not.toHaveBeenCalled();
  });

  it('archives private chats by default without manual scope bindings', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessageIfEligible(message({
      context: 'private',
      chatId: 'alice@c.us',
      senderDisplayName: 'Alice Example',
      body: 'hello from dm'
    }))).resolves.toMatchObject({
      archived: true,
      chatId: 'alice@c.us',
      scopeIds: []
    });
    expect(tx.waChat.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-bot', chatId: 'alice@c.us' } },
      create: expect.objectContaining({
        context: 'PRIVATE',
        displayName: 'Alice Example'
      })
    }));
  });

  it('always archives the bot side of enabled private conversations', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessageIfEligible(message({
      context: 'private',
      chatId: 'alice@c.us',
      authorWid: 'bot@c.us',
      senderWid: 'bot@c.us',
      fromMe: true,
      body: 'hello from the bot'
    }), {
      archivePrivateChats: true,
      scopePolicies: {}
    })).resolves.toMatchObject({
      archived: true,
      chatId: 'alice@c.us'
    });
  });

  it('skips private chats when private capture is explicitly disabled', async () => {
    const service = new ChatArchiveService({} as never);

    await expect(service.archiveMessageIfEligible(
      message({ context: 'private', chatId: 'user@c.us', body: 'hello' }),
      { archivePrivateChats: false }
    ))
      .resolves.toMatchObject({ archived: false, reason: 'private-chat' });
  });

  it('requires chat archive policy to be bound to a matching scope', async () => {
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      scope: {
        findFirst: vi.fn(async () => null)
      }
    } as never);

    await expect(service.archiveMessageIfEligible(message({ body: 'hello' }), { archiveAllManagedGroups: false }))
      .resolves.toMatchObject({ archived: false, reason: 'unbound-scope' });
    await expect(service.archiveMessageIfEligible(message({ body: 'hello' }), { archiveAllManagedGroups: false, scopeIds: ['scope-2'] }))
      .resolves.toMatchObject({ archived: false, reason: 'unbound-scope' });
  });

  it('skips CommunityRootGroup archive capture', async () => {
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'community-root',
          chatId: 'community@g.us',
          displayName: 'Launch Community',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: {
            linkedParentChatId: null,
            isCommunity: true
          },
          scopes: [{ scopeId: 'scope-1' }]
        }))
      }
    } as never);

    await expect(service.archiveMessageIfEligible(message({
      chatId: 'community@g.us',
      body: 'root container message'
    }), { scopeIds: ['scope-1'] }))
      .resolves.toMatchObject({ archived: false, reason: 'community-root-group' });
  });

  it('archives enrolled managed group messages by default without manual scope bindings', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: []
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessageIfEligible(message({ body: 'hello automatic archive' })))
      .resolves.toMatchObject({ archived: true, groupId: 'group-1', scopeIds: [] });
    expect(tx.waMessage.upsert).toHaveBeenCalledTimes(1);
  });

  it('remembers managed group display names when archiving', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          displayName: 'Launch Group',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: []
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessageIfEligible(message({ body: 'hello automatic archive' })))
      .resolves.toMatchObject({ archived: true, groupId: 'group-1' });
    expect(tx.waChat.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ displayName: 'Launch Group' }),
      update: expect.objectContaining({ displayName: 'Launch Group' })
    }));
  });

  it('requires enrolled managed groups and scopes as invariants', async () => {
    const unmanagedService = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.DISCOVERED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      }
    } as never);

    await expect(unmanagedService.archiveMessageIfEligible(message({ body: 'hello' }), {
      scopeIds: ['scope-1']
    })).resolves.toMatchObject({ archived: false, reason: 'unmanaged-group' });

    const unscopedService = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: []
        }))
      }
    } as never);

    await expect(unscopedService.archiveMessageIfEligible(message({ body: 'hello' }), {
      archiveAllManagedGroups: false,
      scopeIds: ['scope-1']
    })).resolves.toMatchObject({ archived: false, reason: 'unmanaged-group' });
  });

  it('archives eligible group messages with searchable text, retention, and mentions', async () => {
    const tx = transactionHarness();
    const groupRegistryFindUnique = vi.fn(async () => ({
      id: 'group-1',
      chatId: 'group@g.us',
      enrollmentStatus: EnrollmentStatus.ENROLLED,
      communityMetadata: null,
      scopes: [{ scopeId: 'scope-1' }]
    }));
    const service = new ChatArchiveService({
      groupRegistry: { findUnique: groupRegistryFindUnique },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    const result = await service.archiveMessageIfEligible(
      message({
        body: '  hello   archive  ',
        mentions: [
          { wid: 'alice@c.us', token: '@alice' },
          { wid: 'alice@c.us', token: '@alice' },
          { wid: 'bob@c.us', token: '@bob' }
        ]
      }),
      { scopeIds: ['scope-1'], retentionDays: 7 }
    );

    expect(result).toMatchObject({
      archived: true,
      waMessageId: 'wa-message-row-1',
      searchDocumentId: 'search-doc-1',
      chatId: 'group@g.us',
      groupId: 'group-1',
      scopeIds: ['scope-1']
    });
    expect(tx.waChat.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-bot', chatId: 'group@g.us' } },
      create: expect.objectContaining({
        runtimeBindingId: 'test-bot',
        chatId: 'group@g.us',
        groupId: 'group-1',
        lastMessageAt: new Date('2026-06-12T10:00:00.000Z')
      })
    }));
    expect(tx.waMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        runtimeBindingId: 'test-bot',
        waMsgId: 'msg-1',
        bodyHash: expect.stringMatching(/^[a-f0-9]{64}$/)
      })
    }));
    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        waMessageId: 'wa-message-row-1',
        runtimeBindingId: 'test-bot',
        bodyText: '  hello   archive  ',
        bodyLength: 19,
        expiresAt: new Date('2026-06-19T10:00:00.000Z')
      })
    }));
    expect(tx.waMessageMention.createMany).toHaveBeenCalledWith({
      data: [
        {
          searchDocumentId: 'search-doc-1',
          mentionedWid: 'alice@c.us',
          token: '@alice',
          startOffset: null,
          length: null,
          ordinal: 0
        },
        {
          searchDocumentId: 'search-doc-1',
          mentionedWid: 'bob@c.us',
          token: '@bob',
          startOffset: null,
          length: null,
          ordinal: 1
        }
      ],
      skipDuplicates: false
    });
    expect(tx.waMessageMedia.findMany).not.toHaveBeenCalled();
    expect(tx.waMessageMedia.deleteMany).not.toHaveBeenCalled();
    expect(tx.waMessageMedia.create).not.toHaveBeenCalled();
  });

  it('keeps display text concise while indexing structured object semantics', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await service.archiveMessage(message({
      type: 'poll_creation',
      body: 'Dinner?',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Dinner?',
          options: [
            { id: 'ramen', name: 'Ramen', ordinal: 1 },
            { id: 'sushi', name: 'Sushi', ordinal: 2 }
          ],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      }
    }), { groupId: 'group-1' });

    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        bodyText: 'Dinner?',
        searchText: 'Dinner?\nRamen\nSushi'
      }),
      update: expect.objectContaining({
        bodyText: 'Dinner?',
        searchText: 'Dinner?\nRamen\nSushi'
      })
    }));
  });

  it('stores replies and reactions as transcript semantics instead of pseudo-message text', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await service.archiveMessageIfEligible(message({
      id: 'reply-1',
      body: 'Praia da Califórnia em Sesimbra',
      replyTo: {
        messageId: 'question-1',
        snapshot: {
          authorWid: 'diogo@c.us',
          type: 'chat',
          body: 'Isso é em que praia mesmo?',
          hasMedia: false
        }
      }
    }), { scopeIds: ['scope-1'] });

    expect(tx.waMessageReply.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        targetWaMsgId: 'question-1',
        targetAuthorWid: 'diogo@c.us',
        targetBodyText: 'Isso é em que praia mesmo?'
      })
    }));

    const reaction = await service.archiveMessageIfEligible(message({
      id: 'reaction-1',
      type: 'reaction',
      body: '',
      reaction: {
        targetMessageId: 'reply-1',
        emoji: '👍',
        removed: false
      }
    }), { scopeIds: ['scope-1'] });

    expect(reaction).toMatchObject({ archived: true, waMessageId: 'wa-message-row-1' });
    expect(reaction).not.toHaveProperty('searchDocumentId');
    expect(tx.waMessageReaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        targetWaMsgId: 'reply-1',
        reactorWid: 'alice@c.us',
        emoji: '👍'
      })
    }));
    expect(tx.waMessageSearchDocument.deleteMany).toHaveBeenCalledWith({
      where: { waMessageId: 'wa-message-row-1' }
    });
  });

  it('does not downgrade retained media when replay can recover only metadata', async () => {
    const tx = transactionHarness();
    tx.waMessageMedia.findMany.mockResolvedValueOnce([{ storageKey: 'test-bot/existing.bin' }] as never);
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      mediaStore: {
        write: vi.fn(),
        read: vi.fn(),
        delete: vi.fn()
      }
    });

    await service.archiveMessageIfEligible(message({
      id: 'image-1',
      type: 'image',
      body: 'porque a rocha tem este aspeto',
      hasMedia: true,
      media: { mimeType: 'image/jpeg' }
    }), { scopeIds: ['scope-1'] }, {
      downloadMedia: vi.fn(async () => null)
    });

    expect(tx.waMessageMedia.deleteMany).not.toHaveBeenCalled();
    expect(tx.waMessageMedia.create).not.toHaveBeenCalled();
  });

  it('archives media-only messages with conservative binary retention defaults', async () => {
    const tx = transactionHarness();
    const mediaStore = {
      write: vi.fn(async ({ mediaId }: { mediaId: string }) => `test-bot/${mediaId}.bin`),
      read: vi.fn(),
      delete: vi.fn()
    };
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { mediaStore, runtimeBindingId: 'test-bot' });

    const smallDownload = vi.fn(async () => ({
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.alloc(1024)
    }));
    await expect(service.archiveMessageIfEligible(message({
      id: 'small-media',
      type: 'image',
      body: '',
      hasMedia: true,
      media: { filename: 'photo.jpg', mimeType: 'image/jpeg' }
    }), { scopeIds: ['scope-1'] }, { downloadMedia: smallDownload }))
      .resolves.toMatchObject({ archived: true });

    const smallCreate = lastMediaCreate(tx);
    expect(smallCreate).toMatchObject({
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
      retentionClass: 'INDEFINITE'
    });
    expect(smallCreate.expiresAt).toBeNull();
    expect(smallCreate.storageKey).toMatch(/^test-bot\//);

    const bulkyDownload = vi.fn(async () => ({
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      buffer: Buffer.alloc(6 * 1024 * 1024)
    }));
    await expect(service.archiveMessageIfEligible(message({
      id: 'bulky-media',
      type: 'video',
      body: '',
      hasMedia: true,
      media: { filename: 'clip.mp4', mimeType: 'video/mp4' }
    }), { scopeIds: ['scope-1'] }, { downloadMedia: bulkyDownload }))
      .resolves.toMatchObject({ archived: true });
    expect(lastMediaCreate(tx)).toMatchObject({
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 6 * 1024 * 1024,
      retentionClass: 'BULKY_90_DAYS',
      expiresAt: new Date('2026-09-10T10:00:00.000Z')
    });

    const oversizedDownload = vi.fn();
    await expect(service.archiveMessageIfEligible(message({
      id: 'oversized-media',
      type: 'document',
      body: '',
      hasMedia: true,
      media: { filename: 'backup.zip', mimeType: 'application/zip', sizeBytes: 26 * 1024 * 1024 }
    }), { scopeIds: ['scope-1'] }, { downloadMedia: oversizedDownload }))
      .resolves.toMatchObject({ archived: true });
    expect(oversizedDownload).not.toHaveBeenCalled();
    expect(lastMediaCreate(tx)).toMatchObject({
      filename: 'backup.zip',
      mimeType: 'application/zip',
      sizeBytes: 26 * 1024 * 1024,
      retentionClass: 'METADATA_ONLY',
      storageKey: null,
      expiresAt: null
    });
  });

  it('applies include flags only from the matched scope policy', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot');

    await expect(service.archiveMessageIfEligible(message({ body: '/deploy' }), {
      scopeIds: ['scope-1'],
      scopePolicies: {
        'scope-2': { includeCommands: true }
      }
    })).resolves.toMatchObject({ archived: false, reason: 'command-message' });

    await expect(service.archiveMessageIfEligible(message({ body: '/deploy' }), {
      scopeIds: ['scope-1'],
      scopePolicies: {
        'scope-1': { includeCommands: true }
      }
    })).resolves.toMatchObject({ archived: true, scopeIds: ['scope-1'] });
  });

  it('archives group messages when policy is bound to an inherited parent scope', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-child' }]
        }))
      },
      scope: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'scope-child') {
            return { id: 'scope-child', parentScopeId: 'scope-global' };
          }
          if (where.id === 'scope-global') {
            return { id: 'scope-global', parentScopeId: null };
          }
          return null;
        })
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never);

    await expect(service.archiveMessageIfEligible(message({ body: 'hello' }), {
      scopeIds: ['scope-global']
    })).resolves.toMatchObject({
      archived: true,
      groupId: 'group-1',
      scopeIds: ['scope-global', 'scope-child']
    });
  });

  it('replays recent eligible chat history from the transport archive window', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot');
    const getChatMessages = vi.fn(async () => [
      message({ id: 'old-msg', body: 'old', timestamp: new Date('2026-06-11T09:00:00.000Z') }),
      message({ id: 'recent-msg', body: 'recent archive', timestamp: new Date('2026-06-12T09:30:00.000Z') }),
      message({ id: 'command-msg', body: '/skip', timestamp: new Date('2026-06-12T09:45:00.000Z') }),
      message({ id: 'e2e-msg', type: 'e2e_notification', body: '', timestamp: new Date('2026-06-12T09:45:30.000Z') }),
      message({ id: 'placeholder-msg', body: '[text]', timestamp: new Date('2026-06-12T09:46:00.000Z') }),
      message({ id: 'other-chat-msg', chatId: 'other@g.us', body: 'other', timestamp: new Date('2026-06-12T09:50:00.000Z') })
    ]);
    const prepareChatHistoryForArchive = vi.fn(async () => ({ chatId: 'group@g.us' }));

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      'group@g.us',
      { scopeIds: ['scope-1'] },
      {
        since: new Date('2026-06-12T09:15:00.000Z'),
        until: new Date('2026-06-12T10:00:00.000Z'),
        limit: 25
      }
    )).resolves.toMatchObject({
      chatId: 'group@g.us',
      fetched: 6,
      considered: 4,
      archived: 3,
      skipped: 1,
      skippedReasons: { 'command-message': 1 }
    });
    expect(prepareChatHistoryForArchive).toHaveBeenCalledWith('group@g.us', {
      syncHistory: undefined,
      syncWaitMs: 3000,
      syncMessageCount: 25
    });
    expect(getChatMessages).toHaveBeenCalledWith('group@g.us', { limit: 25 });
    expect(tx.waMessage.upsert).toHaveBeenCalledTimes(3);
  });

  it('uses replay chat display name when archiving private chat history', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const prepareChatHistoryForArchive = vi.fn(async () => ({ chatId: '153176149872686@lid' }));
    const getChatMessages = vi.fn(async () => [
      message({
        id: 'private-history-msg',
        context: 'private',
        chatId: '153176149872686@lid',
        authorWid: '153176149872686@lid',
        senderWid: '153176149872686@lid',
        body: 'hello from history'
      })
    ]);

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      '153176149872686@lid',
      {},
      { limit: 25, chatDisplayName: 'Readable Contact' }
    )).resolves.toMatchObject({
      chatId: '153176149872686@lid',
      fetched: 1,
      considered: 1,
      archived: 1,
      skipped: 0
    });
    expect(tx.waChat.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-bot', chatId: '153176149872686@lid' } },
      create: expect.objectContaining({
        context: 'PRIVATE',
        displayName: 'Readable Contact'
      }),
      update: expect.objectContaining({
        displayName: 'Readable Contact'
      })
    }));
  });

  it('refreshes profile pictures for identities in retained chat history even when replay fetches nothing', async () => {
    const downloadProfilePicture = vi.fn(async (wid: string) => ({
      buffer: Buffer.from(`avatar:${wid}`),
      mimeType: 'image/jpeg'
    }));
    const avatarUpsert = vi.fn(async () => ({ id: 'avatar-row' }));
    const service = new ChatArchiveService({
      waMessage: {
        findMany: vi.fn(async () => [{
          authorWid: 'alice@lid',
          reply: { targetAuthorWid: 'bob@c.us' },
          reaction: { reactorWid: 'carol@lid' },
          searchDocument: {
            mentions: [{ mentionedWid: 'david@c.us' }]
          }
        }])
      },
      waIdentity: {
        findMany: vi.fn(async () => [{
          wid: 'alice@lid',
          displayName: 'Alice',
          aliases: [{ wid: 'alice@c.us' }]
        }])
      },
      waContactSnapshot: {
        findMany: vi.fn(async () => [])
      },
      waArchiveAvatar: {
        findUnique: vi.fn(async () => null),
        upsert: avatarUpsert
      }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      mediaStore: {
        write: vi.fn(async ({ mediaId }) => `test-bot/${mediaId}.bin`),
        read: vi.fn(async () => null),
        delete: vi.fn(async () => undefined)
      }
    });
    const prepareChatHistoryForArchive = vi.fn(async () => ({ chatId: 'group@g.us' }));
    const getChatMessages = vi.fn(async () => []);

    await expect(service.replayChatHistoryIfEligible(
      {
        prepareChatHistoryForArchive,
        getChatMessages,
        downloadProfilePicture
      } as never,
      'group@g.us',
      {},
      { limit: 25, syncHistory: false }
    )).resolves.toMatchObject({
      fetched: 0,
      considered: 0,
      archived: 0
    });

    expect(downloadProfilePicture.mock.calls.map(([wid]) => wid)).toEqual(expect.arrayContaining([
      'alice@lid',
      'alice@c.us',
      'bob@c.us',
      'carol@lid',
      'david@c.us'
    ]));
    expect(avatarUpsert).toHaveBeenCalledTimes(5);
  });

  it('seeds WhatsApp history sync from the oldest archived message for the chat', async () => {
    const tx = transactionHarness();
    const oldestTimestamp = new Date('2026-06-10T09:00:00.000Z');
    const waMessageFindFirst = vi.fn(async () => ({
      chatId: '53901889921234@lid',
      waMsgId: 'false_53901889921234@lid_stanza-1',
      authorWid: '53901889921234@lid',
      fromMe: false,
      timestamp: oldestTimestamp
    }));
    const service = new ChatArchiveService({
      waMessage: {
        findFirst: waMessageFindFirst
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const prepareChatHistoryForArchive = vi.fn(async () => ({
      chatId: '53901889921234@lid',
      historySync: { requested: true, started: false }
    }));
    const getChatMessages = vi.fn(async () => []);

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      '53901889921234@lid',
      { archivePrivateChats: true },
      { limit: 25 }
    )).resolves.toMatchObject({
      chatId: '53901889921234@lid',
      fetched: 0,
      considered: 0,
      archived: 0
    });

    expect(waMessageFindFirst).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: '53901889921234@lid'
      },
      orderBy: { timestamp: 'asc' },
      select: {
        chatId: true,
        waMsgId: true,
        authorWid: true,
        fromMe: true,
        timestamp: true
      }
    });
    expect(prepareChatHistoryForArchive).toHaveBeenCalledWith('53901889921234@lid', {
      syncHistory: undefined,
      syncWaitMs: 3000,
      syncMessageCount: 25,
      oldestMessage: {
        chatId: '53901889921234@lid',
        messageId: 'false_53901889921234@lid_stanza-1',
        fromMe: false,
        timestamp: oldestTimestamp,
        senderWid: '53901889921234@lid'
      }
    });
  });

  it('archives unmanaged group chat history when manual replay allows all known chats', async () => {
    const tx = transactionHarness();
    const groupRegistryFindUnique = vi.fn(async () => null);
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: groupRegistryFindUnique
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const prepareChatHistoryForArchive = vi.fn(async () => ({ chatId: 'unmanaged@g.us' }));
    const getChatMessages = vi.fn(async () => [
      message({ id: 'unmanaged-msg', chatId: 'unmanaged@g.us', body: 'unmanaged group history' })
    ]);

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      'unmanaged@g.us',
      { archiveAllManagedGroups: true },
      { limit: 25, allowUnmanagedGroupChats: true }
    )).resolves.toMatchObject({
      chatId: 'unmanaged@g.us',
      fetched: 1,
      considered: 1,
      archived: 1,
      skipped: 0
    });
    expect(tx.waChat.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-bot', chatId: 'unmanaged@g.us' } },
      create: expect.objectContaining({
        context: 'GROUP'
      })
    }));
    expect(groupRegistryFindUnique).toHaveBeenCalled();
  });

  it('prepares WhatsApp history before replaying fetched messages', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot');
    const calls: string[] = [];
    const prepareChatHistoryForArchive = vi.fn(async () => {
      calls.push('prepare');
      return {
        chatId: 'group@g.us',
        historySync: { requested: true, started: true },
        historyBundles: {
          chatId: 'group@g.us',
          scanned: 2,
          validBundleMessages: 1,
          invalidBundleMessages: 0,
          importedHistoryMessages: 1,
          processedBundleMessages: 1,
          failedBundleMessages: 0,
          errors: []
        }
      };
    });
    const getChatMessages = vi.fn(async () => {
      calls.push('fetch');
      return [
        message({ id: 'synced-history-msg', body: 'message from shared history' })
      ];
    });

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      'group@g.us',
      { scopeIds: ['scope-1'] },
      { limit: 25, syncWaitMs: 1 }
    )).resolves.toMatchObject({
      chatId: 'group@g.us',
      historySync: { requested: true, started: true },
      fetched: 1,
      considered: 1,
      archived: 1
    });
    expect(calls).toEqual(['prepare', 'fetch', 'prepare', 'fetch']);
    expect(prepareChatHistoryForArchive).toHaveBeenCalledWith('group@g.us', {
      syncHistory: undefined,
      syncWaitMs: 1,
      syncMessageCount: 25
    });
    expect(getChatMessages).toHaveBeenCalledWith('group@g.us', { limit: 25 });
  });

  it('continues requesting older history pages until the replay limit is filled', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot');
    const prepareChatHistoryForArchive = vi.fn(async () => ({
      chatId: 'group@g.us',
      historySync: { requested: true, started: true }
    }));
    const getChatMessages = vi.fn(async () => {
      const fetchCount = getChatMessages.mock.calls.length;
      const messageCount = fetchCount === 1 ? 1 : fetchCount === 2 ? 51 : 60;
      return Array.from({ length: messageCount }, (_unused, index) => message({
        id: `history-msg-${index}`,
        body: `history ${index}`,
        timestamp: new Date(Date.UTC(2026, 5, 12, 9, 0, index))
      }));
    });

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      'group@g.us',
      { scopeIds: ['scope-1'] },
      { limit: 60, syncWaitMs: 1 }
    )).resolves.toMatchObject({
      chatId: 'group@g.us',
      fetched: 60,
      considered: 60,
      archived: 60,
      skipped: 0
    });
    expect(prepareChatHistoryForArchive).toHaveBeenCalledTimes(3);
    expect(prepareChatHistoryForArchive).toHaveBeenNthCalledWith(1, 'group@g.us', {
      syncHistory: undefined,
      syncWaitMs: 1,
      syncMessageCount: 50
    });
    expect(prepareChatHistoryForArchive).toHaveBeenNthCalledWith(3, 'group@g.us', {
      syncHistory: undefined,
      syncWaitMs: 1,
      syncMessageCount: 9
    });
    expect(getChatMessages).toHaveBeenCalledTimes(3);
  });

  it('still replays available fetched messages when WhatsApp preparation reports sync failure', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          scopes: [{ scopeId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot');
    const prepareChatHistoryForArchive = vi.fn(async () => ({
      chatId: 'group@g.us',
      historySync: { requested: true, started: false, error: 'sync unavailable' }
    }));
    const getChatMessages = vi.fn(async () => [
      message({ id: 'available-msg', body: 'available archive message' })
    ]);

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      'group@g.us',
      { scopeIds: ['scope-1'] },
      { limit: 25 }
    )).resolves.toMatchObject({
      historySync: { requested: true, started: false, error: 'sync unavailable' },
      fetched: 1,
      archived: 1
    });
    expect(getChatMessages).toHaveBeenCalledWith('group@g.us', { limit: 25 });
  });

  it('searches within scope group chat ids and maps archive rows', async () => {
    const findMany = vi.fn(async () => [
      {
        id: 'search-doc-1',
        waMessageId: 'wa-message-row-1',
        chatId: 'group@g.us',
        authorWid: 'alice@c.us',
        fromMe: false,
        timestamp: new Date('2026-06-12T10:00:00.000Z'),
        messageType: 'chat',
        bodyText: 'needle in haystack',
        chat: {
          displayName: 'Group',
          groupId: 'group-1'
        },
        message: {
          waMsgId: 'msg-1',
          reply: null,
          hasMedia: false,
          payloadJson: null,
          media: []
        },
        mentions: [{
          mentionedWid: 'bob@c.us',
          token: '@bob',
          startOffset: null,
          length: null,
          ordinal: 0
        }]
      }
    ]);
    const service = new ChatArchiveService({
      scopeGroup: {
        findMany: vi.fn(async () => [{ group: { chatId: 'group@g.us' } }])
      },
      waMessageSearchDocument: { findMany },
      waMessageReaction: { findMany: vi.fn(async () => []) }
    } as never);

    await expect(service.search({
      query: 'needle haystack',
      mode: 'tokens',
      scopeId: 'scope-1',
      authorWid: 'alice@c.us',
      mentionedWid: 'bob@c.us',
      since: new Date('2026-06-01T00:00:00.000Z'),
      limit: 5,
      now: new Date('2026-06-12T10:00:00.000Z')
    })).resolves.toEqual([
      {
        searchDocumentId: 'search-doc-1',
        waMessageId: 'wa-message-row-1',
        waMsgId: 'msg-1',
        chatId: 'group@g.us',
        chatDisplayName: 'Group',
        groupId: 'group-1',
        authorWid: 'alice@c.us',
        authorIdentity: {
          wids: ['alice@c.us'],
          lids: [],
          aliases: ['alice@c.us']
        },
        fromMe: false,
        timestamp: new Date('2026-06-12T10:00:00.000Z'),
        messageType: 'chat',
        bodyText: 'needle in haystack',
        mentions: [{
          wid: 'bob@c.us',
          token: '@bob',
          start: null,
          length: null,
          identity: {
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          }
        }],
        reactions: [],
        hasMedia: false
      }
    ]);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        redactedAt: null,
        AND: expect.arrayContaining([
          {
            AND: [
              { searchText: { contains: 'needle', mode: 'insensitive' } },
              { searchText: { contains: 'haystack', mode: 'insensitive' } }
            ]
          },
          { chatId: { in: ['group@g.us'] } },
          { authorWid: 'alice@c.us' },
          { mentions: { some: { mentionedWid: 'bob@c.us' } } }
        ])
      }),
      take: 5
    }));
  });

  it('lists only the requested chat and resolves author identities through aliases', async () => {
    const findMany = vi.fn(async () => [
      {
        id: 'search-doc-1',
        waMessageId: 'wa-message-row-1',
        chatId: 'group@g.us',
        authorWid: 'alice-device@lid',
        fromMe: false,
        timestamp: new Date('2026-06-12T10:00:00.000Z'),
        messageType: 'chat',
        bodyText: 'hello from a linked identity',
        chat: {
          displayName: 'Group',
          groupId: 'group-1'
        },
        message: {
          waMsgId: 'msg-1',
          reply: null,
          hasMedia: false,
          payloadJson: null,
          media: []
        },
        mentions: []
      }
    ]);
    const identityFindMany = vi.fn(async () => [
      {
        wid: 'alice@c.us',
        displayName: 'Alice Display',
        aliases: [{ wid: 'alice-device@lid' }, { wid: 'alice-alt@c.us' }]
      }
    ]);
    const service = new ChatArchiveService({
      waMessageSearchDocument: { findMany },
      waMessageReaction: { findMany: vi.fn(async () => []) },
      waIdentity: { findMany: identityFindMany },
      waContactSnapshot: { findMany: vi.fn(async () => []) }
    } as never);

    await expect(service.listMessages({
      chatId: 'group@g.us',
      fromMe: false,
      hasText: true,
      excludeCommandLike: true
    })).resolves.toEqual([
      {
        searchDocumentId: 'search-doc-1',
        waMessageId: 'wa-message-row-1',
        waMsgId: 'msg-1',
        chatId: 'group@g.us',
        chatDisplayName: 'Group',
        groupId: 'group-1',
        authorWid: 'alice-device@lid',
        authorIdentity: {
          displayName: 'Alice Display',
          wids: ['alice@c.us', 'alice-alt@c.us'],
          lids: ['alice-device@lid'],
          aliases: ['alice@c.us', 'alice-device@lid', 'alice-alt@c.us']
        },
        fromMe: false,
        timestamp: new Date('2026-06-12T10:00:00.000Z'),
        messageType: 'chat',
        bodyText: 'hello from a linked identity',
        mentions: [],
        reactions: [],
        hasMedia: false
      }
    ]);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: expect.arrayContaining([
          { chatId: { in: ['group@g.us'] } },
          { fromMe: false },
          { bodyText: { not: '' } },
          { NOT: { bodyText: { startsWith: '/' } } }
        ])
      })
    }));
    expect(identityFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          { wid: { in: ['alice-device@lid'] } },
          { aliases: { some: { wid: { in: ['alice-device@lid'] } } } }
        ])
      })
    }));
  });

  it('counts archived messages without loading rows or identities', async () => {
    const count = vi.fn(async (_args: unknown) => 7);
    const findMany = vi.fn();
    const identityFindMany = vi.fn();
    const since = new Date('2026-06-12T00:00:00.000Z');
    const service = new ChatArchiveService({
      waMessageSearchDocument: { count, findMany },
      waIdentity: { findMany: identityFindMany }
    } as never);

    await expect(service.countMessages({ chatId: 'group@g.us', since })).resolves.toBe(7);

    expect(count).toHaveBeenCalledTimes(1);
    const countInput = count.mock.calls[0]?.[0] as { where?: Record<string, unknown> } | undefined;
    const where = countInput?.where ?? {};
    expect(where).toMatchObject({ redactedAt: null });
    expect(where.AND).toEqual(expect.arrayContaining([
      { chatId: { in: ['group@g.us'] } },
      { timestamp: { gte: since } }
    ]));
    expect(findMany).not.toHaveBeenCalled();
    expect(identityFindMany).not.toHaveBeenCalled();
  });

  it('summarizes archived system and placeholder rows without omitting them', async () => {
    const groupBy = vi.fn()
      .mockResolvedValueOnce([
        { messageType: 'chat', _count: { _all: 2 } },
        { messageType: 'text', _count: { _all: 1 } },
        { messageType: 'protocol', _count: { _all: 3 } },
        { messageType: 'e2e_notification', _count: { _all: 1 } }
      ])
      .mockResolvedValueOnce([
        { messageType: 'text', _count: { _all: 1 } }
      ]);
    const since = new Date('2026-06-12T00:00:00.000Z');
    const service = new ChatArchiveService({
      waMessageSearchDocument: { groupBy }
    } as never);

    await expect(service.summarizeMessageTypes({
      chatId: 'group@g.us',
      since
    })).resolves.toEqual({
      messageCount: 7,
      messageTypeCounts: {
        chat: 2,
        text: 1,
        protocol: 3,
        e2e_notification: 1
      },
      placeholderMessageTypeCounts: {
        text: 1
      }
    });

    expect(groupBy).toHaveBeenNthCalledWith(1, expect.objectContaining({
      by: ['messageType'],
      where: expect.objectContaining({
        redactedAt: null,
        AND: expect.arrayContaining([
          { chatId: { in: ['group@g.us'] } },
          { timestamp: { gte: since } }
        ])
      }),
      _count: { _all: true }
    }));
    expect(groupBy).toHaveBeenNthCalledWith(2, expect.objectContaining({
      by: ['messageType'],
      where: {
        AND: expect.arrayContaining([
          expect.objectContaining({
            redactedAt: null,
            AND: expect.arrayContaining([
              { chatId: { in: ['group@g.us'] } },
              { timestamp: { gte: since } }
            ])
          }),
          {
            bodyText: {
              in: ['[text]', '[unknown]'],
              mode: 'insensitive'
            }
          },
          {
            message: {
              is: {
                hasMedia: false
              }
            }
          }
        ])
      },
      _count: { _all: true }
    }));
  });

  it('lists retired archived chats with the remembered display name', async () => {
    const firstMessageAt = new Date('2026-06-12T09:00:00.000Z');
    const lastMessageAt = new Date('2026-06-12T10:00:00.000Z');
    const service = new ChatArchiveService({
      waMessageSearchDocument: {
        groupBy: vi.fn(async () => [
          {
            chatId: 'left-group@g.us',
            _count: { _all: 3 },
            _min: { timestamp: firstMessageAt },
            _max: { timestamp: lastMessageAt }
          }
        ])
      },
      waChat: {
        findMany: vi.fn(async () => [
          {
            chatId: 'left-group@g.us',
            displayName: 'Launch Group',
            context: 'GROUP',
            groupId: 'group-1',
            group: {
              displayName: 'left-group@g.us',
              enrollmentStatus: EnrollmentStatus.LEFT,
              communityMetadata: null
            }
          }
        ])
      }
    } as never);

    await expect(service.listChats()).resolves.toEqual([
      {
        chatId: 'left-group@g.us',
        chatDisplayName: 'Launch Group',
        groupDisplayName: 'Launch Group',
        context: 'group',
        groupId: 'group-1',
        enrollmentStatus: EnrollmentStatus.LEFT,
        communityChatId: null,
        communityDisplayName: null,
        archivedMessageCount: 3,
        firstMessageAt,
        lastMessageAt,
        retired: true
      }
    ]);
  });

  it('lists private chats with contact names and omits CommunityRootGroup rows by default', async () => {
    const firstMessageAt = new Date('2026-06-12T09:00:00.000Z');
    const lastMessageAt = new Date('2026-06-12T10:00:00.000Z');
    const service = new ChatArchiveService({
      waMessageSearchDocument: {
        groupBy: vi.fn(async () => [
          {
            chatId: 'community@g.us',
            _count: { _all: 2 },
            _min: { timestamp: firstMessageAt },
            _max: { timestamp: lastMessageAt }
          },
          {
            chatId: 'child@g.us',
            _count: { _all: 3 },
            _min: { timestamp: firstMessageAt },
            _max: { timestamp: lastMessageAt }
          },
          {
            chatId: 'alice@c.us',
            _count: { _all: 4 },
            _min: { timestamp: firstMessageAt },
            _max: { timestamp: lastMessageAt }
          }
        ])
      },
      waChat: {
        findMany: vi.fn(async () => [
          {
            chatId: 'community@g.us',
            displayName: 'Launch Community',
            context: 'GROUP',
            groupId: 'community-root',
            group: {
              displayName: 'Launch Community',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              communityMetadata: {
                linkedParentChatId: null,
                isCommunity: true
              }
            }
          },
          {
            chatId: 'child@g.us',
            displayName: 'Ops Group',
            context: 'GROUP',
            groupId: 'child-group',
            group: {
              displayName: 'Ops Group',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              communityMetadata: {
                linkedParentChatId: 'community@g.us',
                isCommunity: false
              }
            }
          },
          {
            chatId: 'alice@c.us',
            displayName: null,
            context: 'PRIVATE',
            groupId: null,
            group: null
          }
        ])
      },
      groupRegistry: {
        findMany: vi.fn(async (args: { select?: { displayName?: boolean } }) => args.select?.displayName
          ? [{ chatId: 'community@g.us', displayName: 'Launch Community' }]
          : [])
      },
      groupCommunityMetadata: {
        findMany: vi.fn(async () => [{ linkedParentChatId: 'community@g.us' }])
      },
      waContactSnapshot: {
        findMany: vi.fn(async () => [{ wid: 'alice@c.us', displayName: 'Alice Example' }])
      }
    } as never);

    await expect(service.listChats()).resolves.toEqual([
      {
        chatId: 'alice@c.us',
        chatDisplayName: 'Alice Example',
        context: 'private',
        groupId: null,
        enrollmentStatus: null,
        communityChatId: null,
        communityDisplayName: null,
        archivedMessageCount: 4,
        firstMessageAt,
        lastMessageAt,
        retired: false
      },
      {
        chatId: 'child@g.us',
        chatDisplayName: 'Ops Group',
        groupDisplayName: 'Ops Group',
        context: 'group',
        groupId: 'child-group',
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityChatId: 'community@g.us',
        communityDisplayName: 'Launch Community',
        archivedMessageCount: 3,
        firstMessageAt,
        lastMessageAt,
        retired: false
      }
    ]);
  });

  it('excludes requested CommunityRootGroup message lists unless explicitly included', async () => {
    const findMany = vi.fn(async () => []);
    const service = new ChatArchiveService({
      groupRegistry: {
        findMany: vi.fn(async () => [{ chatId: 'community@g.us' }])
      },
      waMessageSearchDocument: { findMany }
    } as never);

    await expect(service.listMessages({ chatId: 'community@g.us' })).resolves.toEqual([]);
    expect(findMany).not.toHaveBeenCalled();

    await expect(service.listMessages({ chatId: 'community@g.us', includeCommunityRootGroups: true })).resolves.toEqual([]);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('deletes archived chat rows and stored media for one chat', async () => {
    const deleteMedia = vi.fn(async () => undefined);
    const mediaStore: ChatArchiveMediaStore = {
      write: vi.fn(async () => 'unused'),
      read: vi.fn(async () => null),
      delete: deleteMedia
    };
    const tx = {
      waMessage: {
        deleteMany: vi.fn(async () => ({ count: 2 }))
      },
      waChat: {
        deleteMany: vi.fn(async () => ({ count: 1 }))
      }
    };
    const service = new ChatArchiveService({
      waMessageMedia: {
        findMany: vi.fn(async () => [
          { id: 'media-1', storageKey: 'test-bot/media-1.bin' },
          { id: 'media-2', storageKey: 'test-bot/media-2.bin' }
        ])
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot', mediaStore });

    await expect(service.deleteChat('group@g.us')).resolves.toEqual({
      chatId: 'group@g.us',
      deletedMessages: 2,
      deletedMedia: 2,
      deletedChat: true
    });
    expect(tx.waMessage.deleteMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: 'group@g.us'
      }
    });
    expect(tx.waChat.deleteMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: 'group@g.us'
      }
    });
    expect(deleteMedia).toHaveBeenCalledWith('test-bot/media-1.bin');
    expect(deleteMedia).toHaveBeenCalledWith('test-bot/media-2.bin');
  });

  it('redacts and prunes searchable documents without deleting the metadata ledger', async () => {
    const deleteManyMentions = vi.fn(async () => ({ count: 2 }));
    const updateDocument = vi.fn(async () => ({ id: 'search-doc-1' }));
    const deleteManyDocuments = vi.fn(async () => ({ count: 2 }));
    const deleteObjectStateEvents = vi.fn(async () => ({ count: 2 }));
    const db = {
      waMessage: {
        update: vi.fn(async () => ({ id: 'wa-message-row-1' })),
        updateMany: vi.fn(async () => ({ count: 2 })),
        findFirst: vi.fn(async () => ({
          id: 'wa-message-row-1',
          media: [],
          searchDocument: { id: 'search-doc-1' }
        }))
      },
      waMessageMedia: {
        updateMany: vi.fn(async () => ({ count: 0 })),
        findMany: vi.fn(async () => [])
      },
      waMessageMention: {
        deleteMany: deleteManyMentions
      },
      waMessageReply: {
        deleteMany: vi.fn(async () => ({ count: 0 }))
      },
      waMessageReaction: {
        deleteMany: vi.fn(async () => ({ count: 0 }))
      },
      waObjectStateEvent: {
        deleteMany: deleteObjectStateEvents
      },
      waMessageSearchDocument: {
        update: updateDocument,
        findMany: vi.fn(async () => [
          { id: 'search-doc-1', waMessageId: 'wa-message-row-1' },
          { id: 'search-doc-2', waMessageId: 'wa-message-row-2' }
        ]),
        deleteMany: deleteManyDocuments
      }
    };
    const transaction = vi.fn(async (operation: unknown) => typeof operation === 'function'
      ? (operation as (tx: typeof db) => Promise<unknown>)(db)
      : Promise.all(operation as Promise<unknown>[]));
    const service = new ChatArchiveService({ ...db, $transaction: transaction } as never);

    await expect(service.redactMessageByWaMsgId('msg-1', new Date('2026-06-12T11:00:00.000Z')))
      .resolves.toEqual({ redacted: true, waMsgId: 'msg-1' });
    expect(updateDocument).toHaveBeenCalledWith({
      where: { waMessageId: 'wa-message-row-1' },
      data: {
        bodyText: '',
        searchText: '',
        bodyLength: 0,
        redactedAt: new Date('2026-06-12T11:00:00.000Z')
      }
    });

    await expect(service.pruneExpired(new Date('2026-06-12T12:00:00.000Z'), 10)).resolves.toBe(2);
    expect(deleteManyDocuments).toHaveBeenCalledWith({
      where: {
        id: {
          in: ['search-doc-1', 'search-doc-2']
        }
      }
    });
    expect(deleteObjectStateEvents).toHaveBeenCalledTimes(2);
  });
});

function transactionHarness() {
  return {
    waChat: {
      upsert: vi.fn(async () => ({ id: 'chat-row-1' }))
    },
    waMessage: {
      findUnique: vi.fn(async (): Promise<unknown> => null),
      upsert: vi.fn(async () => ({ id: 'wa-message-row-1' }))
    },
    waMessageSearchDocument: {
      upsert: vi.fn(async () => ({ id: 'search-doc-1' })),
      deleteMany: vi.fn(async () => ({ count: 0 }))
    },
    waMessageMedia: {
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(async () => ({ id: 'media-row-1' }))
    },
    waMessageMention: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 2 }))
    },
    waMessageReply: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async () => ({ id: 'reply-row-1' }))
    },
    waMessageReaction: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(async () => ({ id: 'reaction-row-1' }))
    }
  };
}

function lastMediaCreate(tx: ReturnType<typeof transactionHarness>): Record<string, unknown> {
  const calls = tx.waMessageMedia.create.mock.calls as unknown as Array<[{ data?: Record<string, unknown> }]>;
  const call = calls.at(-1)?.[0];
  return call?.data ?? {};
}

function message(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'msg-1',
    chatId: 'group@g.us',
    authorWid: 'alice@c.us',
    senderWid: 'alice@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-12T10:00:00.000Z'),
    type: 'chat',
    body: 'hello',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...overrides
  };
}
