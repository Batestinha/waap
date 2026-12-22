import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import {OperatorConsoleOperationsService} from '../src/platform/operatorConsole/operationsService';
import {notificationSourceFromAudit} from '../src/platform/operatorConsole/notificationCenterService';
import { describe,expect,it,vi } from 'vitest';
import { operatorChatIdSchema,operatorContentSchema,operatorSendSchema,chatOperationSchema,operatorGroupJoinSchema } from '../src/platform/operatorConsole/whatsappOperations';
import { OutboxService } from '../src/platform/outbox/outboxService';
import { logger } from '../src/platform/logging/logger';
import { workspacePresentation } from '../src/platform/operatorConsole/workspacePresentation';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { conversationBackSearch } from '../src/platform/operatorConsole/client/src/app/paths';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { readFormParent } from '../src/platform/whatsappControls/formReply';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

const requestId='57958ee1-7f68-4406-94e9-9e4166d793ab';
describe('operator WhatsApp boundaries',() => {
  it('accepts a queued send and logs only its outbox ID when clearing the draft fails', async () => {
    const target = { runtimeBindingId: 'runtime', chatId: 'group@g.us' };
    const text = 'Private draft text';
    const clearDraft = vi.fn().mockRejectedValue(new Error(text));
    const audit = vi.fn();
    const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    Object.assign(service, {
      db: { outboxMessage: { findUnique: vi.fn().mockResolvedValue(null) }, $executeRaw: clearDraft },
      runtimeContextFromBody: vi.fn().mockResolvedValue({ runtimeBindingId: target.runtimeBindingId, whatsAppAccountId: 'account' }),
      executeRuntimeBridgeActionForBinding: vi.fn().mockResolvedValue({ allowed: true }),
      configForRuntime: () => ({ RUNTIME_BINDING_ID: target.runtimeBindingId }),
      auditOperatorConsoleSystemAction: audit
    });
    const enqueue = vi.spyOn(OutboxService.prototype, 'enqueue').mockResolvedValue('queued-id');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(service.operatorSend({ ...target, requestId, draftUpdatedAt: Date.now(),
        content: { kind: 'text', text }
      }, 'owner')).resolves.toEqual({ outboxId: 'queued-id', status: 'queued', draftCleanupFailed: true });
      expect(enqueue).toHaveBeenCalledOnce();
      expect(clearDraft).toHaveBeenCalledOnce();
      expect(enqueue.mock.invocationCallOrder[0]).toBeLessThan(clearDraft.mock.invocationCallOrder[0]!);
      expect(warn).toHaveBeenCalledExactlyOnceWith({ outboxId: 'queued-id' },
        'Could not clear the composer draft after queueing an operator message');
      expect(audit).toHaveBeenCalledWith('operator_console.message.queued', expect.objectContaining({ outboxId: 'queued-id' }));
    } finally {
      enqueue.mockRestore();
      warn.mockRestore();
    }
  });

  it('retries only the existing voice message owned by the operator', async () => {
    const target = { runtimeBindingId: 'runtime', chatId: 'group@g.us' };
    const content = { kind: 'media', attachmentId: requestId, voice: true, viewOnce: true };
    const body = { ...target, requestId, content, retryFailedVoice: true };
    const existing = { id: 'existing-id', chatId: target.chatId, operatorPrincipalId: 'owner',
      payloadJson: { kind: 'operator-message', content, operatorPrincipalId: 'owner', requestId } };
    const findUnique = vi.fn().mockResolvedValue(existing);
    const retry = vi.fn().mockResolvedValue({ kind: 'updated' });
    const audit = vi.fn();
    const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    const findAttachment = vi.fn().mockResolvedValue({ mimeType: 'audio/ogg' });
    Object.assign(service, {
      db: { outboxMessage: { findUnique }, operatorConsoleAttachment: { findFirst: findAttachment } },
      runtimeContextFromBody: vi.fn().mockResolvedValue(target),
      executeRuntimeBridgeActionForBinding: vi.fn().mockResolvedValue({ allowed: true }),
      retryOutboxForRuntime: retry,
      auditOperatorConsoleSystemAction: audit,
    });
    await expect(service.operatorSend(body, 'owner')).resolves.toEqual({ outboxId: 'existing-id', status: 'queued' });
    expect(retry).toHaveBeenCalledExactlyOnceWith(target, { id: 'existing-id', requireSafeOperatorRetry: true });
    expect(audit).toHaveBeenCalledWith('operator_console.message.queued', expect.objectContaining({ retry: true }));
    await expect(service.operatorSend(body, 'another-operator')).rejects.toMatchObject({ statusCode: 409 });
    findUnique.mockResolvedValueOnce(null);
    await expect(service.operatorSend(body, 'owner')).rejects.toMatchObject({ statusCode: 404 });
    expect(retry).toHaveBeenCalledOnce();
    expect(operatorSendSchema.safeParse({ ...body, content: { ...content, voice: false } }).success).toBe(false);
    expect(operatorContentSchema.safeParse({ ...content, kind: 'document' }).success).toBe(false);
    const send = { ...target, requestId, content: { ...content, voice: false } };
    await expect(service.operatorSend(send, 'owner')).rejects.toMatchObject({ statusCode: 400 });
    findAttachment.mockResolvedValueOnce({ mimeType: 'audio/mpeg' });
    await expect(service.operatorSend(body, 'owner')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('validates ordered album captions and accepts queued albums from before captions', () => {
    const album = { kind: 'album', attachmentIds: [requestId, 'cab5cea3-59c4-4f52-ab29-4bf200499330'] };
    const first = { caption: 'Hello @123', mentionedWids: ['123@lid'], mentionAll: true };
    expect(operatorContentSchema.parse(album)).toEqual(album);
    expect(operatorContentSchema.parse({ ...album, itemCaptions: [first, {}] }))
      .toEqual({ ...album, itemCaptions: [first, {}] });
    for (const itemCaptions of [[first], [{ ...first, caption: '' }, {}],
      [{ caption: 'x'.repeat(4001) }, {}], [{ ...first, mentionedWids: Array(1025).fill('123@lid') }, {}]]) {
      expect(operatorContentSchema.safeParse({ ...album, itemCaptions }).success).toBe(false);
    }
    const retry = { runtimeBindingId: 'runtime', chatId: 'group@g.us', requestId, retryFailedMedia: true };
    expect(operatorSendSchema.safeParse({ ...retry, content: album }).success).toBe(true);
    expect(operatorSendSchema.safeParse({ ...retry, content: { kind: 'text', text: 'Draft' } }).success).toBe(false);
  });

  it('backs out one chat level at a time without losing the account or list filter', () => {
    const context = 'account=a&runtimeBindingId=b&filter=people';
    const detail = new URLSearchParams(context + '&chatId=c&panel=settings&info=bots&linkedPlugin=p');
    const settings = conversationBackSearch(detail);
    expect(settings.toString()).toBe(context + '&chatId=c&panel=settings');
    const chat = conversationBackSearch(settings);
    expect(chat.toString()).toBe(context + '&chatId=c');
    expect(conversationBackSearch(chat).toString()).toBe(context + '&inbox=list');
    expect(detail.get('info')).toBe('bots');
  });
  const groupTarget = { runtimeBindingId: 'runtime', chatId: 'group@g.us', messageId: 'doc' };
  const fullMessageActions = ['pin-message', 'unpin-message', 'keep', 'unkeep', 'edit', 'reactions', 'delete-everyone']
    .map(action => `message:${action}`);
  const menuRow = ({
    chatId = groupTarget.chatId, timestamp = new Date(), messageType = 'chat', fromMe = false,
    archiveDisposition = 'user_content', archiveDisappearing = true, archiveViewOnce = false,
    nativeContentJson = null as unknown
  } = {}) => ({
    id: 'doc', waMessageId: 'wa-message', runtimeBindingId: groupTarget.runtimeBindingId,
    chatId, chat: { displayName: 'Chat', groupId: null }, authorWid: '123@lid', fromMe, timestamp,
    firstArchivedAt: timestamp, paginationTimestamp: timestamp, bodyText: 'Hello', bodyLength: 5, messageType,
    mentions: [], nativeContentJson,
    message: { waMsgId: `${fromMe}_${chatId}_stanza_123@lid`, messageType, archiveDisposition, archiveDisappearing,
      archiveViewOnce, hasMedia: messageType === 'image' }
  });
  const menuCaps = { canSend: true, chatActions: true, messageActions: fullMessageActions };
  const menuService = (row = menuRow(), caps: (typeof menuCaps & { nativeMethods?: string[] }) | null = menuCaps) => {
    const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    const db = {
      waMessageSearchDocument: { findFirst: vi.fn().mockResolvedValue(row), findMany: vi.fn().mockResolvedValue([row]) },
      topomareMfaWhatsappReceipt: { findMany: vi.fn().mockResolvedValue([]) },
      sensitiveMessageSuppression: { findMany: vi.fn().mockResolvedValue([]) },
      waMessageStar: { findFirst: vi.fn().mockResolvedValue(null) },
      waMessageReaction: { findFirst: vi.fn().mockResolvedValue(null) },
      outboxMessage: { findMany: vi.fn().mockResolvedValue([]) },
      $queryRaw: vi.fn().mockResolvedValue([])
    };
    const resolveRuntimeContext = async ({ runtimeBindingId }: { runtimeBindingId: string }) => ({ runtimeBindingId });
    const archive = vi.fn(({ runtimeBindingId }: { runtimeBindingId: string }) => new ChatArchiveService(db as never, 'account', {
      runtimeBindingId, identityAddresses: new IdentityAddressTestDouble([{ wid: '123@lid', displayName: 'Ana' }])
    }));
    const bridge = vi.fn().mockResolvedValue(menuCaps);
    Object.assign(service, {
      db, resolveRuntimeContext, runtimeContextFromBody: resolveRuntimeContext, databaseStatus: async () => ({ ok: true }),
      chatArchiveForRuntime: archive, executeRuntimeBridgeActionForBinding: bridge,
      menuCapabilities: new Map(caps ? [[`${groupTarget.runtimeBindingId}:${row.chatId}`, { at: Date.now(), value: caps }]] : [])
    });
    return { service, db, bridge, archive };
  };

  it('uses fresh capabilities and reads star state from the archive database', async () => {
    const { service, bridge, db } = menuService();
    const { actions } = await service.operatorMessageMenu(groupTarget);
    expect(actions.map(action => action.id)).toEqual(expect.arrayContaining(['reply', 'react', 'star']));
    expect(bridge).not.toHaveBeenCalled();
    expect(db.waMessageStar.findFirst).toHaveBeenCalledOnce();
  });

  it('shares a cold capabilities read and caches its result', async () => {
    const { service, bridge } = menuService(menuRow(), null);
    const result = await Promise.all([service.operatorMessageMenu(groupTarget), service.operatorMessageMenu(groupTarget)]);
    expect(result[0]).toEqual(result[1]);
    expect(result[0]!.actions.map(action => action.id)).toEqual(expect.arrayContaining(['reply', 'react', 'star']));
    await service.operatorMessageMenu(groupTarget);
    expect(bridge).toHaveBeenCalledExactlyOnceWith('operator.capabilities', { chatId: groupTarget.chatId }, 'runtime',
      { signal: expect.any(AbortSignal) });
  });

  it('uses stale capabilities immediately and shares their background refresh', async () => {
    vi.useFakeTimers();
    try {
      const { service, bridge } = menuService();
      let finishRefresh!: (value: typeof menuCaps) => void;
      bridge.mockReturnValueOnce(new Promise<typeof menuCaps>(resolve => { finishRefresh = resolve; }));
      vi.setSystemTime(Date.now() + 30_001);
      const menus = await Promise.all([service.operatorMessageMenu(groupTarget), service.operatorMessageMenu(groupTarget)]);
      for (const menu of menus) expect(menu.actions.map(action => action.id)).toContain('reply');
      expect(bridge).toHaveBeenCalledOnce();
      finishRefresh({ ...menuCaps, canSend: false });
      await vi.advanceTimersByTimeAsync(0);
      expect((await service.operatorMessageMenu(groupTarget)).actions.map(action => action.id)).not.toContain('reply');
      expect(bridge).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a retryable error for a slow cold read and ignores its late result after retrying', async () => {
    vi.useFakeTimers();
    try {
      const { service, bridge } = menuService(menuRow(), null);
      let finishSlowRead!: (value: typeof menuCaps) => void;
      bridge.mockReturnValueOnce(new Promise<typeof menuCaps>(resolve => { finishSlowRead = resolve; }));
      const requests = [service.operatorMessageMenu(groupTarget), service.operatorMessageMenu(groupTarget)];
      const failures = requests.map(request => expect(request).rejects.toMatchObject({
        statusCode: 503, message: 'Could not load message actions. Open the message menu to try again.'
      }));
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.all(failures);
      expect(bridge).toHaveBeenCalledOnce();
      expect(bridge.mock.calls[0]?.[3].signal.aborted).toBe(true);
      expect((await service.operatorMessageMenu(groupTarget)).actions.map(action => action.id)).toContain('reply');
      finishSlowRead({ ...menuCaps, canSend: false });
      await vi.advanceTimersByTimeAsync(0);
      expect((await service.operatorMessageMenu(groupTarget)).actions.map(action => action.id)).toContain('reply');
      expect(bridge).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: 'unknown', star: null, notices: [], expected: ['star', 'pin-message', 'keep'] },
    { name: 'off', star: false, notices: [
      { id: 'unpin', messageType: 'pin_in_chat', bodyText: 'Unpinned a message' },
      { id: 'unkeep', messageType: 'unkeep_in_chat' }
    ], expected: ['star', 'pin-message', 'keep'] },
    { name: 'on', star: true, notices: [
      { id: 'pin', messageType: 'pin_in_chat', archivePinExpiresAt: new Date(Date.now() + 60_000) },
      { id: 'keep', messageType: 'keep_in_chat' }
    ], expected: ['unstar', 'unpin-message', 'unkeep'] },
    { name: 'legacy pin', star: false, notices: [
      { id: 'legacy-pin', messageType: 'pin_in_chat', timestamp: new Date(Date.now() - 7 * 86_400_000), bodyText: 'Pinned a message' }
    ], expected: ['star', 'unpin-message', 'keep'] },
    { name: 'expired legacy pin', star: false, notices: [
      { id: 'legacy-pin', messageType: 'pin_in_chat', timestamp: new Date(Date.now() - 31 * 86_400_000) }
    ], expected: ['star', 'pin-message', 'keep'] },
    { name: 'expired', star: true, notices: [
      { id: 'pin', messageType: 'pin_in_chat', archivePinExpiresAt: new Date(Date.now() - 60_000) }
    ], expected: ['unstar', 'pin-message', 'keep'] }
  ])('uses one slot per pair when state is $name', async ({ star, notices, expected }) => {
    const { service, db } = menuService();
    if (star !== null) db.waMessageStar.findFirst.mockResolvedValueOnce({ starred: star, observedAt: new Date() });
    db.$queryRaw.mockResolvedValueOnce(notices);
    const menu = await service.operatorMessageMenu(groupTarget);
    expect(menu.actions.map(action => action.id)).toEqual([
      'reply', 'reply-private', 'message-user', 'react', 'forward', ...expected, 'delete-local'
    ]);
    expect(menu.message).toMatchObject({ sender: '123@lid', senderName: 'Ana' });
    expect(menu.actions.slice(5, 8).every(action => 'expectedState' in action)).toBe(true);
    expect(db.waMessageStar.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ runtimeBindingId: 'runtime', stanzaId: 'stanza', fromMe: false })
    }));
  });

  it('uses the account archive and the same Edit permission for the latest own message', async () => {
    const { service, db, archive } = menuService(menuRow({ fromMe: true }));
    const context = { runtimeBindingId: groupTarget.runtimeBindingId };
    const target = { ...context, chatId: groupTarget.chatId, latestOwn: 'true' };
    await expect(service.operatorMessageMenu(target)).resolves.toMatchObject({ actions: [{ id: 'edit' }] });
    expect(archive).toHaveBeenCalledWith(context, 'account');
    expect(db.waMessageSearchDocument.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: expect.arrayContaining([expect.objectContaining({ AND: expect.arrayContaining([
        { chatId: { in: [target.chatId] } }, { fromMe: true }, { message: { is: { archiveDisposition: 'user_content' } } }
      ]) })]) },
      orderBy: [{ paginationTimestamp: 'desc' }, { id: 'desc' }]
    }));
    expect(db.waMessageSearchDocument.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: expect.arrayContaining([{ id: 'doc' }]) }
    }));

    db.waMessageSearchDocument.findFirst.mockResolvedValueOnce(menuRow({ fromMe: true, timestamp: new Date(Date.now() - 16 * 60_000) }));
    await expect(service.operatorMessageMenu(target)).resolves.toMatchObject({ actions: [] });
    db.waMessageSearchDocument.findMany.mockResolvedValueOnce([]);
    await expect(service.operatorMessageMenu(target)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('offers recent own captions and reactions, and suppresses content actions for a revoked message', async () => {
    const { service, db } = menuService(menuRow({
      fromMe: true, messageType: 'image', archiveDisappearing: false
    }));
    db.waMessageReaction.findFirst.mockResolvedValueOnce({ id: 'reaction' });
    const menu = await service.operatorMessageMenu(groupTarget);
    expect(menu.actions.map(action => action.id)).toEqual([
      'reply', 'react', 'forward', 'star', 'pin-message', 'reactions', 'edit', 'delete-local', 'delete-everyone'
    ]);
    db.$queryRaw.mockResolvedValueOnce([{ id: 'revoke', messageType: 'message_deleted' }]);
    await expect(service.operatorMessageMenu(groupTarget)).resolves.toMatchObject({
      text: '', actions: [{ id: 'delete-local' }], contentAvailable: false
    });
  });

  it.each([
    { messageType: 'poll_creation' },
    { messageType: 'scheduled_event_creation' },
    { messageType: 'image', archiveViewOnce: true }
  ])('omits Forward when the archive identifies non-forwardable $messageType content', async facts => {
    const { service } = menuService(menuRow(facts));
    const { actions } = await service.operatorMessageMenu(groupTarget);
    expect(actions.map(action => action.id)).not.toContain('forward');
  });

  it('only offers local deletion for a mapped system notice', async () => {
    const { service } = menuService(menuRow({ archiveDisposition: 'semantic_system' }));
    await expect(service.operatorMessageMenu(groupTarget)).resolves.toMatchObject({
      actions: [{ id: 'delete-local' }], contentAvailable: false
    });
  });

  it('offers Report to admins on a received message only in a group that turned reports on', async () => {
    const caps = { ...menuCaps, group: { botIsMember: true }, nativeMethods: ['operateNativeGroupSettings'] };
    const offered = async (row: ReturnType<typeof menuRow>, metadata: object) => {
      const { service, db } = menuService(row, caps);
      Object.assign(db, { groupRegistry: { findUnique: vi.fn().mockResolvedValue({
        communityMetadata: { isCommunity: false, isCommunityAnnounce: false, rawJson: { reportToAdminMode: true }, ...metadata }
      }) } });
      return (await service.operatorMessageMenu(groupTarget)).actions.some(action => action.id === 'report-to-admins');
    };
    await expect(offered(menuRow(), {})).resolves.toBe(true);
    await expect(offered(menuRow({ fromMe: true }), {})).resolves.toBe(false);
    await expect(offered(menuRow(), { rawJson: {} })).resolves.toBe(false);
    await expect(offered(menuRow(), { isCommunityAnnounce: true })).resolves.toBe(false);
  });

  it('keeps form submission in chats accepted by the form parent validator', async () => {
    const nativeContentJson = { kind: 'form-offer', prompt: {
      kind: 'inline-form', title: 'Choose a color', body: 'Which color?',
      fields: [{ id: 'color', label: 'Color', multiple: false, customAnswer: false, choices: [{ id: 'green', title: 'Green' }] }]
    } };
    const phone = '123@lid';
    const caps = { ...menuCaps, nativeMethods: ['sendNativePrompt'] };
    const privateRow = menuRow({ chatId: phone, nativeContentJson });
    const groupRow = menuRow({ nativeContentJson });
    const formDb = { waMessage: { findFirst: vi.fn(async () => ({
      authorWid: phone, searchDocument: { nativeContentJson, redactedAt: null, expiresAt: null }
    })) } };
    const aliases = vi.spyOn(IdentityAddressService.prototype, 'savedPrivateAddresses').mockResolvedValue([phone]);
    try {
      await expect(readFormParent(formDb as never, 'runtime', groupRow.chatId, groupRow.message.waMsgId))
        .rejects.toMatchObject({ statusCode: 404 });
      await expect(readFormParent(formDb as never, 'runtime', phone, privateRow.message.waMsgId))
        .resolves.toMatchObject({ participant: phone });
      const { actions: groupActions } = await menuService(groupRow, caps).service.operatorMessageMenu(groupTarget);
      expect(groupActions.map(action => action.id)).toContain('native-content');
      expect(groupActions.map(action => action.id)).not.toContain('fill-form');
      const { actions: privateActions } = await menuService(privateRow, caps).service.operatorMessageMenu({ ...groupTarget, chatId: phone });
      expect(privateActions.map(action => action.id)).toContain('fill-form');
    } finally {
      aliases.mockRestore();
    }
  });

  it('shares phone and LID star state within the sending account only and never offers private pins', async () => {
    const phone = '351900000001@c.us';
    const lid = '123@lid';
    const { service, db } = menuService(menuRow({ chatId: lid, archiveDisappearing: false }));
    const aliases = vi.spyOn(IdentityAddressService.prototype, 'savedPrivateAddresses').mockResolvedValue([phone, lid]);
    try {
      await service.operatorMessageMenu({ ...groupTarget, chatId: phone });
      for (const action of ['pin-message', 'unpin-message']) {
        await expect(service.operatorChatAction({ runtimeBindingId: 'runtime', chatId: phone,
          operation: { kind: 'message', action, messageId: 'doc' } }, 'local:owner')).rejects.toMatchObject({ statusCode: 400 });
      }
      const capabilities = { at: Date.now(), value: { chatActions: true, messageActions: fullMessageActions } };
      Object.assign(service, { menuCapabilities: new Map([
        [`runtime:${phone}`, capabilities], [`runtime:${lid}`, capabilities], [`other:${lid}`, capabilities]
      ]) });
      db.waMessageStar.findFirst.mockImplementation(async ({ where }) => where.runtimeBindingId === 'runtime' &&
        where.chatId.in.includes(phone) ? { starred: true, observedAt: new Date() } : null);
      for (const chatId of [phone, lid]) {
        const { actions } = await service.operatorMessageMenu({ ...groupTarget, chatId });
        expect(actions.map(action => action.id)).toEqual(['react', 'forward', 'unstar', 'delete-local']);
      }
      const other = await service.operatorMessageMenu({ ...groupTarget, chatId: lid, runtimeBindingId: 'other' });
      expect(other.actions.map(action => action.id)).toContain('star');
    } finally {
      aliases.mockRestore();
    }
  });

  it('filters group-only pin controls from private provider capabilities', async () => {
    const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    const messageActions = ['message:pin-message', 'message:unpin-message', 'message:react'];
    const chatControls = messageActions.map(id => ({ id }));
    Object.assign(service, {
      runtimeContextFromBody: vi.fn(async () => ({ runtimeBindingId: 'runtime' })),
      operatorChatSettingsFacts: vi.fn(async () => ({})),
      executeRuntimeBridgeActionForBinding: vi.fn(async () => ({ canSend: true, messageActions, chatControls }))
    });
    await expect(service.operatorCapabilities({ runtimeBindingId: 'runtime', chatId: '123@lid' })).resolves.toMatchObject({
      messageActions: ['message:react'], chatControls: [{ id: 'message:react' }]
    });
    await expect(service.operatorCapabilities({ runtimeBindingId: 'runtime', chatId: 'group@g.us' })).resolves
      .toMatchObject({ messageActions, chatControls });
  });

  it('offers group actions against the selected account’s observed copy of a shared message', async () => {
    const chatId = groupTarget.chatId;
    const observed = menuRow({ fromMe: true });
    const { service, db } = menuService(observed,
      { canSend: true, chatActions: false, messageActions: ['message:edit', 'message:delete-everyone'] });
    const waMsgId = observed.message.waMsgId;
    db.waMessageSearchDocument.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(observed).mockResolvedValue(null);
    const findUnique = vi.fn(async () => ({ message: { waMsgId: 'crew-provider-id' } }));
    const findOperatorMessage = vi.fn().mockResolvedValueOnce({ waMsgId }).mockResolvedValue(null);
    Object.assign(db.waMessageSearchDocument, { findUnique });
    Object.assign(service, { findOperatorMessage });
    const target = { ...groupTarget, messageId: 'crew-doc' };
    const menu = await service.operatorMessageMenu(target);
    expect(menu.message).toMatchObject({ providerMessageId: waMsgId, fromMe: true });
    expect(menu.actions.map(action => action.id)).toEqual(['reply', 'edit', 'delete-everyone']);
    expect(db.waMessageSearchDocument.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { AND: expect.arrayContaining([{ message: { is: { waMsgId } } }]) }
    }));
    expect(findOperatorMessage).toHaveBeenCalledWith('runtime', chatId, 'crew-provider-id', [chatId]);
    await expect(service.operatorMessageMenu(target)).rejects.toMatchObject({ statusCode: 404 });
    findUnique.mockClear();
    await expect(service.operatorMessageMenu({ ...target, chatId: '123@lid' })).rejects.toMatchObject({ statusCode: 404 });
    expect(findUnique).not.toHaveBeenCalled();
  });
  it('rejects private replies to anyone except the incoming group message sender before enqueue',async()=>{
    const service=Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    const findFirst=vi.fn(async()=>({id:'row',authorWid:'123@lid',fromMe:true}));
    Object.assign(service,{db:{waMessage:{findFirst}},runtimeContextFromBody:vi.fn(async()=>({runtimeBindingId:'runtime'})),executeRuntimeBridgeActionForBinding:vi.fn(async()=>undefined)});
    await expect(service.operatorSend({runtimeBindingId:'runtime',chatId:'123@lid',requestId,content:{kind:'text',text:'Reply',quotedMessageId:'original',quotedChatId:'group@g.us'}},'owner')).rejects.toThrow('original group message sender');
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({where:{runtimeBindingId:'runtime',chatId:'group@g.us',waMsgId:'original'}}));
  });
  describe('message actions use the selected binding’s stored message', () => {
    const phone = '351900000001@c.us';
    const lid = '123@lid';
    const group = 'group@g.us';
    const privateId = `false_${lid}_original`;
    const groupId = `true_${group}_original_${lid}`;
    const crewId = `false_${group}_original_${lid}`;
    const row = (chatId: string, waMsgId: string, runtimeBindingId = 'runtime') => ({ chatId, waMsgId, runtimeBindingId });
    const privateRow = row(lid, privateId);
    const groupRow = row(group, groupId);

    it.each([
      { name: 'resolves a stored LID row from a phone chat', chatId: phone, messageId: privateId, rows: [privateRow], source: privateRow },
      { name: 'rewrites a phone key to the saved LID key', chatId: phone, messageId: `false_${phone}_original`, rows: [privateRow], source: privateRow },
      { name: 'uses the exact group message ahead of a stanza match', chatId: group, messageId: groupId, rows: [groupRow, row(group, crewId)], source: groupRow },
      { name: 'uses the one matching group stanza', chatId: group, messageId: crewId, rows: [groupRow], source: groupRow },
      { name: 'rejects a row in another binding', chatId: phone, messageId: privateId, rows: [row(lid, privateId, 'other')] },
      { name: 'rejects a row in another private chat', chatId: phone, messageId: privateId, rows: [row('456@lid', privateId)] },
      { name: 'rejects a row in another group', chatId: group, messageId: crewId, rows: [row('other@g.us', groupId)] },
      { name: 'rejects ambiguous group stanzas', chatId: group, messageId: crewId, rows: [groupRow, row(group, `false_${group}_original`)] },
      { name: 'rejects ambiguous private alias keys', chatId: phone, messageId: `false_${phone}_original`,
        rows: [privateRow, row(phone, 'false_351900000001@s.whatsapp.net_original')] }
    ])('$name', async ({ chatId, messageId, rows, source }) => {
      type Filter = { in: string[] } | { startsWith: string } | string;
      type Where = { runtimeBindingId: string; chatId: Filter; waMsgId?: Filter; OR?: Array<{ waMsgId: Filter }> };
      const matches = (value: string, filter: Filter) => typeof filter === 'string' ? value === filter
        : 'in' in filter ? filter.in.includes(value) : value.startsWith(filter.startsWith.replace(/\\([\\%_])/g, '$1'));
      const select = (where: Where) => rows.filter(candidate => candidate.runtimeBindingId === where.runtimeBindingId
        && matches(candidate.chatId, where.chatId)
        && (where.waMsgId === undefined || matches(candidate.waMsgId, where.waMsgId))
        && (where.OR === undefined || where.OR.some(({ waMsgId }) => matches(candidate.waMsgId, waMsgId))));
      const bridge = vi.fn(async () => ({ completed: true }));
      const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
      Object.assign(service, {
        db: {
          waMessage: {
            findFirst: async ({ where }: { where: Where }) => select(where)[0] ?? null,
            findMany: async ({ where, take }: { where: Where; take: number }) => select(where).slice(0, take)
          },
          waIdentity: { findMany: async () => [{ id: 'peer', wid: phone, aliases: [{ wid: lid }] }] },
          crewRoster: { findUnique: async () => null },
          waChat: { findFirst: async () => ({ id: 'known-destination' }) }
        },
        inboxContactBlocks: { blocked: () => false },
        runtimeContextFromBody: async () => ({ runtimeBindingId: 'runtime' }),
        executeRuntimeBridgeActionForBinding: bridge,
        auditOperatorConsoleSystemAction: vi.fn()
      });
      const operation = { kind: 'message', action: 'forward', messageId, destinationChatId: '456@c.us' };
      const result = service.operatorChatAction({ runtimeBindingId: 'runtime', chatId, operation }, 'owner');
      if (source) {
        await expect(result).resolves.toEqual({ completed: true });
        expect(bridge.mock.calls).toEqual([
          ['operator.canSend', { chatId: operation.destinationChatId }, 'runtime', { requireWhatsappReady: true }],
          ['operator.chat', { chatId: source.chatId, operation: { ...operation, messageId: source.waMsgId } },
            'runtime', { requireWhatsappReady: true }]
        ]);
      } else {
        await expect(result).rejects.toMatchObject({ statusCode: 404 });
        expect(bridge).not.toHaveBeenCalled();
      }
    });
  });
  it('lists contacts with one account-scoped read and no per-contact governance lookups',async()=>{
    const contacts=Array.from({length:100},(_,index)=>({wid:`${index}@s.whatsapp.net`,displayName:`Contact ${index}`}));
    const findMany=vi.fn(async()=>contacts);
    // Delivery addresses come from one batched identity read, never one lookup per contact.
    const identityFindMany=vi.fn(async()=>[]);
    const manager=vi.fn(()=>{throw Error('Directory listing must not resolve governance.');});
    const service=Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    Object.assign(service,{db:{whatsAppAccountContact:{findMany},waIdentity:{findMany:identityFindMany}},runtimeContextFromBody:vi.fn(async()=>({whatsAppAccountId:'account-a'})),accountManagerForRuntime:manager});
    const result=await service.operatorContacts({runtimeBindingId:'runtime-a'});
    expect(result.rows).toHaveLength(100);
    expect(result.rows[0]).toMatchObject({displayName:'Contact 0',botContact:true,chatId:'0@s.whatsapp.net'});
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{whatsAppAccountId:'account-a',active:true}}));
    expect(identityFindMany).toHaveBeenCalledTimes(1);
    expect(manager).not.toHaveBeenCalled();
  });
  it('queues the stored LID message key when a private conversation is open under its phone number', async () => {
    const chatId = '351900000001@c.us';
    const storedId = 'false_123@lid_original';
    const findFirst = vi.fn(async ({ where }: { where: { chatId: string | { in: string[] }; waMsgId: string | { in: string[] } } }) => {
      const ids = typeof where.waMsgId === 'string' ? [where.waMsgId] : where.waMsgId.in;
      return typeof where.chatId === 'object' && where.chatId.in.includes('123@lid') && ids.includes(storedId)
        ? { chatId: '123@lid', waMsgId: storedId, authorWid: '123@lid', fromMe: false } : null;
    });
    const notices = vi.fn().mockResolvedValue([]);
    const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    Object.assign(service, {
      db: {
        $queryRaw: notices,
        waMessage: { findFirst, findMany: async (query: Parameters<typeof findFirst>[0]) => {
          const row = await findFirst(query);
          return row ? [row] : [];
        } },
        waIdentity: { findMany: vi.fn(async () => [{ id: 'peer', wid: chatId, aliases: [{ wid: '123@lid' }] }]) },
        outboxMessage: { findUnique: vi.fn(async () => null) }
      },
      runtimeContextFromBody: vi.fn(async () => ({ runtimeBindingId: 'runtime' })),
      executeRuntimeBridgeActionForBinding: vi.fn(async () => ({ allowed: true, supportsRequiredQuotes: true })),
      configForRuntime: () => ({ RUNTIME_BINDING_ID: 'runtime' }),
      auditOperatorConsoleSystemAction: vi.fn()
    });
    const enqueue = vi.spyOn(OutboxService.prototype, 'enqueue').mockResolvedValue('queued');
    try {
      await expect(service.operatorSend({ runtimeBindingId: 'runtime', chatId, requestId,
        content: { kind: 'text', text: 'Reply', quotedMessageId: 'false_351900000001@c.us_original' }
      }, 'owner')).resolves.toMatchObject({ outboxId: 'queued' });
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId,
        payload: expect.objectContaining({ content: { kind: 'text', text: 'Reply', quotedMessageId: storedId } })
      }));
      enqueue.mockClear();
      notices.mockResolvedValueOnce([{ id: 'revoke', messageType: 'message_deleted' }]);
      await expect(service.operatorSend({ runtimeBindingId: 'runtime', chatId, requestId,
        content: { kind: 'text', text: 'Reply', quotedMessageId: storedId }
      }, 'owner')).rejects.toMatchObject({ statusCode: 409, message: 'The quoted message was deleted.' });
      expect(enqueue).not.toHaveBeenCalled();
      Object.assign(service, { executeRuntimeBridgeActionForBinding: vi.fn(async () => ({ allowed: true })) });
      await expect(service.operatorSend({ runtimeBindingId: 'runtime', chatId, requestId,
        content: { kind: 'text', text: 'Reply', quotedMessageId: storedId }
      }, 'owner')).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('needs an update') });
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      enqueue.mockRestore();
    }
  });
  describe('group quoted replies from a crew copy', () => {
    const group = 'group@g.us';
    const author = '123@lid';
    const received = `false_${group}_original_${author}`;
    const sent = `true_${group}_original_${author}`;
    const row = (waMsgId: string, fromMe: boolean, chatId = group, runtimeBindingId = 'runtime', authorWid: string | null = author) =>
      ({ waMsgId, fromMe, chatId, runtimeBindingId, authorWid });

    it.each([
      { name: 'queues the sender’s own message from a foreign received copy', quotedMessageId: received, rows: [row(sent, true)], expectedId: sent },
      { name: 'queues the sender’s received message from a foreign sent copy', quotedMessageId: sent, rows: [row(received, false)], expectedId: received },
      { name: 'finds a stored key without a participant', quotedMessageId: received, rows: [row(`true_${group}_original`, true)], expectedId: `true_${group}_original` },
      { name: 'finds a stored key with a participant when the foreign key omits it', quotedMessageId: `true_${group}_original`, rows: [row(received, false)], expectedId: received },
      { name: 'rejects a longer stanza that shares the prefix', quotedMessageId: received, rows: [row(`true_${group}_original2_${author}`, true)], statusCode: 404 },
      { name: 'rejects an otherwise matching row in another chat', quotedMessageId: received, rows: [row(sent, true, 'other@g.us')], statusCode: 404 },
      { name: 'rejects an otherwise matching row in another binding', quotedMessageId: received, rows: [row(sent, true, group, 'other')], statusCode: 404 },
      { name: 'rejects two matching rows', quotedMessageId: received, rows: [row(sent, true), row(`false_${group}_original`, false)], statusCode: 404 },
      { name: 'returns 403 for a private reply to the sender’s own message', quotedMessageId: received, rows: [row(sent, true)], destination: author, statusCode: 403 },
      { name: 'returns 403 for a private reply to a message with an unknown author', quotedMessageId: sent, rows: [row(received, false, group, 'runtime', null)], destination: author, statusCode: 403 }
    ])('$name', async ({ quotedMessageId, rows, expectedId, statusCode, destination }) => {
      const inScope = (where: { runtimeBindingId: string; chatId: string }) => rows.filter(candidate =>
        candidate.runtimeBindingId === where.runtimeBindingId && candidate.chatId === where.chatId);
      const findFirst = vi.fn(async ({ where }: { where: { runtimeBindingId: string; chatId: string; waMsgId: string } }) =>
        inScope(where).find(candidate => candidate.waMsgId === where.waMsgId) ?? null);
      const findMany = vi.fn(async ({ where, take }: { where: { runtimeBindingId: string; chatId: string;
        OR: Array<{ waMsgId: { in: string[] } | { startsWith: string } }> }; take: number }) =>
        inScope(where).filter(candidate => where.OR.some(({ waMsgId }) => 'in' in waMsgId
          ? waMsgId.in.includes(candidate.waMsgId)
          : candidate.waMsgId.startsWith(waMsgId.startsWith.replace(/\\([\\%_])/g, '$1')))).slice(0, take));
      const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
      Object.assign(service, {
        db: { waMessage: { findFirst, findMany }, outboxMessage: { findUnique: vi.fn(async () => null) },
          $queryRaw: vi.fn().mockResolvedValue([]) },
        runtimeContextFromBody: vi.fn(async () => ({ runtimeBindingId: 'runtime' })),
        executeRuntimeBridgeActionForBinding: vi.fn(async () => ({ allowed: true, supportsRequiredQuotes: true })),
        configForRuntime: () => ({ RUNTIME_BINDING_ID: 'runtime' }),
        auditOperatorConsoleSystemAction: vi.fn()
      });
      const enqueue = vi.spyOn(OutboxService.prototype, 'enqueue').mockResolvedValue('queued');
      try {
        const chatId = destination ?? group;
        const send = service.operatorSend({ runtimeBindingId: 'runtime', chatId, requestId,
          content: { kind: 'text', text: 'Reply', quotedMessageId, quotedChatId: group }
        }, 'owner');
        if (statusCode) {
          await expect(send).rejects.toMatchObject({ statusCode });
          expect(enqueue).not.toHaveBeenCalled();
        } else {
          await expect(send).resolves.toMatchObject({ outboxId: 'queued' });
          expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId,
            payload: expect.objectContaining({ content: expect.objectContaining({ quotedMessageId: expectedId }) })
          }));
        }
        expect(findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ take: 2, where: expect.objectContaining({
          runtimeBindingId: 'runtime', chatId: group,
          OR: [
            { waMsgId: { in: [`true_${group}_original`, `false_${group}_original`] } },
            { waMsgId: { startsWith: 'true\\_group@g.us\\_original\\_' } },
            { waMsgId: { startsWith: 'false\\_group@g.us\\_original\\_' } }
          ]
        }) }));
      } finally {
        enqueue.mockRestore();
      }
    });
  });
  it('resolves access only for the selected contact in the selected account',async()=>{
    const detail={accessPlanes:['group_member'],sources:['Manual grant'],scopesAndRoles:[]};
    const contactAccessDetail=vi.fn(async()=>detail);
    const transport={};
    const service=Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    Object.assign(service,{runtimeContextFromBody:vi.fn(async()=>({whatsAppAccountId:'account-b'})),accountManagerForRuntime:vi.fn(()=>({contactAccessDetail})),cachedContactTransport:vi.fn(()=>transport)});
    await expect(service.operatorContactAccessDetail({runtimeBindingId:'runtime-b',chatId:'123@s.whatsapp.net'})).resolves.toBe(detail);
    expect(contactAccessDetail).toHaveBeenCalledWith('123@s.whatsapp.net',transport);
  });
  it('rejects non-chat addresses and arbitrary provider operations',() => {
    for(const id of ['status@broadcast','user@newsletter','../../auth','a@evil','@g.us'])expect(operatorChatIdSchema.safeParse(id).success).toBe(false);
    expect(chatOperationSchema.safeParse({kind:'evaluate',javascript:'danger'}).success).toBe(false);
    expect(chatOperationSchema.safeParse({kind:'message',messageId:'message',action:'forward'}).success).toBe(false);
    expect(chatOperationSchema.safeParse({kind:'message',messageId:'message',action:'edit'}).success).toBe(false);
  });
  it('links send failures to their exact account and conversation',()=>{
    const notice=notificationSourceFromAudit({id:'failed-send',action:'operator_console.message.failed',createdAt:new Date(),targetJson:{runtimeBindingId:'account-a',chatId:'123@s.whatsapp.net'},metadataJson:{error:'Inspect before retrying'}} as never);
    expect(notice?.severity).toBe('warning');
    expect(notice?.actions[0]).toMatchObject({kind:'navigate',path:'/whatsapp/archive?runtimeBindingId=account-a&chatId=123%40s.whatsapp.net'});
  });
  it('accepts only explicit WhatsApp group invite joins',()=>{
    expect(operatorGroupJoinSchema.safeParse({runtimeBindingId:'a',inviteLink:'https://chat.whatsapp.com/ABC123',confirm:true}).success).toBe(true);
    for(const inviteLink of ['https://evil.test/ABC','http://chat.whatsapp.com/ABC','https://chat.whatsapp.com/ABC/../../status'])expect(operatorGroupJoinSchema.safeParse({runtimeBindingId:'a',inviteLink,confirm:true}).success).toBe(false);
    expect(operatorGroupJoinSchema.safeParse({runtimeBindingId:'a',inviteLink:'https://chat.whatsapp.com/ABC'}).success).toBe(false);
  });
  it('validates structured message content and uses opaque attachment IDs',() => {
    const base={runtimeBindingId:'account-a',chatId:'contact@s.whatsapp.net',requestId};
    expect(operatorSendSchema.safeParse({...base,content:{kind:'text',text:'Hello'}}).success).toBe(true);
    expect(operatorSendSchema.safeParse({...base,content:{kind:'media',attachmentId:'../../secrets'}}).success).toBe(false);
    expect(operatorSendSchema.safeParse({...base,content:{kind:'poll',question:'Choose',options:['Only one']}}).success).toBe(false);
    expect(operatorSendSchema.safeParse({...base,content:{kind:'location',latitude:95,longitude:0}}).success).toBe(false);
  });
  it.each(['media', 'document'])('validates mentions for %s captions', kind => {
    const attachment = { kind, attachmentId: requestId };
    const mentions = { mentionedWids: ['123@lid'], mentionAll: true };
    expect(operatorContentSchema.safeParse(attachment).success).toBe(true);
    expect(operatorContentSchema.safeParse({ ...attachment, caption: 'Hello @123', ...mentions }).success).toBe(true);
    expect(operatorContentSchema.safeParse({ ...attachment, ...mentions }).success).toBe(false);
    expect(operatorContentSchema.safeParse({ ...attachment, caption: ' ', mentionAll: false }).success).toBe(false);
    expect(operatorContentSchema.safeParse({ ...attachment, caption: '', mentionedWids: [] }).success).toBe(false);
    expect(operatorContentSchema.safeParse({ ...attachment, caption: 'Hello', mentionedWids: [''] }).success).toBe(false);
    expect(operatorContentSchema.safeParse({ ...attachment, caption: 'Hello', mentionedWids: Array(1025).fill('123@lid') }).success).toBe(false);
    expect(operatorContentSchema.safeParse({ ...attachment, caption: 'Hello', mentionAll: 'true' }).success).toBe(false);
    expect(operatorContentSchema.safeParse({ ...attachment, kind: 'sticker', caption: 'Hello', ...mentions }).success).toBe(false);
  });
  it.each([{ kind: 'text', text: 'Hello' }, { kind: 'media', caption: 'Hello' }, { kind: 'document', caption: 'Hello' }])(
    'restricts all-members mentions in $kind to groups', async content => {
      const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
      const admission = vi.fn(async () => { throw new Error('Checked group admission'); });
      Object.assign(service, { runtimeContextFromBody: admission });
      const body = { runtimeBindingId: 'account-a', requestId, content: {
        ...content, ...('caption' in content ? { attachmentId: requestId } : {}), mentionAll: true
      } };
      await expect(service.operatorSend({ ...body, chatId: '123@lid' }, 'owner')).rejects.toMatchObject({
        statusCode: 400, message: 'All-members mentions require a group.'
      });
      expect(admission).not.toHaveBeenCalled();
      await expect(service.operatorSend({ ...body, chatId: 'group@g.us' }, 'owner')).rejects.toThrow('Checked group admission');
    }
  );
  it('rejects a reused manual send key with another destination or payload before waking delivery',async () => {
    const payload={kind:'operator-message' as const,operatorPrincipalId:'owner',requestId,content:{kind:'text' as const,text:'First'}};
    const wake=vi.fn();
    const db={outboxMessage:{upsert:vi.fn(async()=>({id:'queued',chatId:'other@s.whatsapp.net',payloadJson:payload,status:'PENDING'}))}};
    const service=new OutboxService(db as never,{} as never,'account-a',{wake});
    await expect(service.enqueue({dedupeKey:'key',chatId:'contact@s.whatsapp.net',payload})).rejects.toThrow('different content');
    expect(wake).not.toHaveBeenCalled();
  });
  it('keeps the crew workspaces and one landing page (Attention) while retaining all original routes',() => {
    const modules=createDefaultOperatorConsoleModules();
    const original=modules.flatMap(module => module.manifest.pages);
    const pages=modules.map(module => workspacePresentation(module.manifest)).flatMap(module => module.pages);
    for (const [id, pageContext] of Object.entries({crews:'general', 'whatsapp-accounts-providers':'general', scopes:'crew', 'chat-archive':'crew', 'whatsapp-web':'bot', 'work-queues':'bot', 'language-packs':'bot'})) {
      expect(pages.find(page => page.id === id)).toMatchObject({ pageContext });
    }
    expect(pages.find(page => page.id === 'scopes')).toMatchObject({ title: 'Management Units', navLabel: 'Management Units' });
    expect(new Set(pages.map(page=>page.workspace?.id))).toEqual(new Set(['accounts','whatsapp','native-ui','bots','plugins','installation','operations']));
    expect(pages.filter(page=>page.defaultPage).map(page=>page.id)).toEqual(['operator-notifications']);
    const workspaces = new Map(pages.flatMap(page => page.workspace ? [[page.workspace.label, page.workspace.order] as const] : []));
    expect([...workspaces].sort((left, right) => left[1] - right[1]).map(([label]) => label))
      .toEqual(['Operations', 'Chats', 'Bots', 'WhatsApp Remote', 'WAAPS', 'Accounts & Devices', 'Platform']);
    // USER 12-11: Chats has no tabs; People and Communities & groups open inside the composer.
    expect(pages.filter(page=>page.workspace?.id === 'whatsapp' && !page.navHidden).map(page=>page.id)).toEqual(['chat-archive']);
    expect(pages.find(page=>page.id === 'chat-archive')).toMatchObject({ path:'/chats', title:'Chats', contextPicker:'crew' });
    // A page may move (scopes: /bot/scopes -> /settings/bot-profiles), but its original path stays a plain route alias.
    for(const page of original){
      if (page.id === 'platform-messages') {
        // Replies are a tab of the Bot Profile editor; both old pages open it there.
        const aliases = pages.find(candidate => candidate.id === 'scopes')?.routeAliases;
        for (const path of [page.path, '/bots/profile-replies']) expect(aliases).toContainEqual({ path, search: '?scopeTab=replies' });
        continue;
      }
      const replacement = page.id === 'platform-language' ? 'language-packs' : page.id;
      const presented=pages.find(candidate=>candidate.id === replacement);
      expect(presented,page.id).toBeDefined();
      expect([presented?.path,...(presented?.routeAliases ?? []).filter(alias=>!alias.search).map(alias=>alias.path)],page.id).toContain(page.path);
    }
    expect(pages.find(page=>page.id === 'scopes')).toMatchObject({ path:'/bots/units',routeAliases:expect.arrayContaining([{ path:'/settings/bot-profiles' },{ path:'/bot/scopes' }]) });
    for (const child of pages.filter(page => page.navParentId)) {
      expect(child.navHidden).toBe(true);
      const parent = pages.find(page => page.id === child.navParentId);
      expect(parent?.workspace?.id).toBe(child.workspace?.id);
      expect(parent?.navHidden).not.toBe(true);
    }
  });
});
