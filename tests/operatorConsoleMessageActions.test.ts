import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/platform/config/runtimeConfig';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';

const chatId = 'trip@g.us';
const config = loadConfig({
  DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1',
  SECRET_ENCRYPTION_KEY: '0'.repeat(64), WHATSAPP_ACCOUNT_ID: 'employer-account', RUNTIME_BINDING_ID: 'employer'
});
const messageId = 'document-1';
const providerId = 'true_trip@g.us_stanza';
const requestId = '9500fe73-92af-4c7a-8ca6-ba0d74db08d5';

function fixture() {
  const identity = { displayName: 'Ana', identityId: 'person' };
  const entry = { searchDocumentId: messageId, waMessageId: 'message-1', waMsgId: providerId,
    chatId, timestamp: new Date('2026-12-18T16:00:00Z'), messageType: 'chat', bodyText: 'Bring the map',
    hasMedia: false, mentions: [], reactions: [], authorIdentity: identity, fromMe: false };
  const archive = {
    getMessageDetails: vi.fn(async (value: { chatId: string; searchDocumentIds: string[] }) =>
      value.chatId === chatId && value.searchDocumentIds.includes(messageId) ? [entry] : []),
    getMessageDetail: vi.fn(async (value: { chatId: string; searchDocumentId?: string; waMsgId?: string }) =>
      value.chatId === chatId && (value.searchDocumentId === messageId || value.waMsgId === providerId) ? entry : null),
    locateMessagePage: vi.fn(async ({ messageId }: { messageId: string }) => messageId === 'employer-copy'
      ? { schemaVersion: 1, cursor: null, page: 1, snapshot: entry.timestamp.toISOString(), messageId } : null),
    listMessagePage: vi.fn(), countMessages: vi.fn(), resolveMessageDocumentIds: vi.fn(async () => new Map()),
    listChats: vi.fn(async () => [{ chatDisplayName: 'Trip' }]), avatarDataUrlsForMessages: vi.fn(async () => new Map()),
    operatorPinnedMessages: vi.fn(async (_binding: string, rows: string[]) => rows.includes(chatId)
      ? [{ id: messageId, previewId: messageId, expiry: new Date('2027-01-01T00:00:00Z') }] : []),
    operatorStarredMessages: vi.fn(async (_binding: string, rows?: string[]) => !rows || rows.includes(chatId)
      ? [{ id: messageId, previewId: messageId, title: 'Trip', observedAt: entry.timestamp }] : []),
    messagePreviewsById: vi.fn(async () => [{ searchDocumentId: messageId, sentAt: entry.timestamp.toISOString(),
      chatId, authorName: 'Ana', text: entry.bodyText, type: 'chat' }]),
    operatorDeliveryMessages: vi.fn(async (target: string, ids: string[]) => target === chatId && ids.includes(messageId) ? [entry] : []),
    operatorReactionPeople: vi.fn(async () => [{ emoji: '👍', people: [{ name: 'Ana', own: false, avatarRef: null }] }])
  };
  const group = { whatsAppDeparture: null, enrollmentStatus: 'ENROLLED', communityMetadata: null,
    capabilitySnapshots: [{ canSend: true, botIsMember: true }] };
  type Job = { id: string; status: string; payloadJson: unknown };
  const receipts = new Map<string, Job>();
  const db = {
    runtimeBinding: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === 'forbidden' ? null : { id: where.id, whatsAppSessionId: where.id, whatsAppAccountId: where.id + '-account' }),
      findMany: vi.fn(async () => []),
    },
    botSetting: { findUnique: vi.fn(async () => ({ valueJson: {
      crews: [{ id: 'crew', employerBindingId: 'employer', workers: [{ bindingId: 'worker' }] },
        { id: 'other-crew', employerBindingId: 'outsider', workers: [] }]
    } })) },
    groupRegistry: { findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { chatId: string } } }) =>
      where.runtimeBindingId_chatId.chatId === 'allowed@g.us' ? group : null) },
    waMessage: { findFirst: vi.fn(async ({ where }: { where: { chatId: string; waMsgId: string } }) =>
      where.chatId === chatId && where.waMsgId === providerId ? { chatId, waMsgId: providerId, authorWid: null, fromMe: false } : null),
      findMany: vi.fn(async () => []) },
    waMessageDelivery: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => []),
    jobRecord: {
      createMany: vi.fn(async ({ data }: { data: Job[] }) => {
        const job = data[0]!;
        if (receipts.has(job.id)) return { count: 0 };
        receipts.set(job.id, job);
        return { count: 1 };
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] }; status: string } }) =>
        where.id.in.flatMap(id => receipts.get(id)?.status === where.status ? [{ id }] : [])),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => receipts.get(where.id)),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Job> }) => {
        receipts.set(where.id, { ...receipts.get(where.id)!, ...data });
      })
    }
  };
  const service = new OperatorConsoleOperationsService(db as never, config);
  type Internals = {
    chatArchiveForRuntime(): typeof archive;
    chatArchiveAccessForRuntime(): unknown;
    crewInboxAvatarArchive(): Promise<typeof archive>;
    executeRuntimeBridgeActionForBinding(name: string, input: unknown): Promise<unknown>;
    auditOperatorConsoleSystemAction(): Promise<void>;
  };
  const internal = service as unknown as Internals;
  vi.spyOn(internal, 'chatArchiveForRuntime').mockReturnValue(archive);
  vi.spyOn(internal, 'chatArchiveAccessForRuntime').mockReturnValue({});
  vi.spyOn(internal, 'crewInboxAvatarArchive').mockResolvedValue(archive);
  vi.spyOn(internal, 'auditOperatorConsoleSystemAction').mockResolvedValue(undefined);
  vi.spyOn(service, 'databaseStatus').mockResolvedValue({ ok: true } as never);
  const bridge = vi.spyOn(internal, 'executeRuntimeBridgeActionForBinding').mockResolvedValue({ completed: true });
  return { service, archive, bridge };
}

describe('Chats action routes', () => {
  it('renders only the requested authorized row without counting or paging the transcript', async () => {
    const { service, archive } = fixture();
    const response = await service.chatArchiveView({ runtimeBindingId: 'employer', viewerBindingId: 'employer',
      chatId, messageId, deferredMedia: true });
    expect(response).toMatchObject({ total: 1, html: expect.stringContaining('data-archive-message-id="document-1"') });
    expect(archive.getMessageDetails).toHaveBeenCalledWith(expect.objectContaining({ chatId, searchDocumentIds: [messageId] }));
    expect(archive.listMessagePage).not.toHaveBeenCalled();
    expect(archive.countMessages).not.toHaveBeenCalled();
    await expect(service.chatArchiveView({ runtimeBindingId: 'employer', viewerBindingId: 'employer',
      chatId: 'other@g.us', messageId })).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.chatArchiveView({ runtimeBindingId: 'employer', viewerBindingId: 'outsider',
      chatId, messageId })).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.chatArchiveView({ runtimeBindingId: 'employer', chatId, messageId })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('finds the visible transcript copy of a pinned or starred message from a crew account', async () => {
    const { service, archive } = fixture();
    archive.resolveMessageDocumentIds.mockResolvedValue(new Map([[providerId, 'employer-copy']]));
    await expect(service.chatArchiveMessageLocation({ runtimeBindingId: 'employer', viewerBindingId: 'worker',
      chatId, messageId })).resolves.toMatchObject({ messageId: 'employer-copy' });
    await expect(service.chatArchiveMessageLocation({ runtimeBindingId: 'employer', viewerBindingId: 'outsider',
      chatId, messageId })).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.chatArchiveMessageLocation({ runtimeBindingId: 'employer', viewerBindingId: 'worker',
      chatId: 'other@g.us', messageId })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('keeps an accepted delete-for-me visible as a tombstone only in the acting account transcript', async () => {
    const { service, bridge } = fixture();
    const body = { runtimeBindingId: 'employer', chatId, requestId, confirm: true, operation: {
      kind: 'message', action: 'delete-local', messageId: providerId
    } };
    await expect(service.operatorChatAction(body, 'operator')).resolves.toMatchObject({ result: { completed: true } });
    await expect(service.operatorChatAction(body, 'operator')).resolves.toMatchObject({ replay: true });
    expect(bridge).toHaveBeenCalledTimes(1);
    const removed = await service.chatArchiveView({ runtimeBindingId: 'employer', viewerBindingId: 'employer',
      chatId, messageId, deferredMedia: true });
    expect(removed).toMatchObject({ html: expect.stringContaining('data-archive-message-type="message_deleted"') });
    expect('html' in removed && removed.html).not.toContain('Bring the map');
    const memberCopy = await service.chatArchiveView({ runtimeBindingId: 'employer', viewerBindingId: 'worker',
      chatId, messageId, deferredMedia: true });
    expect(memberCopy).toMatchObject({ html: expect.stringContaining('Bring the map') });
  });

  it('scopes pinned, starred, and reactor reads to the selected account and rejects foreign viewers', async () => {
    const { service } = fixture();
    const input = { runtimeBindingId: 'employer', perspective: 'account', chatId };
    await expect(service.chatArchivePinned(input)).resolves.toMatchObject({ items: [{ id: messageId }] });
    await expect(service.chatArchiveStarred(input)).resolves.toMatchObject({ items: [{ id: messageId }], nextCursor: null });
    await expect(service.chatArchiveReactions({ ...input, messageId })).resolves.toMatchObject({
      groups: [{ emoji: '👍', people: [{ name: 'Ana', own: false }] }]
    });
    for (const [read, criteria] of [
      [service.chatArchivePinned.bind(service), {}], [service.chatArchiveStarred.bind(service), {}],
      [service.chatArchiveReactions.bind(service), { messageId }]
    ] as const) {
      await expect(read({ ...input, ...criteria, viewerBindingId: 'outsider' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(read({ ...input, ...criteria, runtimeBindingId: 'forbidden' })).rejects.toMatchObject({ statusCode: 404 });
    }
    await expect(service.chatArchivePinned({ ...input, chatId: 'other@g.us' })).resolves.toEqual({ items: [] });
    await expect(service.chatArchiveStarred({ ...input, chatId: 'other@g.us' })).resolves.toEqual({ items: [], nextCursor: null });
    await expect(service.chatArchiveReactions({ ...input, chatId: 'other@g.us', messageId })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('deduplicates forwarded sends, including a concurrent duplicate and a lost response', async () => {
    const { service, bridge } = fixture();
    let finish!: (value: { completed: true }) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    bridge.mockImplementation(name => name === 'operator.chat' ? new Promise(resolve => {
      finish = resolve;
      entered();
    }) : Promise.resolve({ allowed: true }));
    const body = { runtimeBindingId: 'employer', chatId, requestId, operation: {
      kind: 'message', action: 'forward', messageId: providerId, destinationChatId: 'allowed@g.us'
    } };
    const first = service.operatorChatAction(body, 'operator');
    await started;
    await expect(service.operatorChatAction(body, 'operator')).resolves.toMatchObject({ state: 'reconciliation_required' });
    finish({ completed: true });
    await expect(first).resolves.toMatchObject({ result: { completed: true } });
    await expect(service.operatorChatAction(body, 'operator')).resolves.toMatchObject({ replay: true, result: { completed: true } });
    await expect(service.operatorChatAction(body, 'someone-else')).rejects.toMatchObject({ statusCode: 409 });
    expect(bridge.mock.calls.filter(([name]) => name === 'operator.chat')).toHaveLength(1);
  });

  it('requires confirmation and an archived message before dispatching a report to group admins', async () => {
    const { service, bridge, archive } = fixture();
    const input = { runtimeBindingId: 'employer', chatId, requestId, operation: {
      kind: 'message', action: 'report-to-admins', messageId: providerId
    } };
    await expect(service.operatorChatAction(input, 'operator')).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.operatorChatAction({ ...input, confirm: true, chatId: 'other@g.us' }, 'operator'))
      .rejects.toMatchObject({ statusCode: 404 });
    archive.getMessageDetail.mockResolvedValueOnce(null);
    await expect(service.operatorChatAction({ ...input, confirm: true }, 'operator')).rejects.toMatchObject({ statusCode: 404 });
    expect(bridge).not.toHaveBeenCalled();
    await expect(service.operatorChatAction({ ...input, confirm: true }, 'operator')).resolves.toMatchObject({ result: { completed: true } });
    expect(bridge).toHaveBeenCalledWith('operator.chat', { chatId, operation: input.operation },
      'employer', { requireWhatsappReady: true });
  });

  it('refuses other crews, missing bindings, and unconfirmed deletes before dispatch', async () => {
    const { service, bridge } = fixture();
    const input = { runtimeBindingId: 'employer', chatId, requestId, operation: {
      kind: 'message', action: 'forward', messageId: providerId, destinationChatId: 'other@g.us'
    } };
    await expect(service.operatorChatAction(input, 'operator')).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.operatorChatAction({ ...input, chatId: 'other@g.us' }, 'operator')).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.operatorChatAction({ ...input, runtimeBindingId: 'forbidden' }, 'operator')).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.operatorChatAction({ ...input, operation: { kind: 'message', action: 'delete-everyone', messageId: providerId } },
      'operator')).rejects.toMatchObject({ statusCode: 409 });
    expect(bridge).not.toHaveBeenCalled();
  });
});
