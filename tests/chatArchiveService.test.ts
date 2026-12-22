import { EnrollmentStatus, Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  ChatArchiveService,
  mergeNormalizedMessagePayload,
  type ChatArchiveMediaStore,
  type ChatArchiveSearchResult
} from '../src/platform/chatArchive';
import type { NormalizedMessage, NormalizedMessagePayload, ObjectStateUpdate, PollVoteUpdate } from '../src/platform/transport/transportTypes';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

describe('ChatArchiveService', () => {
  it('lists legacy pins for 30 days and respects the latest notice and recorded expiry', async () => {
    const now = new Date('2026-12-19T12:00:00Z');
    const chatId = '123@g.us';
    const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const notice = (id: string, days: number, archivePinExpiresAt: Date | null, bodyText = 'Pinned a message') => ({
      timestamp: daysAgo(days), archivePinExpiresAt, reply: { targetWaMsgId: id }, searchDocument: { bodyText }
    });
    const findMany = vi.fn().mockResolvedValue([
      notice(`false_${chatId}_removed`, 1, null, 'Unpinned a message'),
      notice('legacy', 2, null),
      notice('removed', 3, null),
      notice('dated', 4, daysAgo(-1)),
      notice('shorter', 5, daysAgo(1)),
      notice('elapsed', 30, null)
    ]);
    const archive = new ChatArchiveService({
      waMessage: { findMany },
      waMessageSearchDocument: { findMany: vi.fn().mockResolvedValue([{ bodyText: 'A prior pin', message: { waMsgId: 'legacy' } }]) }
    } as never, 'sender', { runtimeBindingId: 'runtime' });
    await expect(archive.getPinnedMessages(chatId, now)).resolves.toEqual([
      { id: 'legacy', body: 'A prior pin', pinnedAt: daysAgo(2).toISOString() },
      { id: 'dated', body: '', pinnedAt: daysAgo(4).toISOString() }
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ chatId, timestamp: { gte: daysAgo(30) } }),
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }]
    }));
  });

  it('reconciles crew observations for each group target before rendering reactions and poll events', async () => {
    const chatId = '123@g.us';
    const target = `false_${chatId}_original`;
    const row = { ...pageArchiveRow({ chatId, waMsgId: target }), runtimeBindingId: 'owner', mentions: [] };
    const seen = (runtimeBindingId: string, reactorWid: string, id: string, at: number, emoji: string) => ({
      runtimeBindingId, targetWaMsgId: target, reactorWid, emoji, removed: !emoji,
      reactedAt: new Date(at), message: { waMsgId: `false_${chatId}_${id}` }
    });
    const copies = [
      seen('owner', '111@c.us', 'a', 1, '👍'), seen('worker', '111@c.us', 'a', 1, '👍'),
      seen('owner', '222@c.us', 'b', 1, '👍'), seen('worker', '222@c.us', 'b', 1, '👍'),
      seen('owner', '333@c.us', 'c', 1, '👍'), seen('worker', '333@lid', 'd', 2, ''),
      seen('owner', '444@c.us', 'e', 1, '👍'), seen('worker', '444@lid', 'f', 3, '❤️')
    ];
    const votes = ['owner', 'worker'].map(runtimeBindingId => ({
      runtimeBindingId, id: runtimeBindingId, targetWaMsgId: target, sourceWaMsgId: `false_${chatId}_vote`,
      eventKind: 'POLL_VOTE', actorWid: '111@c.us', occurredAt: new Date(4), removed: false,
      payloadJson: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'a' }] }
    }));
    const findMany = vi.fn(async () => copies);
    const service = new ChatArchiveService({
      waMessageSearchDocument: { findMany: vi.fn(async () => [row]) },
      sensitiveMessageSuppression: { findMany: vi.fn(async () => []) },
      waMessageReaction: { findMany }, waObjectStateEvent: { findMany: vi.fn(async () => votes) }
    } as never, 'owner', {
      runtimeBindingId: 'owner',
      lineage: async () => ({ segments: [{ runtimeBindingId: 'owner' }], extraBindings: ['worker'], primaryGroupChatIds: [chatId] }),
      identityAddresses: new IdentityAddressTestDouble(['111', '222', '333', '444'].map(id =>
        ({ wid: id + '@c.us', aliases: [id + '@c.us', id + '@lid'] })))
    });
    const [item] = await service.getMessageDetails({ chatId, searchDocumentIds: [row.id] });
    expect(item?.reactions.map(r => [r.reactorWid, r.emoji])).toEqual([
      ['111@c.us', '👍'], ['222@c.us', '👍'], ['444@lid', '❤️']
    ]);
    expect(item?.objectStateEvents?.map(event => event.id)).toEqual(['owner']);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      runtimeBindingId: { in: ['owner', 'worker'] }, message: { chatId }
    }) }));
  });

  it('fills missing reply copies in one batch before resolving author identities', async () => {
    const chatId = '123@lid';
    const target = `false_${chatId}_original`;
    const makeReply = (id: string, copiedText: string | null) => {
      const row = pageArchiveRow({ id, chatId, waMsgId: `true_${chatId}_${id}` });
      return { ...row, runtimeBindingId: 'runtime', mentions: [], message: { ...row.message, reply: {
        targetWaMsgId: target, targetBodyText: copiedText, targetAuthorWid: null, targetMessageType: null, targetHasMedia: null
      } } };
    };
    const findOriginals = vi.fn(async () => [{
      chatId, runtimeBindingId: 'runtime', waMsgId: target, authorWid: chatId, messageType: 'chat', hasMedia: false,
      searchDocument: { bodyText: 'Archived original' }, reply: null
    }]);
    const service = new ChatArchiveService({
      waMessageSearchDocument: { findMany: vi.fn(async () => [makeReply('first', null), makeReply('second', 'Sent snapshot')]) },
      waMessage: { findMany: findOriginals },
      waMessageReaction: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findMany: vi.fn(async () => []) }
    } as never, 'runtime', { runtimeBindingId: 'runtime',
      identityAddresses: new IdentityAddressTestDouble([{ wid: chatId, displayName: 'Ana' }]) });
    const details = await service.getMessageDetails({ chatId, searchDocumentIds: ['first', 'second'] });
    expect(findOriginals).toHaveBeenCalledOnce();
    expect(details.map(detail => detail.replyTo)).toMatchObject([
      { messageId: target, bodyText: 'Archived original', messageType: 'chat', hasMedia: false, authorIdentity: { displayName: 'Ana' } },
      { messageId: target, bodyText: 'Sent snapshot', messageType: 'chat', hasMedia: false }
    ]);
  });

  it('reads private history and quote targets across persisted phone/LID aliases within one runtime', async () => {
    const findMany = vi.fn(async (_args: { where: { AND: unknown[] } }) => [{ id: 'document', message: { waMsgId: 'message' } }]);
    const identities = new IdentityAddressTestDouble([{ wid: '351900000001@c.us',
      aliases: ['351900000001@c.us', '351900000001@s.whatsapp.net', '123@lid', 'unrelated@g.us'] }]);
    const service = new ChatArchiveService({
      waMessageSearchDocument: { findMany },
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findMany: vi.fn(async () => []) }
    } as never, 'account', { runtimeBindingId: 'runtime', identityAddresses: identities });
    const result = await service.resolveMessageDocumentIds({ chatId: '351900000001@s.whatsapp.net', waMsgIds: ['message'] });
    expect(result.get('message')).toBe('document');
    const base = findMany.mock.calls[0]![0].where.AND[0];
    expect(base).toMatchObject({ runtimeBindingId: 'runtime', redactedAt: null,
      AND: expect.arrayContaining([{ chatId: { in: expect.arrayContaining(['351900000001@s.whatsapp.net', '351900000001@c.us', '123@lid']) } }]) });
    expect(JSON.stringify(base)).not.toContain('unrelated@g.us');
  });
  it('projects bounded chat previews with readable identities and safe mention text', async () => {
    const findMany = vi.fn(async (_args: unknown) => [{ id: 'last', chatId: 'group@g.us', timestamp: new Date('2026-11-06T18:42:00Z'),
      authorWid: '111@c.us', fromMe: false, bodyText: 'Hello @222\n' + '🙂'.repeat(170), messageType: 'chat',
      mentions: [{ mentionedWid: '222@c.us', token: '@222', startOffset: 6, length: 4 }] }]);
    const identityAddresses = new IdentityAddressTestDouble([{ wid: '111@c.us', displayName: 'Ana' }, { wid: '222@c.us', displayName: 'Bruno' }]);
    const service = new ChatArchiveService({ waMessageSearchDocument: { findMany }, sensitiveMessageSuppression: { findMany: vi.fn(async () => []) } } as never,
      'test', { runtimeBindingId: 'runtime', identityAddresses });
    const previews = await service.messagePreviewsById({ searchDocumentIds: ['last'] });
    expect(previews[0]).toMatchObject({ authorName: 'Ana', sentAt: '2026-11-06T18:42:00.000Z', type: 'chat' });
    expect(previews[0]!.text).toContain('Hello @Bruno ');
    expect(previews[0]!.text).not.toContain('@222');
    expect(Array.from(previews[0]!.text)).toHaveLength(161);
    expect(previews[0]!.text.endsWith('…')).toBe(true);
    expect(findMany.mock.calls[0]![0]).toMatchObject({ where: { runtimeBindingId: 'runtime', redactedAt: null,
      AND: expect.arrayContaining([{ message: { is: { archiveDisposition: { notIn: ['technical_hidden', 'unsupported_diagnostic'] } } } }]) } });
    await expect(service.messagePreviewsById({ searchDocumentIds: Array(101).fill('id') })).rejects.toThrow('100');
  });

  it('loads cached group and private thumbnails through persisted aliases without downloading', async () => {
    const read = vi.fn(async () => Buffer.from('photo'));
    const findMany = vi.fn(async (_args: unknown) => [{ wid: '111@c.us', mimeType: 'image/jpeg', storageKey: 'private-photo' }, { wid: 'group@g.us', mimeType: 'image/png', storageKey: 'group-photo' }]);
    const service = new ChatArchiveService({ waArchiveAvatar: { findMany } } as never, 'test', { runtimeBindingId: 'runtime',
      identityAddresses: new IdentityAddressTestDouble([{ wid: '111@c.us', aliases: ['111@c.us', '111@lid'] }]),
      mediaStore: { read, write: vi.fn(), delete: vi.fn() } });
    const photos = await service.conversationAvatarDataUrls(['111@lid', 'group@g.us', 'missing@g.us']);
    expect(photos.get('111@lid')).toBe('data:image/jpeg;base64,cGhvdG8=');
    expect(photos.get('group@g.us')).toBe('data:image/png;base64,cGhvdG8=');
    expect(photos.has('missing@g.us')).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({ where: { runtimeBindingId: 'runtime', wid: { in: expect.arrayContaining(['111@lid', '111@c.us', 'group@g.us']) } } });
  });

  it.each([0, 2, 50])('does not build a snippet for %i matches', async matchCount => {
    const findFirst = vi.fn();
    const findMany = vi.fn();
    const service = new ChatArchiveService({
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { count: vi.fn().mockResolvedValueOnce(matchCount).mockResolvedValueOnce(100), findFirst, findMany }
    } as never, 'test', { runtimeBindingId: 'runtime-1' });
    expect(await service.searchSnippetSelection({ chatId: 'group@g.us', query: 'needle', snapshotAt: new Date() }))
      .toMatchObject({ matchCount, searchDocumentIds: [], coversFullConversation: false });
    expect(findFirst).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('selects exactly 15 visible neighbours on each side using stable timestamp/id seeks', async () => {
    const stamp = new Date('2026-10-16T10:00:00Z');
    const snapshotAt = new Date('2026-10-16T11:00:00Z');
    const count = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(100);
    const findMany = vi.fn().mockResolvedValueOnce(Array.from({ length: 16 }, (_, i) => ({ id: `before-${i}` })))
      .mockResolvedValueOnce(Array.from({ length: 16 }, (_, i) => ({ id: `after-${i}` })));
    const service = new ChatArchiveService({
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { count, findFirst: vi.fn(async () => ({ id: 'hit', paginationTimestamp: stamp })), findMany }
    } as never, 'test', { runtimeBindingId: 'runtime-1' });
    const selection = await service.searchSnippetSelection({ chatId: 'group@g.us', query: 'needle', snapshotAt });
    expect(selection).toMatchObject({ matchCount: 1, totalMessageCount: 100, omittedBefore: true, omittedAfter: true, coversFullConversation: false, matchDocumentId: 'hit' });
    expect(selection.searchDocumentIds).toEqual([
      ...Array.from({ length: 15 }, (_, i) => `before-${14-i}`), 'hit', ...Array.from({ length: 15 }, (_, i) => `after-${i}`)
    ]);
    const matchWhere = count.mock.calls[0]![0].where;
    expect(matchWhere).toMatchObject({ AND: [expect.objectContaining({ runtimeBindingId: 'runtime-1', redactedAt: null,
      AND: expect.arrayContaining([{ firstArchivedAt: { lte: snapshotAt } }, { chatId: { in: ['group@g.us'] } },
        { message: { is: { archiveDisposition: { notIn: ['technical_hidden', 'unsupported_diagnostic'] } } } }]) }),
      { searchText: { contains: 'needle', mode: 'insensitive' } }] });
    expect(findMany.mock.calls[0]![0]).toMatchObject({ take: 16, orderBy: [{ paginationTimestamp: 'desc' }, { id: 'desc' }],
      where: { AND: [expect.any(Object), { OR: [{ paginationTimestamp: { lt: stamp } }, { paginationTimestamp: stamp, id: { lt: 'hit' } }] }] } });
  });

  it('recognizes a complete short conversation without duplicating the matching row', async () => {
    const service = new ChatArchiveService({
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { count: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(3),
        findFirst: vi.fn(async () => ({ id: 'hit', paginationTimestamp: new Date() })),
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]) }
    } as never, 'test');
    expect(await service.searchSnippetSelection({ chatId: 'group@g.us', query: 'needle', snapshotAt: new Date() }))
      .toMatchObject({ searchDocumentIds: ['hit', 'a', 'b'], coversFullConversation: true, omittedBefore: false, omittedAfter: false });
  });

  it.each([
    { fromMe: true }, { body: '/help' }, { context: 'private' as const, chatId: 'private@lid' },
    { chatId: 'unknown@g.us' }
  ])('archives without enrollment, account settings or profile selection %j', async overrides => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: { findUnique: vi.fn(async () => null) },
      $transaction: vi.fn(async callback => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    await expect(service.archiveMessageIfEligible(message(overrides))).resolves.toMatchObject({ archived: true });
    expect(tx.waMessage.upsert).toHaveBeenCalledOnce();
  });

  it('retains technical rows in the ledger while projecting semantic system activity', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot');
    const policy = {
      unitIds: ['scope-1'],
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
    }))).resolves.toMatchObject({ archived: true });
    await expect(service.archiveMessageIfEligible(message({
      id: 'disappearing-msg',
      type: 'disappearing_messages',
      body: 'Disappearing messages were turned off'
    }))).resolves.toMatchObject({ archived: true });
    await expect(service.archiveMessageIfEligible(message({
      id: 'protocol-msg',
      type: 'protocol',
      fromMe: true,
      body: ''
    }))).resolves.toMatchObject({ archived: true });

    expect(tx.waMessage.upsert).toHaveBeenCalledTimes(3);
    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledTimes(1);
    expect(tx.waMessageSearchDocument.deleteMany).toHaveBeenCalledTimes(2);
    expect(tx.waMessage.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
      create: expect.objectContaining({ archiveDisposition: 'technical_hidden' })
    }));
    expect(tx.waMessage.upsert).toHaveBeenNthCalledWith(2, expect.objectContaining({
      create: expect.objectContaining({ archiveDisposition: 'semantic_system' })
    }));
    expect(tx.waMessage.upsert).toHaveBeenNthCalledWith(3, expect.objectContaining({
      create: expect.objectContaining({ archiveDisposition: 'technical_hidden' })
    }));
  });

  it('quarantines an opaque provider object without downloading media or losing provenance', async () => {
    const tx = transactionHarness();
    const downloadMedia = vi.fn(async () => ({
      buffer: Buffer.from('private-provider-bytes'),
      mimeType: 'application/octet-stream'
    }));
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessage(message({
      id: 'opaque-object',
      type: 'unknown',
      body: '',
      hasMedia: true,
      archive: {
        version: 1,
        disposition: 'unsupported_diagnostic',
        reason: 'opaque_provider_object',
        providerId: 'whatsmeow',
        observationKind: 'content',
        sourceEventId: 'event:opaque-object',
        detectedObjectTypes: ['requestPhoneNumberMessage']
      }
    }), { groupId: 'group-1', downloadMedia })).resolves.toMatchObject({
      archived: true,
      archiveDisposition: 'unsupported_diagnostic'
    });

    expect(downloadMedia).not.toHaveBeenCalled();
    expect(tx.waMessageSearchDocument.upsert).not.toHaveBeenCalled();
    expect(tx.waMessageSearchDocument.deleteMany).toHaveBeenCalledWith({
      where: { waMessageId: 'wa-message-row-1', redactedAt: null }
    });
    expect(tx.waMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        archiveDisposition: 'unsupported_diagnostic',
        archiveDiagnosticType: 'opaque_provider_object',
        transportProviderId: 'whatsmeow',
        archiveObservationKind: 'content',
        archiveSourceEventId: 'event:opaque-object',
        archiveDetectedObjectTypes: ['requestPhoneNumberMessage']
      })
    }));
  });

  it('archives a literal declared [text] body without rewriting it', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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

  it('records view-once and disappearing as a provider reports them and never clears a recorded flag', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const written = () => (tx.waMessage.upsert.mock.calls.at(-1) as unknown as [{ create: Record<string, unknown>; update: Record<string, unknown> }])[0];

    await service.archiveMessage(message({ id: 'photo-1', body: 'look', privacy: { viewOnce: false, disappearing: true } }), { groupId: 'group-1' });
    expect(written().create).toMatchObject({ archiveViewOnce: false, archiveDisappearing: true });
    expect(written().update).toMatchObject({ archiveViewOnce: false, archiveDisappearing: true });

    // A later observation of a message already recorded as view-once keeps that record.
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us', authorWid: 'alice@c.us', fromMe: false, timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'chat', payloadJson: null, hasMedia: false, archiveViewOnce: true, archiveDisappearing: null,
      searchDocument: { bodyText: 'look', language: null, expiresAt: null }, reply: null
    });
    await service.archiveMessage(message({ id: 'photo-1', body: 'look', privacy: { viewOnce: false, disappearing: false } }), { groupId: 'group-1' });
    expect(written().update).toMatchObject({ archiveViewOnce: true, archiveDisappearing: false });

    // The bot's own send knows view-once but not disappearing: the disappearing record stays as it is.
    await service.archiveMessage(message({ id: 'photo-1', body: 'look', privacy: { viewOnce: false } }), { groupId: 'group-1' });
    expect(written().update).toMatchObject({ archiveViewOnce: true });
    expect(written().create).not.toHaveProperty('archiveDisappearing');
    expect(written().update).not.toHaveProperty('archiveDisappearing');

    // A provider that cannot tell leaves whatever is recorded.
    await service.archiveMessage(message({ id: 'photo-1', body: 'look' }), { groupId: 'group-1' });
    expect(written().create).not.toHaveProperty('archiveViewOnce');
    expect(written().update).not.toHaveProperty('archiveViewOnce');
    expect(written().update).not.toHaveProperty('archiveDisappearing');
  });

  it('persists an explicit album association and preserves it when replay omits it', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async callback => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const item = message({ type: 'image', body: 'Album photo', hasMedia: true });
    const options = { groupId: 'group-1' };
    const association = { albumParentStanzaId: 'album-parent', albumItemIndex: 0 };
    await service.archiveMessage({ ...item, albumAssociation: { parentStanzaId: 'album-parent', itemIndex: 0 } }, options);
    expect(tx.waMessage.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      create: expect.objectContaining(association), update: expect.objectContaining(association)
    }));
    await service.archiveMessage(item, options);
    const [replay] = tx.waMessage.upsert.mock.lastCall as unknown as [{ update: Record<string, unknown> }];
    expect(replay.update).not.toHaveProperty('albumParentStanzaId');
    expect(replay.update).not.toHaveProperty('albumItemIndex');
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
    const searchDocumentUpsertCalls = tx.waMessageSearchDocument.upsert.mock.calls as unknown as Array<[
      { create?: Record<string, unknown>; update?: Record<string, unknown> }
    ]>;
    const searchDocumentUpsert = searchDocumentUpsertCalls[0]?.[0];
    expect(searchDocumentUpsert?.create).toMatchObject({
      paginationTimestamp: new Date('2026-06-12T10:00:00.000Z')
    });
    expect(searchDocumentUpsert?.update).not.toHaveProperty('firstArchivedAt');
    expect(searchDocumentUpsert?.update).not.toHaveProperty('paginationTimestamp');
    expect(searchDocumentUpsert?.update).not.toHaveProperty('nativeContentJson');
  });

  it('records an exact live edit as a forward-only archive event and replaces searchable text', async () => {
    const tx = transactionHarness();
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us',
      authorWid: 'alice@c.us',
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'chat',
      archiveDisposition: 'user_content',
      archiveDiagnosticType: null,
      transportProviderId: 'whatsmeow',
      archiveObservationKind: 'content',
      archiveSourceEventId: 'original-source-event',
      archiveDetectedObjectTypes: null,
      payloadJson: null,
      hasMedia: false,
      searchDocument: {
        bodyText: 'before edit',
        searchText: 'before edit',
        language: null,
        expiresAt: null,
        redactedAt: null
      },
      reply: null
    });
    const service = new ChatArchiveService({
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const receivedAt = new Date('2026-06-12T10:02:01.000Z');

    await expect(service.archiveMessage(message({
      body: 'after edit',
      archive: {
        version: 1,
        disposition: 'user_content',
        providerId: 'whatsmeow',
        observationKind: 'update',
        sourceEventId: 'edit-source-event',
        mutation: { kind: 'edit', occurredAt: '2026-06-12T10:02:00.000Z' }
      }
    }), { groupId: 'group-1', receivedAt })).resolves.toMatchObject({ archived: true });

    expect(tx.waObjectStateEvent.upsert).toHaveBeenCalledWith({
      where: {
        runtimeBindingId_sourceWaMsgId: {
          runtimeBindingId: 'test-bot',
          sourceWaMsgId: 'edit-source-event'
        }
      },
      create: expect.objectContaining({
        targetWaMessageId: 'wa-message-row-1',
        targetWaMsgId: 'msg-1',
        eventKind: 'MESSAGE_EDIT',
        actorWid: 'alice@c.us',
        occurredAt: new Date('2026-06-12T10:02:00.000Z'),
        receivedAt,
        payloadJson: {
          version: 1,
          kind: 'message_edit',
          before: { bodyText: 'before edit', messageType: 'chat', hasMedia: false },
          after: { bodyText: 'after edit', messageType: 'chat', hasMedia: false }
        }
      }),
      update: {}
    });
    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ bodyText: 'after edit', searchText: 'after edit', nativeContentJson: Prisma.DbNull })
    }));
  });

  it('does not invent edit history from replayed or generic update observations', async () => {
    const tx = transactionHarness();
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us',
      authorWid: 'alice@c.us',
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'chat',
      archiveDisposition: 'user_content',
      archiveDiagnosticType: null,
      transportProviderId: 'whatsmeow',
      archiveObservationKind: 'content',
      archiveSourceEventId: 'original-source-event',
      archiveDetectedObjectTypes: null,
      payloadJson: null,
      hasMedia: false,
      searchDocument: {
        bodyText: 'before edit',
        searchText: 'before edit',
        language: null,
        expiresAt: null,
        redactedAt: null
      },
      reply: null
    });
    const service = new ChatArchiveService({
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await service.archiveMessage(message({
      body: 'generic update',
      archive: {
        version: 1,
        disposition: 'user_content',
        providerId: 'whatsmeow',
        observationKind: 'update',
        sourceEventId: 'generic-update'
      }
    }), { groupId: 'group-1' });
    await service.archiveMessage(message({
      body: 'history edit',
      isHistoryMessage: true,
      archive: {
        version: 1,
        disposition: 'user_content',
        providerId: 'whatsmeow',
        observationKind: 'update',
        sourceEventId: 'history-edit',
        mutation: { kind: 'edit', occurredAt: '2026-06-12T10:02:00.000Z' }
      }
    }), { groupId: 'group-1' });

    expect(tx.waObjectStateEvent.upsert).not.toHaveBeenCalled();
  });

  it('does not let history replay restore explicitly redacted archive content', async () => {
    const tx = transactionHarness();
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us',
      authorWid: 'alice@c.us',
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'poll',
      payloadJson: null,
      hasMedia: false,
      searchDocument: {
        bodyText: '',
        searchText: '',
        language: null,
        expiresAt: new Date('2026-06-12T11:00:00.000Z'),
        redactedAt: new Date('2026-06-12T11:00:00.000Z')
      },
      reply: null
    });
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessage(message({
      id: 'redacted-poll',
      type: 'poll',
      body: 'Sensitive poll recovered from history'
    }), { groupId: 'group-1' })).resolves.toEqual({
      archived: false,
      reason: 'redacted-message',
      chatId: 'group@g.us'
    });

    expect(tx.waMessage.upsert).not.toHaveBeenCalled();
    expect(tx.waMessageSearchDocument.upsert).not.toHaveBeenCalled();
  });

  it('merges complementary canonical payload fields and semantic search text', async () => {
    const tx = transactionHarness();
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us',
      authorWid: 'alice@c.us',
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'event',
      payloadJson: {
        version: 1,
        kind: 'event',
        event: {
          title: 'Community walk',
          startsAt: '2026-06-13T09:00:00.000Z',
          cancelled: false,
          extraGuestsAllowed: false
        }
      },
      hasMedia: false,
      searchDocument: {
        bodyText: 'Community walk',
        searchText: 'Community walk 2026-06-13T09:00:00.000Z',
        language: null,
        expiresAt: null,
        redactedAt: null
      },
      reply: null
    });
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await service.archiveMessage(message({
      id: 'event-complementary',
      type: 'event',
      body: 'Community walk',
      payload: {
        version: 1,
        kind: 'event',
        event: {
          title: 'Community walk',
          description: 'Meet by the river',
          location: { name: 'Riverside' },
          cancelled: false,
          extraGuestsAllowed: true
        }
      }
    }), { groupId: 'group-1' });

    expect(tx.waMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({
        payloadJson: expect.objectContaining({
          event: expect.objectContaining({
            startsAt: '2026-06-13T09:00:00.000Z',
            description: 'Meet by the river',
            location: { name: 'Riverside' },
            extraGuestsAllowed: true
          })
        })
      })
    }));
    expect(tx.waMessageSearchDocument.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({
        searchText: expect.stringContaining('Meet by the river')
      })
    }));
  });

  it('converges on the richer canonical payload regardless of observation order', () => {
    const cases: Array<{
      partial: NormalizedMessagePayload;
      rich: NormalizedMessagePayload;
    }> = [{
      partial: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Lunch?',
          options: [{ id: 'soup', name: 'Soup', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      },
      rich: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Where should we have lunch?',
          options: [
            { id: 'soup', name: 'Soup', ordinal: 1 },
            { id: 'salad', name: 'Salad', ordinal: 2 }
          ],
          selectableOptionsCount: 2,
          endsAt: '2026-06-13T12:00:00.000Z',
          pollType: 'multiple_choice',
          allowAddOption: true,
          hideParticipantName: true
        }
      }
    }, {
      partial: {
        version: 1,
        kind: 'event',
        event: {
          title: 'Walk',
          cancelled: false,
          extraGuestsAllowed: false
        }
      },
      rich: {
        version: 1,
        kind: 'event',
        event: {
          title: 'Community walk',
          description: 'Meet beside the river',
          startsAt: '2026-06-13T09:00:00.000Z',
          endsAt: '2026-06-13T11:00:00.000Z',
          location: { latitude: 38.7, longitude: -9.1, name: 'Riverside' },
          joinLink: 'https://example.test/walk',
          cancelled: true,
          extraGuestsAllowed: true,
          reminderOffsetSeconds: 900
        }
      }
    }, {
      partial: {
        version: 1,
        kind: 'location',
        location: { latitude: 38.7, longitude: -9.1, live: true }
      },
      rich: {
        version: 1,
        kind: 'location',
        location: {
          latitude: 38.7,
          longitude: -9.1,
          name: 'Riverside meeting point',
          address: '1 River Road',
          accuracyMeters: 4,
          speedMetersPerSecond: 1.5,
          live: true,
          sequenceNumber: 8
        }
      }
    }, {
      partial: {
        version: 1,
        kind: 'contacts',
        contacts: [{
          displayName: 'Support',
          phones: ['+351111111111'],
          vcard: 'BEGIN:VCARD\nEND:VCARD',
          selfContact: false
        }]
      },
      rich: {
        version: 1,
        kind: 'contacts',
        contacts: [{
          displayName: 'Community Support',
          phones: ['+351111111111', '+351222222222'],
          vcard: 'BEGIN:VCARD\nFN:Community Support\nTEL:+351111111111\nEND:VCARD',
          selfContact: true
        }]
      }
    }, {
      partial: {
        version: 1,
        kind: 'interactive_response',
        response: { controlType: 'button', selectedLabel: 'Yes' }
      },
      rich: {
        version: 1,
        kind: 'interactive_response',
        response: {
          controlType: 'button',
          selectedId: 'confirm-yes',
          selectedLabel: 'Yes, confirm',
          selectedIndex: 1
        }
      }
    }];

    for (const { partial, rich } of cases) {
      expect(mergeNormalizedMessagePayload(partial, rich)).toEqual(rich);
      expect(mergeNormalizedMessagePayload(rich, partial)).toEqual(rich);
    }
  });

  it('replaces synthetic migrated poll option ids when replay supplies canonical ids', async () => {
    const tx = transactionHarness();
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us',
      authorWid: 'alice@c.us',
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'poll',
      payloadJson: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Lunch?',
          options: [{ id: 'legacy:1', name: 'Soup', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      },
      hasMedia: false,
      searchDocument: {
        bodyText: 'Lunch?',
        searchText: 'Lunch?\nSoup',
        language: null,
        expiresAt: null,
        redactedAt: null
      },
      reply: null
    });
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await service.archiveMessage(message({
      id: 'poll-replay',
      type: 'poll',
      body: 'Lunch?',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Lunch?',
          options: [{ id: 'sha256:soup', name: 'Soup', ordinal: 1 }],
          selectableOptionsCount: 0,
          allowAddOption: false,
          hideParticipantName: false
        }
      }
    }), { groupId: 'group-1' });

    expect(tx.waMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({
        payloadJson: expect.objectContaining({
          poll: expect.objectContaining({
            options: [{ id: 'sha256:soup', name: 'Soup', ordinal: 1 }],
            selectableOptionsCount: 0
          })
        })
      })
    }));
  });

  it('preserves distinct same-name contacts unless a phone or vCard identity overlaps', async () => {
    const tx = transactionHarness();
    tx.waMessage.findUnique.mockResolvedValue({
      chatId: 'group@g.us',
      authorWid: 'alice@c.us',
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'multi_vcard',
      payloadJson: {
        version: 1,
        kind: 'contacts',
        contacts: [{
          displayName: 'Support',
          phones: ['+351111111111'],
          vcard: 'BEGIN:VCARD\nUID:first\nEND:VCARD',
          selfContact: false
        }]
      },
      hasMedia: false,
      searchDocument: {
        bodyText: 'Support',
        searchText: 'Support +351111111111',
        language: null,
        expiresAt: null,
        redactedAt: null
      },
      reply: null
    });
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await service.archiveMessage(message({
      id: 'contacts-replay',
      type: 'multi_vcard',
      body: 'Support',
      payload: {
        version: 1,
        kind: 'contacts',
        contacts: [{
          displayName: 'Support',
          phones: ['+351222222222'],
          vcard: 'BEGIN:VCARD\nUID:second\nEND:VCARD',
          selfContact: false
        }]
      }
    }), { groupId: 'group-1' });

    expect(tx.waMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({
        payloadJson: expect.objectContaining({
          contacts: [
            expect.objectContaining({ phones: ['+351111111111'] }),
            expect.objectContaining({ phones: ['+351222222222'] })
          ]
        })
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
      unitIds: []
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessageIfEligible(message({
      context: 'private',
      chatId: 'alice@c.us',
      authorWid: 'bot@c.us',
      senderWid: 'bot@c.us',
      fromMe: true,
      body: 'hello from the bot'
    }))).resolves.toMatchObject({
      archived: true,
      chatId: 'alice@c.us'
    });
  });

  it('archives enrolled managed group messages by default without manual scope bindings', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: []
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    await expect(service.archiveMessageIfEligible(message({ body: 'hello automatic archive' })))
      .resolves.toMatchObject({ archived: true, groupId: 'group-1', unitIds: [] });
    expect(tx.waMessage.upsert).toHaveBeenCalledTimes(1);
  });

  it('remembers managed group display names when archiving', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          displayName: 'Launch Group',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: []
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

  it('archives eligible group messages with searchable text, retention, and mentions', async () => {
    const tx = transactionHarness();
    const groupRegistryFindUnique = vi.fn(async () => ({
      id: 'group-1',
      chatId: 'group@g.us',
      enrollmentStatus: EnrollmentStatus.ENROLLED,
      communityMetadata: null,
      chatProfiles: [{ botProfileId: 'scope-1' }]
    }));
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
      })
    );

    expect(result).toMatchObject({
      archived: true,
      waMessageId: 'wa-message-row-1',
      searchDocumentId: 'search-doc-1',
      chatId: 'group@g.us',
      groupId: 'group-1',
      unitIds: ['scope-1']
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
        bodyLength: 19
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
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
    }));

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
    }));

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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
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
    }), {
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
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
    }), { downloadMedia: smallDownload }))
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
    }), { downloadMedia: bulkyDownload }))
      .resolves.toMatchObject({ archived: true });
    expect(lastMediaCreate(tx)).toMatchObject({
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 6 * 1024 * 1024,
      retentionClass: 'INDEFINITE',
      expiresAt: null
    });

    const oversizedDownload = vi.fn();
    await expect(service.archiveMessageIfEligible(message({
      id: 'oversized-media',
      type: 'document',
      body: '',
      hasMedia: true,
      media: { filename: 'backup.zip', mimeType: 'application/zip', sizeBytes: 26 * 1024 * 1024 }
    }), { downloadMedia: oversizedDownload }))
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

  it('attributes captured messages only to the attached profile', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-child' }]
        }))
      },
      botProfile: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'scope-child') {
            return { id: 'scope-child', parentProfileId: 'scope-global' };
          }
          if (where.id === 'scope-global') {
            return { id: 'scope-global', parentProfileId: null };
          }
          return null;
        })
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never);

    await expect(service.archiveMessageIfEligible(message({ body: 'hello' }))).resolves.toMatchObject({
      archived: true,
      groupId: 'group-1',
      unitIds: ['scope-child']
    });
  });

  it('replays recent eligible chat history from the transport archive window', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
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
      {
        since: new Date('2026-06-12T09:15:00.000Z'),
        until: new Date('2026-06-12T10:00:00.000Z'),
        limit: 25
      }
    )).resolves.toMatchObject({
      chatId: 'group@g.us',
      fetched: 6,
      considered: 4,
      archived: 4,
      skipped: 0,
      skippedReasons: {}
    });
    expect(prepareChatHistoryForArchive).toHaveBeenCalledWith('group@g.us', {
      syncHistory: undefined,
      syncWaitMs: 3000,
      syncMessageCount: 25
    });
    expect(getChatMessages).toHaveBeenCalledWith('group@g.us', { limit: 25 });
    expect(tx.waMessage.upsert).toHaveBeenCalledTimes(4);
  });

  it('reconciles complete poll readback during replay so exports have a current vote snapshot', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
        }))
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot');
    const poll = message({
      id: 'poll-1',
      type: 'poll',
      body: 'Choose one',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Choose one',
          options: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      }
    });
    const vote = {
      sourceWaMsgId: 'poll-update-1',
      pollWaMsgId: 'poll-1',
      pollChatId: 'group@g.us',
      voterWid: 'alice@c.us',
      selectedOptions: [{ id: 'option-a', name: 'Alpha', number: 1 }],
      selectedOptionIds: ['option-a'],
      selectedOptionNames: ['Alpha'],
      selectedOptionNumbers: [1],
      interactedAt: new Date('2026-06-12T09:40:00.000Z')
    } satisfies PollVoteUpdate;
    const getPollVotes = vi.fn(async () => ({
      pollWaMsgId: 'poll-1',
      coverage: 'complete' as const,
      source: 'whatsmeow',
      votes: [vote]
    }));
    const archivePollVote = vi.spyOn(service, 'archivePollVote').mockResolvedValue({
      archived: true,
      eventId: 'state-1',
      chatId: 'group@g.us',
      sourceWaMsgId: 'poll-update-1',
      targetWaMsgId: 'poll-1'
    });

    await service.replayChatHistoryIfEligible(
      {
        prepareChatHistoryForArchive: vi.fn(async () => ({ chatId: 'group@g.us' })),
        getChatMessages: vi.fn(async () => [poll]),
        getPollVotes
      } as never,
      'group@g.us',
      { limit: 25 }
    );

    expect(getPollVotes).toHaveBeenCalledWith('poll-1');
    expect(archivePollVote).toHaveBeenCalledWith(vote);
  });

  it('does not turn a source-less current poll snapshot into a timeline event', async () => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'test-bot');
    vi.spyOn(service, 'archiveMessageIfEligible').mockResolvedValue({
      archived: true,
      waMessageId: 'poll-1',
      chatId: 'group@g.us',
      unitIds: ['scope-1']
    });
    const poll = message({
      id: 'poll-1',
      type: 'poll',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Choose one',
          options: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      }
    });
    const archivePollVote = vi.spyOn(service, 'archivePollVote');

    await service.replayChatHistoryIfEligible(
      {
        prepareChatHistoryForArchive: vi.fn(async () => ({ chatId: 'group@g.us' })),
        getChatMessages: vi.fn(async () => [poll]),
        getPollVotes: vi.fn(async () => ({
          pollWaMsgId: poll.id,
          coverage: 'complete' as const,
          source: 'whatsapp-web.js-private-probe',
          votes: [{
            pollWaMsgId: poll.id,
            pollChatId: 'group@g.us',
            voterWid: 'alice@c.us',
            selectedOptions: [{ id: 'option-a', name: 'Alpha', number: 1 }],
            selectedOptionIds: ['option-a'],
            selectedOptionNames: ['Alpha'],
            selectedOptionNumbers: [1]
          }]
        }))
      } as never,
      'group@g.us',
      { limit: 25 }
    );

    expect(archivePollVote).not.toHaveBeenCalled();
  });

  it('archives typed history state only after target messages and acknowledges successful sources', async () => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'test-bot');
    const sequence: string[] = [];
    vi.spyOn(service, 'archiveMessageIfEligible').mockImplementation(async (candidate) => {
      sequence.push(`message:${candidate.id}`);
      return {
        archived: true,
        waMessageId: candidate.id,
        chatId: candidate.chatId,
        unitIds: ['scope-1']
      };
    });
    const vote = {
      sourceWaMsgId: 'vote-update-1',
      pollWaMsgId: 'poll-origin-1',
      pollChatId: 'group@g.us',
      voterWid: 'member@lid',
      selectedOptions: [],
      selectedOptionIds: [],
      selectedOptionNames: [],
      selectedOptionNumbers: [],
      interactedAt: new Date('2026-08-04T10:03:00.000Z')
    } satisfies PollVoteUpdate;
    const response = {
      sourceWaMsgId: 'response-update-1',
      targetWaMsgId: 'event-origin-1',
      chatId: 'group@g.us',
      actorWid: 'member@lid',
      occurredAt: new Date('2026-08-04T10:02:00.000Z'),
      removed: false,
      payload: { version: 1 as const, kind: 'event_response' as const, response: 'going' as const }
    } satisfies ObjectStateUpdate;
    const outsideWindow = {
      ...response,
      sourceWaMsgId: 'response-before-window',
      occurredAt: new Date('2026-08-04T09:00:00.000Z')
    } satisfies ObjectStateUpdate;
    vi.spyOn(service, 'archiveTransportObjectStateUpdate').mockImplementation(async (update) => {
      sequence.push(`state:${update.sourceWaMsgId}`);
      return {
        archived: true,
        eventId: update.sourceWaMsgId,
        chatId: update.chatId,
        sourceWaMsgId: update.sourceWaMsgId,
        targetWaMsgId: update.targetWaMsgId
      };
    });
    vi.spyOn(service, 'archivePollVote').mockImplementation(async (update) => {
      sequence.push(`state:${update.sourceWaMsgId}`);
      return {
        archived: true,
        eventId: update.sourceWaMsgId ?? '',
        chatId: 'group@g.us',
        sourceWaMsgId: update.sourceWaMsgId ?? '',
        targetWaMsgId: update.pollWaMsgId
      };
    });
    const acknowledgeObjectStateUpdates = vi.fn(async (sourceWaMsgIds: string[]) => ({
      deleted: sourceWaMsgIds.length
    }));

    await service.replayChatHistoryIfEligible({
      prepareChatHistoryForArchive: vi.fn(async () => ({ chatId: 'group@g.us' })),
      getChatHistoryForArchive: vi.fn(async () => ({
        messages: [
          message({ id: 'poll-origin-1', timestamp: new Date('2026-08-04T10:00:00.000Z') }),
          message({ id: 'event-origin-1', timestamp: new Date('2026-08-04T10:01:00.000Z') })
        ],
        pollVotes: [vote],
        objectStateUpdates: [response, outsideWindow]
      })),
      acknowledgeObjectStateUpdates,
      downloadMedia: vi.fn(async () => null)
    } as never, 'group@g.us', {
      since: new Date('2026-08-04T10:00:00.000Z'),
      limit: 25
    });

    expect(sequence).toEqual([
      'message:poll-origin-1',
      'message:event-origin-1',
      'state:response-update-1',
      'state:vote-update-1'
    ]);
    expect(acknowledgeObjectStateUpdates).toHaveBeenCalledWith([
      'response-update-1',
      'vote-update-1'
    ]);
  });

  it('keeps failed pending state staged and acknowledges it after a later bounded recovery', async () => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'test-bot');
    const vote = {
      sourceWaMsgId: 'vote-update-retry',
      pollWaMsgId: 'poll-origin-1',
      pollChatId: 'group@g.us',
      voterWid: 'member@lid',
      selectedOptions: [],
      selectedOptionIds: [],
      selectedOptionNames: [],
      selectedOptionNumbers: [],
      interactedAt: new Date('2026-08-04T10:03:00.000Z')
    } satisfies PollVoteUpdate;
    const archivePollVote = vi.spyOn(service, 'archivePollVote')
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce({
        archived: true,
        eventId: 'state-1',
        chatId: 'group@g.us',
        sourceWaMsgId: vote.sourceWaMsgId,
        targetWaMsgId: vote.pollWaMsgId
      });
    const getPendingObjectStateUpdates = vi.fn(async () => ({
      pollVotes: [vote],
      objectStateUpdates: []
    }));
    const acknowledgeObjectStateUpdates = vi.fn(async () => ({ deleted: 1 }));
    const transport = { getPendingObjectStateUpdates, acknowledgeObjectStateUpdates } as never;

    await expect(service.recoverPendingObjectStateUpdates(transport, 10)).resolves.toEqual({
      supported: true,
      fetched: 1,
      archived: 0,
      acknowledged: 0,
      deferred: 1
    });
    expect(acknowledgeObjectStateUpdates).not.toHaveBeenCalled();

    await expect(service.recoverPendingObjectStateUpdates(transport, 10)).resolves.toEqual({
      supported: true,
      fetched: 1,
      archived: 1,
      acknowledged: 1,
      deferred: 0
    });
    expect(archivePollVote).toHaveBeenCalledTimes(2);
    expect(getPendingObjectStateUpdates).toHaveBeenNthCalledWith(1, 10);
    expect(getPendingObjectStateUpdates).toHaveBeenNthCalledWith(2, 10);
    expect(acknowledgeObjectStateUpdates).toHaveBeenCalledWith(['vote-update-retry']);
  });

  it('acknowledges a terminal poison row so a bounded oldest-first queue keeps progressing', async () => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'test-bot');
    const poison = {
      sourceWaMsgId: 'false_group@g.us_vote-poison_member@lid',
      pollWaMsgId: 'false_group@g.us_poll-origin_owner@lid',
      pollChatId: 'group@g.us',
      voterWid: 'member@lid',
      selectedOptions: [],
      selectedOptionIds: [],
      selectedOptionNames: [],
      selectedOptionNumbers: [],
      interactedAt: new Date('2026-08-04T10:00:00.000Z')
    } satisfies PollVoteUpdate;
    const valid = {
      ...poison,
      sourceWaMsgId: 'false_group@g.us_vote-valid_member@lid',
      interactedAt: new Date('2026-08-04T10:01:00.000Z')
    } satisfies PollVoteUpdate;
    const pending = [poison, valid];
    const getPendingObjectStateUpdates = vi.fn(async (limit: number) => ({
      pollVotes: pending.slice(0, limit),
      objectStateUpdates: []
    }));
    const acknowledgeObjectStateUpdates = vi.fn(async (sourceWaMsgIds: string[]) => {
      for (const sourceWaMsgId of sourceWaMsgIds) {
        const index = pending.findIndex((vote) => vote.sourceWaMsgId === sourceWaMsgId);
        if (index >= 0) {
          pending.splice(index, 1);
        }
      }
      return { deleted: sourceWaMsgIds.length };
    });
    vi.spyOn(service, 'archivePollVote').mockImplementation(async (vote) => vote === poison
      ? {
          archived: false,
          reason: 'invalid-event',
          sourceWaMsgId: vote.sourceWaMsgId ?? '',
          targetWaMsgId: vote.pollWaMsgId
        }
      : {
          archived: true,
          eventId: 'state-valid',
          chatId: 'group@g.us',
          sourceWaMsgId: vote.sourceWaMsgId ?? '',
          targetWaMsgId: vote.pollWaMsgId
        });
    const transport = { getPendingObjectStateUpdates, acknowledgeObjectStateUpdates } as never;

    await expect(service.recoverPendingObjectStateUpdates(transport, 1)).resolves.toMatchObject({
      fetched: 1,
      archived: 0,
      acknowledged: 1,
      deferred: 0
    });
    await expect(service.recoverPendingObjectStateUpdates(transport, 1)).resolves.toMatchObject({
      fetched: 1,
      archived: 1,
      acknowledged: 1,
      deferred: 0
    });
    expect(acknowledgeObjectStateUpdates).toHaveBeenNthCalledWith(1, [
      'false_group@g.us_vote-poison_member@lid'
    ]);
    expect(acknowledgeObjectStateUpdates).toHaveBeenNthCalledWith(2, [
      'false_group@g.us_vote-valid_member@lid'
    ]);
    expect(pending).toEqual([]);
  });

  it('bounds missing-target retries and removes terminal privacy shadows', async () => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'test-bot');
    const now = new Date('2026-08-04T12:00:00.000Z');
    const vote = (
      sourceWaMsgId: string,
      pollWaMsgId: string,
      interactedAt: string
    ): PollVoteUpdate => ({
      sourceWaMsgId,
      pollWaMsgId,
      pollChatId: 'group@g.us',
      voterWid: 'member@lid',
      selectedOptions: [],
      selectedOptionIds: [],
      selectedOptionNames: [],
      selectedOptionNumbers: [],
      interactedAt: new Date(interactedAt)
    });
    const staleMissing = vote(
      'false_group@g.us_vote-stale_member@lid',
      'false_group@g.us_poll-missing_owner@lid',
      '2026-08-03T11:59:59.999Z'
    );
    const recentMissing = vote(
      'false_group@g.us_vote-recent_member@lid',
      'false_group@g.us_poll-recent_owner@lid',
      '2026-08-04T11:59:00.000Z'
    );
    const redacted = vote(
      'false_group@g.us_vote-redacted_member@lid',
      'false_group@g.us_poll-redacted_owner@lid',
      '2026-08-04T11:59:30.000Z'
    );
    const expired = vote(
      'false_group@g.us_vote-expired_member@lid',
      'false_group@g.us_poll-expired_owner@lid',
      '2026-08-04T11:59:45.000Z'
    );
    vi.spyOn(service, 'archivePollVote').mockImplementation(async (candidate) => ({
      archived: false,
      reason: candidate === redacted
        ? 'target-redacted'
        : candidate === expired
          ? 'target-expired'
          : 'target-not-archived',
      sourceWaMsgId: candidate.sourceWaMsgId ?? '',
      targetWaMsgId: candidate.pollWaMsgId
    }));
    const deleteArchiveShadows = vi.fn(async () => ({
      deleted: 3,
      pollCreations: 3,
      objectStateEvents: 3
    }));
    const acknowledgeObjectStateUpdates = vi.fn(async (sourceWaMsgIds: string[]) => ({
      deleted: sourceWaMsgIds.length
    }));
    const transport = {
      getPendingObjectStateUpdates: vi.fn(async () => ({
        pollVotes: [staleMissing, recentMissing, redacted, expired],
        objectStateUpdates: []
      })),
      deleteArchiveShadows,
      acknowledgeObjectStateUpdates
    } as never;

    await expect(service.recoverPendingObjectStateUpdates(transport, 10, now)).resolves.toEqual({
      supported: true,
      fetched: 4,
      archived: 0,
      acknowledged: 3,
      deferred: 1
    });
    expect(deleteArchiveShadows).toHaveBeenCalledWith({
      messageIds: [
        'false_group@g.us_poll-missing_owner@lid',
        'false_group@g.us_poll-redacted_owner@lid',
        'false_group@g.us_poll-expired_owner@lid'
      ]
    });
    expect(acknowledgeObjectStateUpdates).toHaveBeenCalledWith([
      'false_group@g.us_vote-stale_member@lid',
      'false_group@g.us_vote-redacted_member@lid',
      'false_group@g.us_vote-expired_member@lid'
    ]);
  });

  it('keeps a terminal privacy event pending until provider shadow cleanup succeeds', async () => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'test-bot');
    const redacted = {
      sourceWaMsgId: 'false_group@g.us_vote-redacted_member@lid',
      pollWaMsgId: 'false_group@g.us_poll-redacted_owner@lid',
      pollChatId: 'group@g.us',
      voterWid: 'member@lid',
      selectedOptions: [],
      selectedOptionIds: [],
      selectedOptionNames: [],
      selectedOptionNumbers: [],
      interactedAt: new Date('2026-08-04T11:59:30.000Z')
    } satisfies PollVoteUpdate;
    vi.spyOn(service, 'archivePollVote').mockResolvedValue({
      archived: false,
      reason: 'target-redacted',
      sourceWaMsgId: redacted.sourceWaMsgId,
      targetWaMsgId: redacted.pollWaMsgId
    });
    const acknowledgeObjectStateUpdates = vi.fn(async () => ({ deleted: 1 }));

    await expect(service.recoverPendingObjectStateUpdates({
      getPendingObjectStateUpdates: vi.fn(async () => ({ pollVotes: [redacted], objectStateUpdates: [] })),
      deleteArchiveShadows: vi.fn(async () => {
        throw new Error('provider shadow store unavailable');
      }),
      acknowledgeObjectStateUpdates
    } as never, 10, new Date('2026-08-04T12:00:00.000Z'))).resolves.toEqual({
      supported: true,
      fetched: 1,
      archived: 0,
      acknowledged: 0,
      deferred: 1
    });
    expect(acknowledgeObjectStateUpdates).not.toHaveBeenCalled();
  });

  it('treats replay until as an exclusive boundary for messages and object state', async () => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'test-bot');
    const until = new Date('2026-08-04T10:02:00.000Z');
    const sequence: string[] = [];
    vi.spyOn(service, 'archiveMessageIfEligible').mockImplementation(async (candidate) => {
      sequence.push(`message:${candidate.id}`);
      return {
        archived: true,
        waMessageId: candidate.id,
        chatId: candidate.chatId,
        unitIds: ['scope-1']
      };
    });
    vi.spyOn(service, 'archiveTransportObjectStateUpdate').mockImplementation(async (update) => {
      sequence.push(`state:${update.sourceWaMsgId}`);
      return {
        archived: true,
        eventId: update.sourceWaMsgId,
        chatId: update.chatId,
        sourceWaMsgId: update.sourceWaMsgId,
        targetWaMsgId: update.targetWaMsgId
      };
    });
    const stateUpdate = (sourceWaMsgId: string, occurredAt: Date): ObjectStateUpdate => ({
      sourceWaMsgId,
      targetWaMsgId: 'event-origin-1',
      chatId: 'group@g.us',
      actorWid: 'member@lid',
      occurredAt,
      removed: false,
      payload: { version: 1, kind: 'event_response', response: 'going' }
    });
    const acknowledgeObjectStateUpdates = vi.fn(async (sourceWaMsgIds: string[]) => ({
      deleted: sourceWaMsgIds.length
    }));

    await service.replayChatHistoryIfEligible({
      prepareChatHistoryForArchive: vi.fn(async () => ({ chatId: 'group@g.us' })),
      getChatHistoryForArchive: vi.fn(async () => ({
        messages: [
          message({ id: 'event-origin-1', timestamp: new Date('2026-08-04T10:01:00.000Z') }),
          message({ id: 'message-at-until', timestamp: until })
        ],
        pollVotes: [],
        objectStateUpdates: [
          stateUpdate('response-before-until', new Date('2026-08-04T10:01:59.999Z')),
          stateUpdate('response-at-until', until)
        ]
      })),
      acknowledgeObjectStateUpdates,
      downloadMedia: vi.fn(async () => null)
    } as never, 'group@g.us', { until, limit: 25 });

    expect(sequence).toEqual([
      'message:event-origin-1',
      'state:response-before-until'
    ]);
    expect(acknowledgeObjectStateUpdates).toHaveBeenCalledWith(['response-before-until']);
  });

  it('uses replay chat display name when archiving private chat history', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const prepareChatHistoryForArchive = vi.fn(async () => ({ chatId: '100000000000018@lid' }));
    const getChatMessages = vi.fn(async () => [
      message({
        id: 'private-history-msg',
        context: 'private',
        chatId: '100000000000018@lid',
        authorWid: '100000000000018@lid',
        senderWid: '100000000000018@lid',
        body: 'hello from history'
      })
    ]);

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      '100000000000018@lid',
      { limit: 25, chatDisplayName: 'Readable Contact' }
    )).resolves.toMatchObject({
      chatId: '100000000000018@lid',
      fetched: 1,
      considered: 1,
      archived: 1,
      skipped: 0
    });
    expect(tx.waChat.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-bot', chatId: '100000000000018@lid' } },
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
    const createAvatars = vi.fn(async () => ({ count: 1 }));
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupCommunityMetadata: { findFirst: vi.fn(async () => ({ linkedParentChatId: 'community@g.us' })) },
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
      whatsAppAccountContact: {
        findMany: vi.fn(async () => [])
      },
      waArchiveAvatar: {
        findUnique: vi.fn(async () => null),
        createMany: createAvatars
      }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      mediaStore: {
        write: vi.fn(async ({ mediaId }) => `test-bot/${mediaId}.bin`),
        read: vi.fn(async () => null),
        delete: vi.fn(async () => undefined)
      },
      identityAddresses: new IdentityAddressTestDouble([
        {
          wid: 'alice@lid',
          aliases: ['alice@lid', 'alice@c.us'],
          deliveryChatId: 'alice@lid',
          displayName: 'Alice'
        }, { wid: 'bob@c.us' }, { wid: 'carol@lid' }, { wid: 'david@c.us' }
      ])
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
      { limit: 25, syncHistory: false }
    )).resolves.toMatchObject({
      fetched: 0,
      considered: 0,
      archived: 0
    });

    expect(downloadProfilePicture.mock.calls.map(([wid]) => wid)).toEqual([
      'group@g.us', 'community@g.us', 'alice@c.us',
      'bob@c.us',
      'carol@lid',
      'david@c.us'
    ]);
    expect(createAvatars).toHaveBeenCalledTimes(6);
  });

  it('indexes retained avatars by stable identity ID and probes only verified sibling addresses', async () => {
    const avatarFindMany = vi.fn(async () => [{
      wid: 'alice@c.us',
      mimeType: 'image/jpeg',
      refreshedAt: new Date(1), binding: { account: { wid: null, identityId: null } },
      storageKey: 'test-bot/avatar-alice.bin'
    }]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waArchiveAvatar: { findMany: avatarFindMany }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      mediaStore: {
        write: vi.fn(async () => 'unused'),
        read: vi.fn(async () => Buffer.from('alice-avatar')),
        delete: vi.fn(async () => undefined)
      }
    });
    const messages: ChatArchiveSearchResult[] = [{
      searchDocumentId: 'search-1',
      waMessageId: 'row-1',
      waMsgId: 'message-1',
      chatId: 'group@g.us',
      authorWid: 'alice-device@lid',
      authorIdentity: {
        identityId: 'identity-alice',
        canonicalWid: 'alice@c.us',
        referenceWid: 'alice@c.us',
        wids: ['alice@c.us'],
        lids: ['alice-device@lid'],
        aliases: ['alice-device@lid', 'alice@c.us', 'alice-alt@c.us']
      },
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'chat',
      bodyText: 'hello',
      mentions: [],
      reactions: [],
      hasMedia: false
    }];

    await expect(service.avatarDataUrlsForMessages(messages)).resolves.toEqual(new Map([
      ['identity-alice', `data:image/jpeg;base64,${Buffer.from('alice-avatar').toString('base64')}`]
    ]));
    expect(avatarFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ wid: { in: ['alice@c.us', 'alice@s.whatsapp.net', 'alice-device@lid'] } })
    }));
  });

  it('loads archive avatars sequentially and stops once the export character budget is full', async () => {
    const firstAvatar = Buffer.from('first-avatar');
    const firstDataUrl = `data:image/jpeg;base64,${firstAvatar.toString('base64')}`;
    const read = vi.fn(async (storageKey: string) =>
      storageKey.includes('alice') ? firstAvatar : Buffer.from('other-avatar')
    );
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waArchiveAvatar: {
        findMany: vi.fn(async () => [{
          wid: 'alice@c.us',
          mimeType: 'image/jpeg',
          refreshedAt: new Date(1), binding: { account: { wid: null, identityId: null } },
          storageKey: 'test-bot/avatar-alice.bin'
        }, {
          wid: 'bob@c.us',
          mimeType: 'image/jpeg',
          refreshedAt: new Date(1), binding: { account: { wid: null, identityId: null } },
          storageKey: 'test-bot/avatar-bob.bin'
        }])
      }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      mediaStore: {
        write: vi.fn(async () => 'unused'),
        read,
        delete: vi.fn(async () => undefined)
      }
    });
    const baseMessage: ChatArchiveSearchResult = {
      searchDocumentId: 'search-1',
      waMessageId: 'row-1',
      waMsgId: 'message-1',
      chatId: 'group@g.us',
      authorWid: 'alice@c.us',
      authorIdentity: {
        identityId: 'identity-alice',
        canonicalWid: 'alice@c.us',
        referenceWid: 'alice@c.us',
        wids: ['alice@c.us'],
        lids: [],
        aliases: ['alice@c.us']
      },
      fromMe: false,
      timestamp: new Date('2026-06-12T10:00:00.000Z'),
      messageType: 'chat',
      bodyText: 'hello',
      mentions: [],
      reactions: [],
      hasMedia: false
    };
    const bobMessage: ChatArchiveSearchResult = {
      ...baseMessage,
      searchDocumentId: 'search-2',
      waMessageId: 'row-2',
      waMsgId: 'message-2',
      authorWid: 'bob@c.us',
      authorIdentity: {
        identityId: 'identity-bob',
        canonicalWid: 'bob@c.us',
        referenceWid: 'bob@c.us',
        wids: ['bob@c.us'],
        lids: [],
        aliases: ['bob@c.us']
      }
    };

    await expect(service.avatarDataUrlsForMessages(
      [baseMessage, bobMessage],
      { maxDataUrlCharacters: firstDataUrl.length }
    )).resolves.toEqual(new Map([['identity-alice', firstDataUrl]]));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('test-bot/avatar-alice.bin');

    read.mockClear();
    const otherDataUrl = `data:image/jpeg;base64,${Buffer.from('other-avatar').toString('base64')}`;
    await expect(service.avatarDataUrlsForMessages(
      [bobMessage, baseMessage],
      {
        maxDataUrlCharacters: otherDataUrl.length,
        prioritizeMessageOrder: true
      }
    )).resolves.toEqual(new Map([['identity-bob', otherDataUrl]]));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('test-bot/avatar-bob.bin');
  });

  it('seeds WhatsApp history sync from the oldest archived message for the chat', async () => {
    const tx = transactionHarness();
    const oldestTimestamp = new Date('2026-06-10T09:00:00.000Z');
    const waMessageFindFirst = vi.fn(async () => ({
      chatId: '10000000000025@lid',
      waMsgId: 'false_10000000000025@lid_stanza-1',
      authorWid: '10000000000025@lid',
      fromMe: false,
      timestamp: oldestTimestamp
    }));
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessage: {
        findFirst: waMessageFindFirst
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const prepareChatHistoryForArchive = vi.fn(async () => ({
      chatId: '10000000000025@lid',
      historySync: { requested: true, started: false }
    }));
    const getChatMessages = vi.fn(async () => []);

    await expect(service.replayChatHistoryIfEligible(
      { prepareChatHistoryForArchive, getChatMessages } as never,
      '10000000000025@lid',
      { limit: 25 }
    )).resolves.toMatchObject({
      chatId: '10000000000025@lid',
      fetched: 0,
      considered: 0,
      archived: 0
    });

    expect(waMessageFindFirst).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: '10000000000025@lid'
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
    expect(prepareChatHistoryForArchive).toHaveBeenCalledWith('10000000000025@lid', {
      syncHistory: undefined,
      syncWaitMs: 3000,
      syncMessageCount: 25,
      oldestMessage: {
        chatId: '10000000000025@lid',
        messageId: 'false_10000000000025@lid_stanza-1',
        fromMe: false,
        timestamp: oldestTimestamp,
        senderWid: '10000000000025@lid'
      }
    });
  });

  it('archives available group history during manual replay', async () => {
    const tx = transactionHarness();
    const groupRegistryFindUnique = vi.fn(async () => null);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
      { limit: 25 }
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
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

  it.each([
    { first: false, second: true, pages: 1, fetched: 1 },
    { first: false, second: false, pages: 1, fetched: 0 },
    { first: true, second: false, pages: 2, fetched: 1 }
  ])('handles a cold or reset provider journal ($first, $second)', async ({ first, second, pages, fetched }) => {
    const tx = transactionHarness();
    const chatId = 'group@g.us';
    const service = new ChatArchiveService({
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: { findUnique: vi.fn(async () => ({
        id: 'group-1', chatId, enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityMetadata: null, chatProfiles: [{ botProfileId: 'profile-1' }]
      })) },
      $transaction: vi.fn(async callback => callback(tx))
    } as never, 'test-bot');
    const prepareChatHistoryForArchive = vi.fn(async () => ({ chatId, historySync: { requested: true, started: true } }));
    const page = (present: boolean) => ({ messages: present ? [message({ id: 'from-phone', chatId })] : [],
      pollVotes: [], objectStateUpdates: [] });
    const getChatHistoryForArchive = vi.fn().mockResolvedValueOnce(page(first)).mockResolvedValueOnce(page(second));
    const result = await service.replayChatHistoryIfEligible({ prepareChatHistoryForArchive, getChatHistoryForArchive } as never,
      chatId, { limit: first ? 2 : 1, syncWaitMs: 1 });
    expect(result).toMatchObject({ fetched, considered: fetched, archived: fetched, skipped: 0 });
    expect(tx.waMessage.upsert).toHaveBeenCalledTimes(fetched);
    expect(prepareChatHistoryForArchive).toHaveBeenCalledTimes(pages);
    expect(getChatHistoryForArchive).toHaveBeenCalledTimes(2);
  });

  it('continues requesting older history pages until the replay limit is filled', async () => {
    const tx = transactionHarness();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: null,
          chatProfiles: [{ botProfileId: 'scope-1' }]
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      unitChat: { findMany: vi.fn(async () => [{ chatId: 'group@g.us' }]) },
      groupRegistry: { findMany: vi.fn(async ({ where }) => where.chatId?.in && !where.communityMetadata ? [{ chatId: 'group@g.us' }] : []) },
      waMessageSearchDocument: { findMany },
      waMessageReaction: { findMany: vi.fn(async () => []) }
    } as never, undefined, {
      identityAddresses: new IdentityAddressTestDouble([{ wid: 'alice@c.us' }, { wid: 'bob@c.us' }])
    });

    await expect(service.search({
      query: 'needle haystack',
      mode: 'tokens',
      unitId: 'scope-1',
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
          identityId: 'identity:alice@c.us',
          canonicalWid: 'alice@c.us',
          referenceWid: 'alice@c.us',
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
            identityId: 'identity:bob@c.us',
            canonicalWid: 'bob@c.us',
            referenceWid: 'bob@c.us',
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

  it('counts every matching row per selected chat without a result limit', async () => {
    const groupBy = vi.fn(async () => [
      { chatId: 'launch@g.us', _count: { chatId: 137 } },
      { chatId: 'ops@g.us', _count: { chatId: 4 } }
    ]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { groupBy }
    } as never, 'test-bot', { runtimeBindingId: 'runtime-1' });

    await expect(service.searchHitCounts({
      query: 'incident report',
      chatIds: ['launch@g.us', 'ops@g.us']
    })).resolves.toEqual([
      { chatId: 'launch@g.us', count: 137 },
      { chatId: 'ops@g.us', count: 4 }
    ]);

    expect(groupBy).toHaveBeenCalledWith(expect.objectContaining({
      by: ['chatId'],
      _count: { chatId: true },
      orderBy: { chatId: 'asc' },
      where: expect.objectContaining({
        runtimeBindingId: 'runtime-1',
        redactedAt: null,
        AND: expect.arrayContaining([
          { searchText: { contains: 'incident report', mode: 'insensitive' } },
          { chatId: { in: ['launch@g.us', 'ops@g.us'] } }
        ])
      })
    }));
  });

  it('pages newest archive messages with a snapshot-bound immutable key and id cursor', async () => {
    const asOf = new Date('2026-06-12T12:00:00.000Z');
    const sameTimestamp = new Date('2026-06-12T10:00:00.000Z');
    const findMany = vi.fn()
      .mockResolvedValueOnce([
        pageArchiveRow({ id: 'doc-c', waMsgId: 'msg-c', timestamp: sameTimestamp }),
        pageArchiveRow({ id: 'doc-b', waMsgId: 'msg-b', timestamp: sameTimestamp }),
        pageArchiveRow({ id: 'doc-a', waMsgId: 'msg-a', timestamp: sameTimestamp })
      ])
      .mockResolvedValueOnce([
        pageArchiveRow({ id: 'doc-a', waMsgId: 'msg-a', timestamp: sameTimestamp })
      ]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      identityAddresses: new IdentityAddressTestDouble()
    });

    const first = await service.listMessagePage({
      chatId: 'group@g.us',
      query: '  archive   needle ',
      pageSize: 2,
      now: asOf
    });

    expect(first.items.map((item) => item.searchDocumentId)).toEqual(['doc-c', 'doc-b']);
    expect(first.pageInfo).toMatchObject({
      pageSize: 2,
      returnedCount: 2,
      asOf,
      hasNextPage: true,
      hasPreviousPage: false,
      byteLimitReached: false
    });
    expect(first.pageInfo.nextCursor).toEqual(expect.any(String));
    expect(findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      take: 3,
      orderBy: [{ paginationTimestamp: 'desc' }, { id: 'desc' }],
      where: {
        AND: expect.arrayContaining([
          expect.objectContaining({
            runtimeBindingId: 'test-bot',
            redactedAt: null,
            AND: expect.arrayContaining([
              { searchText: { contains: 'archive needle', mode: 'insensitive' } },
              { chatId: { in: ['group@g.us'] } },
              {
                message: {
                  is: {
                    archiveDisposition: {
                      notIn: ['technical_hidden', 'unsupported_diagnostic']
                    }
                  }
                }
              }
            ])
          }),
          { firstArchivedAt: { lte: asOf } }
        ])
      }
    }));

    const second = await service.listMessagePage({
      chatId: 'group@g.us',
      query: 'archive needle',
      pageSize: 2,
      cursor: first.pageInfo.nextCursor ?? undefined,
      now: new Date('2026-06-13T12:00:00.000Z')
    });

    expect(second.pageInfo.asOf).toEqual(asOf);
    expect(second.items.map((item) => item.searchDocumentId)).toEqual(['doc-a']);
    expect(second.pageInfo).toMatchObject({
      hasNextPage: false,
      hasPreviousPage: true
    });
    expect(second.pageInfo.previousCursor).toEqual(expect.any(String));
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      orderBy: [{ paginationTimestamp: 'desc' }, { id: 'desc' }],
      where: {
        AND: expect.arrayContaining([
          { firstArchivedAt: { lte: asOf } },
          {
            OR: [
              { paginationTimestamp: { lt: sameTimestamp } },
              { paginationTimestamp: sameTimestamp, id: { lt: 'doc-b' } }
            ]
          }
        ])
      }
    }));
  });

  it('pages a query across chats without adding a chat filter', async () => {
    const asOf = new Date('2026-06-12T12:00:00.000Z');
    const findMany = vi.fn(async (_input: unknown) => [
      pageArchiveRow({
        id: 'doc-group',
        waMsgId: 'msg-group',
        chatId: 'group@g.us',
        chatDisplayName: 'Launch Group',
        timestamp: new Date('2026-06-12T11:00:00.000Z')
      }),
      pageArchiveRow({
        id: 'doc-private',
        waMsgId: 'msg-private',
        chatId: 'member@c.us',
        chatDisplayName: 'Alice Example',
        timestamp: new Date('2026-06-12T10:00:00.000Z')
      })
    ]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      identityAddresses: new IdentityAddressTestDouble()
    });

    const page = await service.listMessagePage({
      query: 'incident report',
      pageSize: 25,
      now: asOf
    });

    expect(page.items).toEqual([
      expect.objectContaining({ searchDocumentId: 'doc-group', chatId: 'group@g.us', chatDisplayName: 'Launch Group' }),
      expect.objectContaining({ searchDocumentId: 'doc-private', chatId: 'member@c.us', chatDisplayName: 'Alice Example' })
    ]);
    const call = findMany.mock.calls[0]?.[0] as { where?: unknown } | undefined;
    expect(call).toEqual(expect.objectContaining({
      take: 26,
      orderBy: [{ paginationTimestamp: 'desc' }, { id: 'desc' }],
      where: {
        AND: expect.arrayContaining([
          expect.objectContaining({
            runtimeBindingId: 'test-bot',
            redactedAt: null,
            AND: expect.arrayContaining([
              { searchText: { contains: 'incident report', mode: 'insensitive' } }
            ])
          }),
          { firstArchivedAt: { lte: asOf } }
        ])
      }
    }));
    expect(JSON.stringify(call?.where)).not.toContain('"chatId":{"in"');
  });

  it('keeps page membership stable when replay changes a message timestamp and body', async () => {
    const asOf = new Date('2026-06-12T14:00:00.000Z');
    const since = new Date('2026-06-12T09:00:00.000Z');
    const pageKey4 = new Date('2026-06-12T10:04:00.000Z');
    const pageKey3 = new Date('2026-06-12T10:03:00.000Z');
    const pageKey2 = new Date('2026-06-12T10:02:00.000Z');
    const correctedTimestamp = new Date('2026-06-12T13:30:00.000Z');
    const findMany = vi.fn()
      .mockResolvedValueOnce([
        pageArchiveRow({
          id: 'doc-4',
          waMsgId: 'msg-4',
          timestamp: new Date('2026-06-12T12:04:00.000Z'),
          paginationTimestamp: pageKey4
        }),
        pageArchiveRow({
          id: 'doc-3',
          waMsgId: 'msg-3',
          timestamp: new Date('2026-06-12T12:03:00.000Z'),
          paginationTimestamp: pageKey3
        }),
        pageArchiveRow({
          id: 'doc-2',
          waMsgId: 'msg-2',
          timestamp: new Date('2026-06-12T10:02:00.000Z'),
          paginationTimestamp: pageKey2,
          bodyText: 'placeholder before replay'
        })
      ])
      .mockResolvedValueOnce([
        pageArchiveRow({
          id: 'doc-2',
          waMsgId: 'msg-2',
          timestamp: correctedTimestamp,
          paginationTimestamp: pageKey2,
          bodyText: 'decoded body after replay'
        })
      ]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      identityAddresses: new IdentityAddressTestDouble()
    });

    const first = await service.listMessagePage({
      chatId: 'group@g.us',
      since,
      pageSize: 2,
      now: asOf
    });
    const second = await service.listMessagePage({
      chatId: 'group@g.us',
      since,
      pageSize: 2,
      cursor: first.pageInfo.nextCursor ?? undefined
    });

    expect([
      ...first.items.map((item) => item.searchDocumentId),
      ...second.items.map((item) => item.searchDocumentId)
    ]).toEqual(['doc-4', 'doc-3', 'doc-2']);
    expect(second.items[0]).toMatchObject({
      timestamp: correctedTimestamp,
      bodyPreview: 'decoded body after replay'
    });
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      orderBy: [{ paginationTimestamp: 'desc' }, { id: 'desc' }],
      where: {
        AND: expect.arrayContaining([
          expect.objectContaining({
            AND: expect.arrayContaining([
              { timestamp: { gte: since } }
            ])
          }),
          {
            OR: [
              { paginationTimestamp: { lt: pageKey3 } },
              { paginationTimestamp: pageKey3, id: { lt: 'doc-3' } }
            ]
          }
        ])
      }
    }));
  });

  it('supports a backward page cursor and rejects tampered or filter-mismatched cursors', async () => {
    const asOf = new Date('2026-06-12T12:00:00.000Z');
    const findMany = vi.fn()
      .mockResolvedValueOnce([
        pageArchiveRow({ id: 'doc-4', waMsgId: 'msg-4', timestamp: new Date('2026-06-12T10:04:00.000Z') }),
        pageArchiveRow({ id: 'doc-3', waMsgId: 'msg-3', timestamp: new Date('2026-06-12T10:03:00.000Z') }),
        pageArchiveRow({ id: 'doc-2', waMsgId: 'msg-2', timestamp: new Date('2026-06-12T10:02:00.000Z') })
      ])
      .mockResolvedValueOnce([
        pageArchiveRow({ id: 'doc-2', waMsgId: 'msg-2', timestamp: new Date('2026-06-12T10:02:00.000Z') }),
        pageArchiveRow({ id: 'doc-1', waMsgId: 'msg-1', timestamp: new Date('2026-06-12T10:01:00.000Z') })
      ])
      .mockResolvedValueOnce([
        pageArchiveRow({ id: 'doc-3', waMsgId: 'msg-3', timestamp: new Date('2026-06-12T10:03:00.000Z') }),
        pageArchiveRow({ id: 'doc-4', waMsgId: 'msg-4', timestamp: new Date('2026-06-12T10:04:00.000Z') })
      ]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      identityAddresses: new IdentityAddressTestDouble()
    });
    const first = await service.listMessagePage({ chatId: 'group@g.us', pageSize: 2, now: asOf });
    const second = await service.listMessagePage({
      chatId: 'group@g.us',
      pageSize: 2,
      cursor: first.pageInfo.nextCursor ?? undefined
    });
    const backward = await service.listMessagePage({
      chatId: 'group@g.us',
      pageSize: 2,
      cursor: second.pageInfo.previousCursor ?? undefined
    });

    expect(backward.items.map((item) => item.searchDocumentId)).toEqual(['doc-4', 'doc-3']);
    expect(findMany).toHaveBeenNthCalledWith(3, expect.objectContaining({
      orderBy: [{ paginationTimestamp: 'asc' }, { id: 'asc' }]
    }));

    const cursor = first.pageInfo.nextCursor ?? '';
    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith('a') ? 'b' : 'a'}`;
    await expect(service.listMessagePage({
      chatId: 'group@g.us',
      pageSize: 2,
      cursor: tampered
    })).rejects.toMatchObject({ code: 'INVALID_CHAT_ARCHIVE_MESSAGE_PAGE_CURSOR' });
    await expect(service.listMessagePage({
      chatId: 'different@g.us',
      pageSize: 2,
      cursor
    })).rejects.toMatchObject({ code: 'INVALID_CHAT_ARCHIVE_MESSAGE_PAGE_CURSOR' });
    expect(findMany).toHaveBeenCalledTimes(3);
  });

  it('bounds page body previews and stops before exceeding the response budget', async () => {
    const bodyText = 'x'.repeat(12_000);
    const rows = Array.from({ length: 6 }, (_, index) => pageArchiveRow({
      id: `doc-${index}`,
      waMsgId: `msg-${index}`,
      timestamp: new Date(`2026-06-12T10:0${index}:00.000Z`),
      bodyText
    }));
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany: vi.fn(async () => rows) }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      identityAddresses: new IdentityAddressTestDouble()
    });

    const page = await service.listMessagePage({
      chatId: 'group@g.us',
      pageSize: 5,
      bodyPreviewCharacters: 10_000,
      maxResponseBytes: 32 * 1024,
      now: new Date('2026-06-12T12:00:00.000Z')
    });

    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThan(5);
    expect(page.items[0]).toMatchObject({
      bodyLength: 12_000,
      bodyTruncated: true
    });
    expect(page.items[0]?.bodyPreview).toHaveLength(10_000);
    expect(page.pageInfo).toMatchObject({
      byteLimitReached: true,
      hasNextPage: true
    });
  });

  it('defaults archive pages to 50 messages and caps requested pages at 100', async () => {
    const findMany = vi.fn(async () => []);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany }
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    const defaultPage = await service.listMessagePage({
      chatId: 'group@g.us',
      now: new Date('2026-06-12T12:00:00.000Z')
    });
    const cappedPage = await service.listMessagePage({
      chatId: 'group@g.us',
      pageSize: 999,
      now: new Date('2026-06-12T12:00:00.000Z')
    });

    expect(defaultPage.pageInfo.pageSize).toBe(50);
    expect(cappedPage.pageInfo.pageSize).toBe(100);
    expect(findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ take: 51 }));
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ take: 101 }));
  });

  it('lists only the requested chat and consumes the authoritative stable identity resolution', async () => {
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
    const directIdentityFindMany = vi.fn(async () => {
      throw new Error('chat archive must not query identity aliases directly');
    });
    const identityAddresses = new IdentityAddressTestDouble([
      {
        wid: 'alice-device@lid',
        aliases: ['alice-device@lid', 'alice@c.us', 'alice-alt@c.us'],
        deliveryChatId: 'alice-device@lid',
        displayName: 'Alice Display'
      }
    ]);
    const resolveStableIdentity = vi.spyOn(identityAddresses, 'resolveStableIdentity');
    const resolvePersisted = vi.spyOn(identityAddresses, 'resolvePersistedStableIdentities');
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany },
      waMessageReaction: { findMany: vi.fn(async () => []) },
      waIdentity: { findMany: directIdentityFindMany },
      whatsAppAccountContact: { findMany: vi.fn(async () => []) }
    } as never, undefined, {
      identityAddresses
    });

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
          identityId: 'identity:alice@c.us',
          displayName: 'Alice Display',
          canonicalWid: 'alice@c.us',
          referenceWid: 'alice@c.us',
          wids: ['alice@c.us', 'alice-alt@c.us'],
          lids: ['alice-device@lid'],
          aliases: ['alice-device@lid', 'alice@c.us', 'alice-alt@c.us']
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
      orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
      where: expect.objectContaining({
        AND: expect.arrayContaining([
          { chatId: { in: ['group@g.us'] } },
          { fromMe: false },
          { bodyText: { not: '' } },
          { NOT: { bodyText: { startsWith: '/' } } }
        ])
      })
    }));
    expect(resolveStableIdentity).not.toHaveBeenCalled();
    expect(resolvePersisted).toHaveBeenCalledExactlyOnceWith(['alice-device@lid']);
    expect(directIdentityFindMany).not.toHaveBeenCalled();
  });

  it('removes poll voter identities and serialized source WIDs from hidden-participant results', async () => {
    const occurredAt = new Date('2026-06-12T10:05:00.000Z');
    const serializedSource = 'false_group@g.us_vote_alice@c.us';
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: {
        findMany: vi.fn(async () => [{
          id: 'search-doc-poll',
          waMessageId: 'wa-message-poll',
          chatId: 'group@g.us',
          authorWid: 'bot@c.us',
          fromMe: true,
          timestamp: new Date('2026-06-12T10:00:00.000Z'),
          messageType: 'poll',
          bodyText: 'Private vote',
          chat: { displayName: 'Group', groupId: 'group-1' },
          message: {
            waMsgId: 'poll-1',
            reply: null,
            hasMedia: false,
            payloadJson: {
              version: 1,
              kind: 'poll',
              poll: {
                question: 'Private vote',
                options: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }],
                selectableOptionsCount: 1,
                allowAddOption: false,
                hideParticipantName: true
              }
            },
            media: []
          },
          mentions: []
        }])
      },
      waMessageReaction: { findMany: vi.fn(async () => []) },
      waObjectStateEvent: {
        findMany: vi.fn(async () => [{
          id: 'state-event-1',
          sourceWaMsgId: serializedSource,
          targetWaMsgId: 'poll-1',
          eventKind: 'POLL_VOTE',
          actorWid: 'alice@c.us',
          payloadJson: {
            version: 1,
            kind: 'poll_vote',
            selectedOptions: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }]
          },
          occurredAt,
          removed: false
        }])
      },
      whatsAppAccountContact: { findMany: vi.fn(async () => []) }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      identityAddresses: new IdentityAddressTestDouble([{ wid: 'bot@c.us' }, { wid: 'alice@c.us' }])
    });

    const [result] = await service.listMessages({ chatId: 'group@g.us' });
    const event = result?.objectStateEvents?.[0];
    expect(event).toMatchObject({
      id: expect.stringMatching(/^anonymous:[a-f0-9]{64}$/),
      sourceWaMsgId: expect.stringMatching(/^anonymous:[a-f0-9]{64}$/),
      actorWid: null
    });
    expect(event).not.toHaveProperty('actorIdentity');
    expect(result?.pollState).toMatchObject({
      votes: [],
      totalVoters: 1,
      options: [{ id: 'option-a', voteCount: 1, voterWids: [] }]
    });
    expect(result?.objectView).toMatchObject({
      kind: 'poll',
      totalVoters: 1,
      options: [{ id: 'option-a', voteCount: 1, voters: [] }]
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain(serializedSource);
  });

  it('includes original targets when timeline events fall inside an export window', async () => {
    const findDocuments = vi.fn(async () => []);
    const findStateEvents = vi.fn(async () => [{ targetWaMsgId: 'poll-before-window' }]);
    const findReactions = vi.fn(async () => [{ targetWaMsgId: 'message-before-window' }]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany: findDocuments },
      waObjectStateEvent: { findMany: findStateEvents },
      waMessageReaction: { findMany: findReactions }
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const since = new Date('2026-06-12T10:00:00.000Z');
    const until = new Date('2026-06-12T11:00:00.000Z');

    await service.listMessages({
      chatId: 'group@g.us',
      since,
      until,
      includeTimelineEventTargets: true
    });

    expect(findStateEvents).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ occurredAt: { gte: since, lt: until } })
    }));
    expect(findReactions).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ reactedAt: { gte: since, lt: until } })
    }));
    expect(findDocuments).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: expect.arrayContaining([{
          OR: [
            { timestamp: { gte: since, lt: until } },
            { message: { waMsgId: { in: ['poll-before-window', 'message-before-window'] } } }
          ]
        }])
      })
    }));
  });

  it('uses the newest reaction or object-state time, including a removal, as the live activity', async () => {
    const findReaction = vi.fn(async (_args: unknown): Promise<{ id: string; reactedAt: Date } | null> => ({ id: 'reaction-row', reactedAt: new Date('2026-06-12T10:05:00.000Z') }));
    const findState = vi.fn(async () => ({ sourceWaMsgId: 'vote 1', occurredAt: new Date('2026-06-12T10:04:00.000Z') }));
    const service = new ChatArchiveService({
      waMessageReaction: { findFirst: findReaction },
      waObjectStateEvent: { findFirst: findState }
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const message = { id: 'doc-1', at: new Date('2026-06-12T10:00:00.000Z') };

    await expect(service.latestChatActivity({ chatId: 'group@g.us', message })).resolves.toEqual({
      at: '2026-06-12T10:05:00.000Z',
      key: 'reaction:reaction-row'
    });
    expect(findReaction).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId: 'test-bot', message: { chatId: 'group@g.us' } }
    }));
    const reactionWhere = findReaction.mock.calls[0]?.[0] as { where?: Record<string, unknown> };
    expect(reactionWhere.where).not.toHaveProperty('removed');

    findState.mockResolvedValueOnce({ sourceWaMsgId: 'safe_vote', occurredAt: new Date('2026-06-12T11:00:00.000Z') });
    findReaction.mockResolvedValueOnce(null);
    await expect(service.latestChatActivity({ chatId: 'group@g.us', message })).resolves.toEqual({
      at: '2026-06-12T11:00:00.000Z',
      key: 'state:safe_vote'
    });

    findState.mockResolvedValueOnce({ sourceWaMsgId: 'vote 1', occurredAt: new Date('2026-06-12T12:00:00.000Z') });
    findReaction.mockResolvedValueOnce(null);
    const hashed = await service.latestChatActivity({ chatId: 'group@g.us', message });
    expect(hashed?.key).toMatch(/^state:[a-f0-9]{32}$/);
    expect(hashed?.key).not.toContain('vote');
    expect(hashed?.at).toBe('2026-06-12T12:00:00.000Z');
  });

  it('uses the same persisted private aliases for console reactions and edits as for the message page', async () => {
    const phone = '351900000001@c.us';
    const lid = '123@lid';
    const reactionAt = new Date('2026-06-12T10:01:00Z');
    const editAt = new Date('2026-06-12T10:02:00Z');
    const findReaction = vi.fn(async ({ where }: { where: { message: { chatId: { in: string[] } } } }) =>
      where.message.chatId.in?.includes(lid) ? { id: 'reaction', reactedAt: reactionAt } : null);
    const findState = vi.fn(async ({ where }: { where: { targetMessage: { chatId: { in: string[] } } } }) =>
      where.targetMessage.chatId.in?.includes(lid) ? { sourceWaMsgId: 'edit', occurredAt: editAt } : null);
    const service = new ChatArchiveService({
      waMessageReaction: { findFirst: findReaction },
      waObjectStateEvent: { findFirst: findState }
    } as never, 'runtime', { runtimeBindingId: 'runtime',
      identityAddresses: new IdentityAddressTestDouble([{ wid: phone, aliases: [phone, lid] }]) });

    findState.mockResolvedValueOnce(null);
    const input = { chatId: phone, resolveChatAliases: true };
    await expect(service.latestChatActivity(input)).resolves.toEqual({ at: reactionAt.toISOString(), key: 'reaction:reaction' });
    await expect(service.latestChatActivity(input)).resolves.toEqual({ at: editAt.toISOString(), key: 'state:edit' });
    expect(findReaction.mock.calls[0]?.[0].where.message.chatId).toEqual({ in: [phone, lid] });
    await expect(service.latestChatActivity({ chatId: phone })).resolves.toBeNull();
  });

  it('counts archived messages without loading rows or identities', async () => {
    const count = vi.fn(async (_args: unknown) => 7);
    const findMany = vi.fn();
    const identityFindMany = vi.fn();
    const since = new Date('2026-06-12T00:00:00.000Z');
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { count, findMany },
      waIdentity: { findMany: identityFindMany }
    } as never, undefined, {
      identityAddresses: new IdentityAddressTestDouble([{ wid: 'alice@c.us' }])
    });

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

  it('measures the same visible filtered messages without loading their bodies', async () => {
    const aggregate = vi.fn(async () => ({
      _count: { _all: 4 },
      _sum: { bodyLength: 1234 }
    }));
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { aggregate }
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });
    const since = new Date('2026-06-12T09:00:00.000Z');

    await expect(service.measureMessages({
      chatId: 'group@g.us',
      query: '  exact   phrase ',
      authorWid: 'alice@c.us',
      hasText: true,
      since
    })).resolves.toEqual({
      messageCount: 4,
      bodyCharacterCount: 1234
    });

    expect(aggregate).toHaveBeenCalledWith({
      where: expect.objectContaining({
        runtimeBindingId: 'test-bot',
        redactedAt: null,
        AND: expect.arrayContaining([
          { searchText: { contains: 'exact phrase', mode: 'insensitive' } },
          { chatId: { in: ['group@g.us'] } },
          { authorWid: 'alice@c.us' },
          { bodyText: { not: '' } },
          { timestamp: { gte: since } },
          {
            message: {
              is: {
                archiveDisposition: {
                  notIn: ['technical_hidden', 'unsupported_diagnostic']
                }
              }
            }
          }
        ])
      }),
      _count: { _all: true },
      _sum: { bodyLength: true }
    });
  });

  it('loads one full message detail only within its runtime and chat', async () => {
    const timestamp = new Date('2026-06-12T10:00:00.000Z');
    const findFirst = vi.fn(async () => ({
      ...pageArchiveRow({
        id: 'search-doc-1',
        waMsgId: 'msg-1',
        timestamp,
        bodyText: 'complete archived body'
      }),
      message: {
        ...pageArchiveRow({ waMsgId: 'msg-1' }).message,
        reply: null,
        payloadJson: null
      },
      mentions: []
    }));
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findFirst },
      waMessageReaction: { findMany: vi.fn(async () => []) }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      identityAddresses: new IdentityAddressTestDouble()
    });

    await expect(service.getMessageDetail({
      chatId: 'group@g.us',
      searchDocumentId: 'search-doc-1',
      now: new Date('2026-06-12T12:00:00.000Z')
    })).resolves.toMatchObject({
      searchDocumentId: 'search-doc-1',
      waMsgId: 'msg-1',
      chatId: 'group@g.us',
      bodyText: 'complete archived body'
    });

    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        AND: expect.arrayContaining([
          expect.objectContaining({
            runtimeBindingId: 'test-bot',
            AND: expect.arrayContaining([
              { chatId: { in: ['group@g.us'] } },
              {
                message: {
                  is: {
                    archiveDisposition: {
                      notIn: ['technical_hidden', 'unsupported_diagnostic']
                    }
                  }
                }
              }
            ])
          }),
          { id: 'search-doc-1' }
        ])
      }
    }));
    await expect(service.getMessageDetail({
      chatId: 'group@g.us',
      searchDocumentId: 'search-doc-1',
      waMsgId: 'msg-1'
    } as never)).rejects.toThrow(/exactly one message identifier/i);
  });

  it('finds a quoted message by its stanza ID whichever way the key was serialized', async () => {
    const row = (id: string, waMsgId: string) => ({
      ...pageArchiveRow({ id, waMsgId, bodyText: `body of ${id}` }),
      message: { ...pageArchiveRow({ waMsgId }).message, reply: null, payloadJson: null },
      mentions: []
    });
    const findMany = vi.fn(async () => [
      row('longer', 'true_group@g.us_3EB0STANZA99_bot@lid'),
      row('exact', 'true_group@g.us_3EB0STANZA_bot:7@lid')
    ]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { findMany },
      waMessageReaction: { findMany: vi.fn(async () => []) }
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      identityAddresses: new IdentityAddressTestDouble()
    });

    await expect(service.findMessageByStanzaId({ chatId: 'group@g.us', messageId: 'true_group@g.us_3EB0STANZA' }))
      .resolves.toMatchObject({ searchDocumentId: 'exact', bodyText: 'body of exact' });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: expect.arrayContaining([
        expect.objectContaining({ runtimeBindingId: 'test-bot', AND: expect.arrayContaining([{ chatId: { in: ['group@g.us'] } }]) }),
        { message: { is: { waMsgId: { contains: '3EB0STANZA' } } } }
      ]) }
    }));
    await expect(service.findMessageByStanzaId({ chatId: 'group@g.us', messageId: 'true_group@g.us_3EB0MISSING' })).resolves.toBeNull();
    await expect(service.findMessageByStanzaId({ chatId: 'group@g.us', messageId: '%' })).resolves.toBeNull();
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('summarizes visible archive types without treating literal bracket text as a placeholder', async () => {
    const groupBy = vi.fn()
      .mockResolvedValueOnce([
        { messageType: 'chat', _count: { _all: 2 } },
        { messageType: 'text', _count: { _all: 1 } },
        { messageType: 'protocol', _count: { _all: 3 } },
        { messageType: 'e2e_notification', _count: { _all: 1 } }
      ])
      .mockResolvedValueOnce([]);
    const since = new Date('2026-06-12T00:00:00.000Z');
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
      placeholderMessageTypeCounts: {}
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
            message: {
              is: {
                archiveDisposition: {
                  in: ['technical_hidden', 'unsupported_diagnostic']
                }
              }
            }
          }
        ])
      },
      _count: { _all: true }
    }));
  });

  it('summarizes hidden diagnostics without exposing message bodies or authors', async () => {
    const timestamp = new Date('2026-08-07T18:13:29.000Z');
    const groupBy = vi.fn()
      .mockResolvedValueOnce([{ archiveDisposition: 'unsupported_diagnostic', _count: { _all: 2 } }])
      .mockResolvedValueOnce([{ archiveDiagnosticType: 'opaque_provider_object', _count: { _all: 2 } }])
      .mockResolvedValueOnce([{ messageType: 'unknown', _count: { _all: 2 } }]);
    const findMany = vi.fn(async () => [{
      waMsgId: 'opaque-1',
      chatId: 'group@g.us',
      timestamp,
      messageType: 'unknown',
      archiveDisposition: 'unsupported_diagnostic',
      archiveDiagnosticType: 'opaque_provider_object',
      transportProviderId: 'whatsmeow',
      archiveObservationKind: 'content',
      archiveSourceEventId: 'event:opaque-1',
      archiveDetectedObjectTypes: ['requestPhoneNumberMessage']
    }]);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessage: {
        count: vi.fn(async () => 2),
        groupBy,
        aggregate: vi.fn(async () => ({ _min: { timestamp }, _max: { timestamp } })),
        findMany
      },
      waChat: {
        findMany: vi.fn(async () => [{ chatId: 'group@g.us', displayName: 'Test Group' }])
      }
    } as never, 'test-bot', { runtimeBindingId: 'test-bot' });

    const result = await service.summarizeDiagnostics();

    expect(result).toEqual({
      total: 2,
      byDisposition: { unsupported_diagnostic: 2 },
      byReason: { opaque_provider_object: 2 },
      byMessageType: { unknown: 2 },
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
      recent: [{
        waMsgId: 'opaque-1',
        chatId: 'group@g.us',
        chatDisplayName: 'Test Group',
        timestamp,
        messageType: 'unknown',
        disposition: 'unsupported_diagnostic',
        reason: 'opaque_provider_object',
        providerId: 'whatsmeow',
        observationKind: 'content',
        sourceEventId: 'event:opaque-1',
        detectedObjectTypes: ['requestPhoneNumberMessage']
      }]
    });
    const query = (findMany.mock.calls as unknown as Array<[{ select?: Record<string, boolean> }]>)[0]?.[0];
    expect(query?.select).not.toHaveProperty('bodyHash');
    expect(query?.select).not.toHaveProperty('authorWid');
  });

  it('lists retired archived chats with the remembered display name', async () => {
    const firstMessageAt = new Date('2026-06-12T09:00:00.000Z');
    const lastMessageAt = new Date('2026-06-12T10:00:00.000Z');
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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

  it('treats explicit empty chat filters as no readable chats', async () => {
    const groupBy = vi.fn(async () => []);
    const findMany = vi.fn(async () => []);
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageSearchDocument: { groupBy, findMany }
    } as never);

    await expect(service.listChats({ chatIds: [] })).resolves.toEqual([]);
    await expect(service.search({ query: 'private notes', chatIds: [] })).resolves.toEqual([]);
    await expect(service.listMessages({ chatIds: [] })).resolves.toEqual([]);

    expect(groupBy).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('lists private chats with contact names and omits CommunityRootGroup rows by default', async () => {
    const firstMessageAt = new Date('2026-06-12T09:00:00.000Z');
    const lastMessageAt = new Date('2026-06-12T10:00:00.000Z');
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
      whatsAppAccountContact: {
        findMany: vi.fn(async () => [{ wid: 'alice@c.us', displayName: 'Alice Example' }])
      }
    } as never, undefined, {
      identityAddresses: new IdentityAddressTestDouble([{ wid: 'alice@c.us' }])
    });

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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
    const deleteArchiveShadows = vi.fn(async () => ({
      deleted: 2,
      pollCreations: 1,
      objectStateEvents: 1
    }));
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessageMedia: {
        findMany: vi.fn(async () => [
          { id: 'media-1', storageKey: 'test-bot/media-1.bin' },
          { id: 'media-2', storageKey: 'test-bot/media-2.bin' }
        ])
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      mediaStore,
      archiveShadowStore: { deleteArchiveShadows }
    });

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
    expect(deleteArchiveShadows).toHaveBeenCalledWith({ chatIds: ['group@g.us'] });
  });

  it('redacts individual searchable documents without deleting the metadata ledger', async () => {
    const deleteManyMentions = vi.fn(async () => ({ count: 2 }));
    const updateDocument = vi.fn(async () => ({ id: 'search-doc-1' }));
    const updateManyDocuments = vi.fn(async () => ({ count: 2 }));
    const deleteObjectStateEvents = vi.fn(async () => ({ count: 2 }));
    const deleteArchiveShadows = vi.fn(async () => ({
      deleted: 1,
      pollCreations: 1,
      objectStateEvents: 0
    }));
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
          { id: 'search-doc-1', waMessageId: 'wa-message-row-1', message: { waMsgId: 'msg-1' } },
          { id: 'search-doc-2', waMessageId: 'wa-message-row-2', message: { waMsgId: 'msg-2' } }
        ]),
        updateMany: updateManyDocuments
      }
    };
    const transaction = vi.fn(async (operation: unknown) => typeof operation === 'function'
      ? (operation as (tx: typeof db) => Promise<unknown>)(db)
      : Promise.all(operation as Promise<unknown>[]));
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) }, ...db, $transaction: transaction } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      archiveShadowStore: { deleteArchiveShadows }
    });

    await expect(service.redactMessageByWaMsgId('msg-1', new Date('2026-06-12T11:00:00.000Z')))
      .resolves.toEqual({ redacted: true, waMsgId: 'msg-1' });
    expect(updateDocument).toHaveBeenCalledWith({
      where: { waMessageId: 'wa-message-row-1' },
      data: {
        bodyText: '',
        searchText: '',
        bodyLength: 0,
        nativeContentJson: Prisma.DbNull,
        redactedAt: new Date('2026-06-12T11:00:00.000Z')
      }
    });
    expect(deleteArchiveShadows).toHaveBeenNthCalledWith(1, { messageIds: ['msg-1'] });

    expect(updateManyDocuments).not.toHaveBeenCalled();
  });

  it('does not redact the archive ledger when provider shadow deletion fails', async () => {
    const transaction = vi.fn();
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      waMessage: {
        findFirst: vi.fn(async () => ({
          id: 'wa-message-row-1',
          media: [],
          searchDocument: { id: 'search-doc-1' }
        }))
      },
      $transaction: transaction
    } as never, 'test-bot', {
      runtimeBindingId: 'test-bot',
      archiveShadowStore: {
        deleteArchiveShadows: vi.fn(async () => {
          throw new Error('provider shadow store unavailable');
        })
      }
    });

    await expect(service.redactMessageByWaMsgId('msg-1')).rejects.toThrow(/shadow store unavailable/);
    expect(transaction).not.toHaveBeenCalled();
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
    },
    waObjectStateEvent: {
      upsert: vi.fn(async () => ({ id: 'state-event-1' }))
    }
  };
}

function lastMediaCreate(tx: ReturnType<typeof transactionHarness>): Record<string, unknown> {
  const calls = tx.waMessageMedia.create.mock.calls as unknown as Array<[{ data?: Record<string, unknown> }]>;
  const call = calls.at(-1)?.[0];
  return call?.data ?? {};
}

function pageArchiveRow(overrides: {
  id?: string;
  waMsgId?: string;
  chatId?: string;
  chatDisplayName?: string;
  timestamp?: Date;
  paginationTimestamp?: Date;
  bodyText?: string;
} = {}) {
  const bodyText = overrides.bodyText ?? 'archived page body';
  const timestamp = overrides.timestamp ?? new Date('2026-06-12T10:00:00.000Z');
  return {
    id: overrides.id ?? 'search-doc-1',
    waMessageId: `wa-message-${overrides.id ?? '1'}`,
    chatId: overrides.chatId ?? 'group@g.us',
    authorWid: null,
    fromMe: false,
    timestamp,
    paginationTimestamp: overrides.paginationTimestamp ?? timestamp,
    messageType: 'chat',
    bodyText,
    bodyLength: Array.from(bodyText).length,
    chat: {
      displayName: overrides.chatDisplayName ?? 'Group',
      groupId: 'group-1'
    },
    message: {
      waMsgId: overrides.waMsgId ?? 'msg-1',
      messageType: 'chat',
      archiveDisposition: 'user_content',
      archiveDiagnosticType: null,
      transportProviderId: null,
      archiveObservationKind: null,
      archiveSourceEventId: null,
      archiveDetectedObjectTypes: null,
      hasMedia: false,
      media: []
    }
  };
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
