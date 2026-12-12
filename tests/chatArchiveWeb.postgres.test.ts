import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatArchiveWebService } from '../src/platform/chatArchive/chatArchiveWebService';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { ChatArchiveExportService } from '../src/platform/chatArchive/chatArchiveExportService';
import { ChatArchiveAccessService } from '../src/platform/chatArchive/chatArchiveAccessService';
import { backfillChatArchiveScopeHistory } from '../src/platform/chatArchive/chatArchiveScopeHistory';
import { chatArchiveWebMessagesSchema, chatArchiveWebChatsSchema, chatArchiveWebViewSchema } from '../src/platform/chatArchive/chatArchiveWebContracts';
import { backfillLegacySensitiveMessages, sensitiveProviderMessageId, suppressedArchiveMessageIds } from '../src/platform/chatArchive/sensitiveMessageSuppression';
import { PrismaTopomareMfaWhatsappReceiptStore } from '../src/platform/integrations/topomareMfaWhatsapp/receiptStore';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
const issuer = 'https://id.example/realms/topomare';
const past = new Date('2020-01-01T00:00:00.000Z');
const now = new Date('2040-01-01T00:00:00.000Z');
database('archive scope and read isolation with PostgreSQL', () => {
  let db: PrismaClient;
  const accounts: string[] = [];
  beforeAll(() => { db = new PrismaClient({ datasourceUrl: url! }); });
  afterAll(async () => {
    for (const id of accounts) {
      await db.waChatArchiveScopeLink.deleteMany({ where: { whatsAppAccountId: id } });
      await db.sensitiveMessageSuppression.deleteMany({ where: { runtimeBindingId: id } });
      await db.topomareMfaWhatsappReceipt.deleteMany({ where: { whatsAppAccountId: id } });
      await db.topomareMfaWhatsappRateWindow.deleteMany({ where: { whatsAppAccountId: id } });
      await db.whatsAppAccount.delete({ where: { id } });
    }
    await db.$disconnect();
  });
  async function fixture() {
    const id = `test-${randomUUID()}`; accounts.push(id);
    const identity = await db.waIdentity.create({ data: { wid: `${id}@c.us`, displayName: 'Verified person', aliases: { create: { wid: `${id}@lid` } } } });
    await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: `/unused/${id}` } } } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
    const actor = { issuer, subject: id, topomareUserId: randomUUID() };
    await db.federatedSubjectLink.create({ data: { ...actor, identityId: identity.id, verifiedAt: past } });
    const profile = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'GROUP_BUNDLE', memberCollection: true, name: 'My community', pluginInstances: { create: { pluginId: 'official.chat-archive', enabled: true } } } });
    const memberChatId = `${id}-member@g.us`;
    const archiveChatId = `${id}-archive@g.us`;
    const scope = await db.unit.create({ data: { id: profile.id, whatsAppAccountId: id, kind: 'COMMUNITY', name: profile.name,
      rootChatId: memberChatId, chats: { create: [{ chatId: memberChatId, origin: 'ROOT' }, { chatId: archiveChatId, origin: 'GOVERNOR_DERIVED' }] } } });
    const memberGroup = await db.groupRegistry.create({ data: { runtimeBindingId: id, chatId: memberChatId, displayName: 'Current membership', enrollmentStatus: 'ENROLLED', chatProfiles: { create: { botProfileId: profile.id } } } });
    const membership = await db.identityAccessRecord.create({ data: { runtimeBindingId: id, identityId: identity.id, plane: 'GROUP_MEMBER', sourceKind: 'MANAGED_GROUP_MEMBER', groupId: memberGroup.id, active: true } });
    const group = await db.groupRegistry.create({ data: { runtimeBindingId: id, chatId: archiveChatId, displayName: 'History', enrollmentStatus: 'ENROLLED', chatProfiles: { create: { botProfileId: profile.id } } } });
    const chat = await db.waChat.create({ data: { runtimeBindingId: id, chatId: group.chatId, context: 'GROUP', displayName: 'History', groupId: group.id } });
    const buffers = new Map<string, Buffer>();
    const archive = new ChatArchiveService(db, id, { runtimeBindingId: id, mediaStore: { read: async key => buffers.get(key) ?? null, write: async () => 'unused', delete: async () => {} } });
    const exporter = new ChatArchiveExportService(archive, new ChatArchiveAccessService(db, id, id));
    const service = new ChatArchiveWebService({ allowLegacyV1: true, installationId: 'installation', scopePluginId: 'official.chat-archive', db, archive, exporter, whatsAppAccountId: id, runtimeBindingId: id, issuer, allowedScopeIds: [scope.id], now: () => now });
    const request = (extra: object) => ({ schemaVersion: 1, actor, selection: { scopeId: scope.id }, chatId: chat.id, ...extra });
    async function message(input: { chatId?: string; text: string; timestamp?: Date; waMsgId?: string; reply?: string }) {
      const waMsgId = input.waMsgId ?? randomUUID();
      const stored = await db.waMessage.create({ data: { runtimeBindingId: id, chatId: input.chatId ?? chat.chatId, authorWid: identity.wid, waMsgId, timestamp: input.timestamp ?? past, messageType: 'chat', ...(input.reply ? { reply: { create: { targetWaMsgId: input.reply, targetBodyText: 'UNAUTHORIZED QUOTE SNAPSHOT' } } } : {}) } });
      return db.waMessageSearchDocument.create({ data: { waMessageId: stored.id, runtimeBindingId: id, chatId: input.chatId ?? chat.chatId, authorWid: identity.wid, timestamp: input.timestamp ?? past, messageType: 'chat', bodyText: input.text, searchText: input.text, bodyLength: input.text.length } });
    }
    return { id, actor, identity, scope, membership, group, chat, buffers, archive, service, request, message };
  }

  it('uses central membership while preserving local scope, private ownership and identity boundaries', async () => {
    const f = await fixture();
    const other = await fixture();
    await f.message({ text: 'central grant history' });
    await other.message({ text: 'FOREIGN PRIVATE DATA' });
    await db.identityAccessRecord.update({ where: { id: f.membership.id }, data: { active: false } });
    const authorization = { installationId: 'installation', identityIds: [f.identity.id], scopeIds: [f.scope.id], expiresAt: '2040-01-01T00:05:00Z' };
    const read = (extra: object, grants = authorization) => f.service.read({ schemaVersion: 2, request: f.request(extra), authorization: grants });
    expect(await read({ op: 'messages' })).toMatchObject({ body: { total: 1, items: [{ text: 'central grant history' }] } });
    await expect(read({ op: 'messages', chatId: other.chat.id })).rejects.toMatchObject({ statusCode: 404 });
    await expect(read({ op: 'messages' }, { ...authorization, scopeIds: [other.scope.id] })).rejects.toMatchObject({ statusCode: 404 });
    await expect(read({ op: 'messages' }, { ...authorization, identityIds: [other.identity.id] })).rejects.toMatchObject({ statusCode: 404 });
    await db.federatedSubjectLink.updateMany({ where: { identityId: f.identity.id }, data: { revokedAt: past } });
    await expect(read({ op: 'messages' })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('returns the same employer chat identifiers and visible history from the standby', async () => {
    const employer = await fixture();
    const standby = await fixture();
    await employer.message({ text: 'Authorized employer history' });
    await standby.message({ text: 'Unrelated standby history' });
    const archive = standby.archive;
    const exporter = new ChatArchiveExportService(archive, new ChatArchiveAccessService(db, employer.id, employer.id));
    const service = new ChatArchiveWebService({ db, archive, exporter, installationId: 'installation',
      scopePluginId: 'official.chat-archive', whatsAppAccountId: employer.id, runtimeBindingId: employer.id,
      issuer, allowedScopeIds: [employer.scope.id], now: () => now });
    const authorization = { installationId: 'installation', identityIds: [employer.identity.id],
      scopeIds: [employer.scope.id], expiresAt: '2040-01-01T00:05:00Z' };
    const envelope = { schemaVersion: 2, authorization, request: employer.request({ op: 'messages' }) };
    await expect(service.read(envelope)).resolves.toEqual(await employer.service.read(envelope));
    await expect(service.read({ ...envelope, request: employer.request({ op: 'messages', chatId: standby.chat.id }) }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('reads an authorized sticker from the employer archive through an explicit standby binding', async () => {
    const employer = await fixture();
    const standby = await fixture();
    const source = await employer.message({ text: '' });
    await db.waMessage.update({ where: { id: source.waMessageId }, data: { messageType: 'sticker' } });
    const file = Buffer.from('retained webp bytes');
    standby.buffers.set('employer-sticker', file);
    const media = await db.waMessageMedia.create({ data: {
      runtimeBindingId: employer.id, waMessageId: source.waMessageId,
      filename: 'sticker.webp', mimeType: 'image/webp', storageKey: 'employer-sticker', sizeBytes: file.length
    } });
    await expect(standby.archive.getVisibleStickerDownload(employer.chat.chatId, media.id, now)).resolves.toBeNull();
    const employerArchive = standby.archive.forReadBindings([employer.id]);
    await expect(employerArchive.getVisibleStickerDownload(employer.chat.chatId, media.id, now)).resolves.toMatchObject({ buffer: file });
    await expect(employerArchive.getVisibleStickerDownload(standby.chat.chatId, media.id, now)).resolves.toBeNull();
    await db.waMessageSearchDocument.update({ where: { id: source.id }, data: { redactedAt: past } });
    await expect(employerArchive.getVisibleStickerDownload(employer.chat.chatId, media.id, now)).resolves.toBeNull();
  });

  it('keeps hidden community archives private to freshly synchronized exact members', async () => {
    const f = await fixture();
    await f.message({ text: 'hidden subgroup history' });
    await db.groupRegistry.update({
      where: { id: f.group.id },
      data: { participantSyncStatus: 'success', participantsSyncedAt: now }
    });
    await db.groupCommunityMetadata.create({
      data: {
        groupId: f.group.id,
        linkedParentChatId: `${f.id}-member@g.us`,
        isCommunity: false,
        isCommunityAnnounce: false,
        isHidden: true,
        visibilityObservedAt: now,
        metadataSource: 'whatsmeow.GetGroupInfo',
        metadataKeysJson: ['isHidden', 'linkedParent'],
        observedAt: now
      }
    });

    const durableLink = await db.waChatArchiveScopeLink.findFirstOrThrow({
      where: { runtimeBindingId: f.id, scopeId: f.scope.id, chatId: f.chat.chatId }
    });
    expect(durableLink).toMatchObject({
      linkedParentChatId: `${f.id}-member@g.us`,
      isHidden: true,
      visibilityObservedAt: now
    });

    await expect(f.service.read(f.request({ op: 'messages' }))).rejects.toMatchObject({ statusCode: 404 });
    const { chatId: _chatId, ...chatsRequest } = f.request({ op: 'chats' });
    await expect(f.service.read(chatsRequest)).resolves.toMatchObject({ body: { items: [] } });

    const exactMembership = await db.identityAccessRecord.create({
      data: {
        runtimeBindingId: f.id,
        identityId: f.identity.id,
        plane: 'GROUP_MEMBER',
        sourceKind: 'MANAGED_GROUP_MEMBER',
        groupId: f.group.id,
        active: true
      }
    });
    await expect(f.service.read(f.request({ op: 'messages' }))).resolves.toMatchObject({
      body: { total: 1, items: [{ text: 'hidden subgroup history' }] }
    });

    await db.groupRegistry.update({
      where: { id: f.group.id },
      data: { participantsSyncedAt: past }
    });
    await expect(f.service.read(f.request({ op: 'messages' }))).rejects.toMatchObject({ statusCode: 404 });

    await db.groupRegistry.update({
      where: { id: f.group.id },
      data: { participantsSyncedAt: now }
    });
    await db.identityAccessRecord.update({ where: { id: exactMembership.id }, data: { active: false } });
    await expect(f.service.read(f.request({ op: 'messages' }))).rejects.toMatchObject({ statusCode: 404 });

    await db.groupRegistry.delete({ where: { id: f.group.id } });
    await expect(db.waChatArchiveScopeLink.findUnique({ where: { id: durableLink.id } })).resolves.toMatchObject({
      linkedParentChatId: `${f.id}-member@g.us`,
      isHidden: true
    });
    await expect(f.service.read(f.request({ op: 'messages' }))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('preserves detached/deleted history and filters later ownership before search, counts and export', async () => {
    const f = await fixture();
    await f.message({ text: 'old retained needle' });
    await db.unitChat.delete({ where: { chatId: f.chat.chatId } });
    const link = await db.waChatArchiveScopeLink.findFirstOrThrow({ where: { runtimeBindingId: f.id, scopeId: f.scope.id, chatId: f.chat.chatId } });
    expect(link.validUntil).not.toBeNull();
    await f.message({ text: 'new forbidden needle', timestamp: new Date(link.validUntil!.getTime() + 60_000) });
    await db.groupRegistry.update({ where: { id: f.group.id }, data: { displayName: 'FORBIDDEN LATER NAME' } });
    await db.waChat.update({ where: { id: f.chat.id }, data: { displayName: 'FORBIDDEN LATER NAME' } });
    const { chatId: _chatId, ...chatsRequest } = f.request({ op: 'chats', status: 'retired' });
    const detached = await f.service.read(chatsRequest);
    expect(detached).toMatchObject({ kind: 'json', body: { items: [{ id: f.chat.id, title: 'History', retired: true, messageCount: 1 }] } });
    const laterNameSearch = await f.service.read({ ...chatsRequest, query: 'FORBIDDEN LATER NAME' });
    expect(laterNameSearch).toMatchObject({ kind: 'json', body: { items: [] } });
    await db.groupRegistry.delete({ where: { id: f.group.id } });
    const response = await f.service.read(f.request({ op: 'messages', query: 'needle', pageSize: 1 }));
    if (response.kind !== 'json') throw new Error();
    const page = chatArchiveWebMessagesSchema.parse(response.body);
    expect(page.total).toBe(1); expect(page.items.map(item => item.text)).toEqual(['old retained needle']); expect(page.pageInfo.hasNextPage).toBe(false);
    const chats = await f.service.read(chatsRequest);
    if (chats.kind !== 'json') throw new Error();
    expect(chatArchiveWebChatsSchema.parse(chats.body).items).toMatchObject([{ id: f.chat.id, retired: true, messageCount: 1 }]);
    const exported = await f.service.read(f.request({ op: 'export', format: 'html' }));
    if (exported.kind !== 'binary') throw new Error();
    expect(exported.buffer.toString()).toContain('old retained needle'); expect(exported.buffer.toString()).not.toContain('new forbidden needle'); expect(exported.buffer.toString()).not.toContain('FORBIDDEN LATER NAME');
    const view = await f.service.read(f.request({ op: 'view' }));
    if (view.kind !== 'json') throw new Error();
    const parsedView = chatArchiveWebViewSchema.parse(view.body);
    if (!('html' in parsedView)) throw new Error('Expected full page');
    const html = parsedView.html;
    expect(html).toContain('old retained needle'); expect(html).not.toContain('new forbidden needle'); expect(html).not.toContain('FORBIDDEN LATER NAME');
  });

  it('paginates rich history without duplicating messages and binds cursors to the selection', async () => {
    const f = await fixture();
    for (let index = 0; index < 3; index++) await f.message({ text: `Rich page message ${index}`, timestamp: new Date(past.getTime() + index * 60_000) });
    const first = await f.service.read(f.request({ op: 'view', pageSize: 2 }));
    if (first.kind !== 'json') throw new Error();
    const newest = chatArchiveWebViewSchema.parse(first.body);
    if (!('html' in newest)) throw new Error('Expected full page');
    expect(newest.total).toBe(3); expect(newest.pageInfo.hasNextPage).toBe(true);
    expect(newest.html).toContain('Rich page message 2'); expect(newest.html).toContain('Rich page message 1'); expect(newest.html).not.toContain('Rich page message 0');
    const next = await f.service.read(f.request({ op: 'view', pageSize: 2, cursor: newest.pageInfo.nextCursor }));
    if (next.kind !== 'json') throw new Error();
    const oldest = chatArchiveWebViewSchema.parse(next.body);
    if (!('html' in oldest)) throw new Error('Expected full page');
    expect(oldest.pageInfo.hasNextPage).toBe(false); expect(oldest.html).toContain('Rich page message 0'); expect(oldest.html).not.toContain('Rich page message 1');
    await expect(f.service.read(f.request({ op: 'view', selection: { personal: true }, chatId: f.chat.id, cursor: newest.pageInfo.nextCursor }))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('projects a bounded batch once and excludes expired, hidden and foreign rows before identity work', async () => {
    const f = await fixture();
    const other = await fixture();
    const visible = await f.message({ text: 'Visible batch message' });
    const expired = await f.message({ text: 'EXPIRED BATCH SECRET' });
    const hidden = await f.message({ text: 'HIDDEN BATCH SECRET' });
    await db.waChat.create({ data: { runtimeBindingId: other.id, chatId: f.chat.chatId, context: 'GROUP' } });
    const foreign = await other.message({ chatId: f.chat.chatId, text: 'FOREIGN BATCH SECRET' });
    await db.waMessageSearchDocument.update({ where: { id: expired.id }, data: { expiresAt: past } });
    await db.waMessage.update({ where: { id: hidden.waMessageId }, data: { archiveDisposition: 'technical_hidden' } });
    let queries = 0;
    // Prisma delegates are proxies; use a query extension without mutating the shared client.
    const counted = db.$extends({ query: { waMessageSearchDocument: {
      async findMany({ args, query }) { queries++; return query(args); }
    } } });
    const archive = new ChatArchiveService(counted as unknown as PrismaClient, f.id, { runtimeBindingId: f.id });
    const details = await archive.getMessageDetails({ chatId: f.chat.chatId, searchDocumentIds: [visible.id, expired.id, hidden.id, foreign.id], now });
    expect(details.map(detail => detail.bodyText)).toEqual(['Visible batch message']);
    expect(queries).toBe(1);
    await expect(archive.getMessageDetails({ chatId: f.chat.chatId, searchDocumentIds: Array(101).fill(visible.id) })).rejects.toThrow('at most 100');
  });

  it('seeks in both directions with equal timestamps and excludes later replay from an existing snapshot', async () => {
    const f = await fixture();
    const rows = [];
    for (let index = 0; index < 4; index++) {
      const row = await f.message({ text: `Stable ordering ${index}` });
      rows.push(await db.waMessageSearchDocument.update({ where: { id: row.id }, data: { paginationTimestamp: past, firstArchivedAt: past } }));
    }
    const ids = rows.map(row => row.id).sort();
    for (const order of ['asc', 'desc'] as const) {
      const first = await f.service.read(f.request({ op: 'messages', pageSize: 2, order }));
      if (first.kind !== 'json') throw new Error();
      const page = chatArchiveWebMessagesSchema.parse(first.body);
      const expected = order === 'asc' ? ids : [...ids].reverse();
      expect(page.items.map(item => item.id)).toEqual(expected.slice(0, 2));
      const replay = await f.message({ text: 'Later archive replay' });
      await db.waMessageSearchDocument.update({ where: { id: replay.id }, data: { paginationTimestamp: past, firstArchivedAt: new Date('2041-01-01') } });
      const next = await f.service.read(f.request({ op: 'messages', pageSize: 2, order, cursor: page.pageInfo.nextCursor }));
      if (next.kind !== 'json') throw new Error();
      const nextPage = chatArchiveWebMessagesSchema.parse(next.body);
      expect(nextPage.total).toBe(4);
      expect(nextPage.items.map(item => item.id)).toEqual(expected.slice(2));
      expect(nextPage.pageInfo.hasNextPage).toBe(false);
      await expect(f.service.read(f.request({ op: 'messages', order: order === 'asc' ? 'desc' : 'asc', cursor: page.pageInfo.nextCursor }))).rejects.toMatchObject({ statusCode: 400 });
    }
  });

  it('keeps leave and rejoin intervals separate and never broadens them during audit backfill', async () => {
    const f = await fixture();
    await db.groupRegistry.update({ where: { id: f.group.id }, data: { enrollmentStatus: 'LEFT' } });
    const closed = await db.waChatArchiveScopeLink.findFirstOrThrow({ where: { runtimeBindingId: f.id, chatId: f.chat.chatId } });
    expect(closed.validUntil).not.toBeNull();
    await db.groupRegistry.update({ where: { id: f.group.id }, data: { enrollmentStatus: 'ENROLLED' } });
    const links = await db.waChatArchiveScopeLink.findMany({ where: { runtimeBindingId: f.id, chatId: f.chat.chatId }, orderBy: { createdAt: 'asc' } });
    expect(links).toHaveLength(2); expect(links[1]!.validFrom!.getTime()).toBeGreaterThanOrEqual(closed.validUntil!.getTime());
    await db.auditLog.create({ data: { groupId: f.group.id, action: 'group.unenrolled', targetJson: { chatId: f.chat.chatId, detachedScopeIds: [f.scope.id] } } });
    await backfillChatArchiveScopeHistory({ db, whatsAppAccountId: f.id, runtimeBindingId: f.id });
    expect(await db.waChatArchiveScopeLink.count({ where: { runtimeBindingId: f.id, chatId: f.chat.chatId } })).toBe(2);
  });

  it('lists private histories separately for bots sharing an authorized profile context', async () => {
    const owner = await fixture();
    const peer = await fixture();
    const stranger = await fixture();
    const viewerChatId = `${owner.id}@lid`;
    const peerProfile = await db.botProfile.create({ data: {
      whatsAppAccountId: peer.id, kind: 'GROUP_BUNDLE', name: 'Shared settings'
    } });
    const shared = await db.groupRegistry.create({ data: { runtimeBindingId: peer.id,
      chatId: owner.group.chatId, displayName: 'Shared group', enrollmentStatus: 'ENROLLED',
      chatProfiles: { create: { botProfileId: peerProfile.id } }
    } });
    const membership = await db.identityAccessRecord.create({ data: { runtimeBindingId: peer.id, identityId: owner.identity.id,
      plane: 'GROUP_MEMBER', sourceKind: 'MANAGED_GROUP_MEMBER', groupId: shared.id, active: true } });
    await db.runtimeBinding.update({ where: { id: owner.id }, data: { displayName: 'First bot' } });
    await db.runtimeBinding.update({ where: { id: peer.id }, data: { displayName: 'Second bot' } });
    const chats = await Promise.all([owner, peer, stranger].map(({ id }) =>
      db.waChat.create({ data: { runtimeBindingId: id, chatId: viewerChatId, context: 'PRIVATE' } })));
    const [first, second, unrelated] = chats.map(chat => chat.id);
    await owner.message({ chatId: viewerChatId, text: 'First conversation' });
    await peer.message({ chatId: viewerChatId, text: 'Second conversation' });
    await stranger.message({ chatId: viewerChatId, text: 'Unrelated conversation' });
    const secret = await peer.message({ chatId: viewerChatId, text: 'Suppress this on the peer' });
    const archived = await db.waMessage.findUniqueOrThrow({ where: { id: secret.waMessageId } });
    await db.sensitiveMessageSuppression.create({ data: { runtimeBindingId: peer.id, providerMessageId: archived.waMsgId, purpose: 'fixture' } });

    const selection = { personal: true };
    const catalog = await owner.service.read(requestFor('chats'));
    expect(catalog).toMatchObject({ body: { items: expect.arrayContaining([
      expect.objectContaining({ id: first, title: 'First bot', messageCount: 1 }),
      expect.objectContaining({ id: second, title: 'Second bot', messageCount: 1 }),
    ]) } });
    expect(JSON.stringify(catalog)).not.toContain(unrelated);
    expect(await owner.service.read(requestFor('messages', second))).toMatchObject({ body: { total: 1, items: [{ text: 'Second conversation' }] } });
    await expect(owner.service.read(requestFor('messages', unrelated))).rejects.toMatchObject({ statusCode: 404 });
    await db.identityAccessRecord.update({ where: { id: membership.id }, data: { active: false } });
    await expect(owner.service.read(requestFor('messages', second))).rejects.toMatchObject({ statusCode: 404 });

    function requestFor(op: string, chatId?: string) {
      return { schemaVersion: 1, actor: owner.actor, op, selection, ...(chatId ? { chatId } : {}) };
    }
  });

  it('allows only verified private aliases and denies a substituted private media or quote target', async () => {
    const f = await fixture();
    const own = await db.waChat.create({ data: { runtimeBindingId: f.id, chatId: `${f.id}@lid`, context: 'PRIVATE', displayName: 'My conversation' } });
    const victim = await db.waChat.create({ data: { runtimeBindingId: f.id, chatId: `victim-${f.id}@c.us`, context: 'PRIVATE' } });
    const victimMessage = await f.message({ chatId: victim.chatId, text: 'VICTIM PRIVATE SECRET', waMsgId: `victim-message-${f.id}` });
    await f.message({ chatId: own.chatId, text: 'my own history' });
    const groupMessage = await f.message({ text: 'public reply', reply: `victim-message-${f.id}` });
    const media = await db.waMessageMedia.create({ data: { runtimeBindingId: f.id, waMessageId: victimMessage.waMessageId, filename: 'secret.txt', storageKey: 'secret', sizeBytes: 6 } });
    f.buffers.set('secret', Buffer.from('secret'));
    const personal = await f.service.read(f.request({ op: 'messages', selection: { personal: true }, chatId: own.id }));
    expect(JSON.stringify(personal)).toContain('my own history');
    for (const op of ['messages', 'view', 'message', 'media', 'export']) {
      const request = { op, selection: { personal: true }, chatId: victim.id, ...(op === 'message' ? { messageId: victimMessage.id } : {}), ...(op === 'media' ? { mediaId: media.id } : {}), ...(op === 'export' ? { format: 'html' } : {}) };
      await expect(f.service.read(f.request(request))).rejects.toMatchObject({ statusCode: 404 });
    }
    await expect(f.service.read(f.request({ op: 'media', mediaId: media.id }))).rejects.toMatchObject({ statusCode: 404 });
    const detail = await f.service.read(f.request({ op: 'message', messageId: groupMessage.id }));
    expect(JSON.stringify(detail)).not.toContain('VICTIM'); expect(JSON.stringify(detail)).not.toContain('UNAUTHORIZED'); expect(JSON.stringify(detail)).not.toContain('"reply":');
    await db.federatedSubjectLink.updateMany({ where: { identityId: f.identity.id }, data: { revokedAt: new Date() } });
    await expect(f.service.read(f.request({ op: 'messages', selection: { personal: true }, chatId: own.id }))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('rejects another scope and runtime before returning counts, messages or media', async () => {
    const f = await fixture();
    const other = await fixture();
    await f.message({ text: 'permitted history' });
    const otherMessage = await other.message({ text: 'FOREIGN RUNTIME SECRET' });
    const otherMedia = await db.waMessageMedia.create({ data: { runtimeBindingId: other.id, waMessageId: otherMessage.waMessageId, storageKey: 'foreign', sizeBytes: 7 } });
    const otherScope = await db.botProfile.create({ data: { whatsAppAccountId: f.id, kind: 'GROUP_BUNDLE', name: 'Other scope', pluginInstances: { create: { pluginId: 'official.chat-archive', enabled: true } } } });
    for (const extra of [
      { op: 'chats', selection: { scopeId: otherScope.id } },
      { op: 'messages', chatId: other.chat.id },
      { op: 'view', chatId: other.chat.id },
      { op: 'message', messageId: otherMessage.id },
      { op: 'media', mediaId: otherMedia.id },
      { op: 'export', chatId: other.chat.id, format: 'html' }
    ]) {
      const request = f.request(extra);
      if (extra.op === 'chats') delete (request as { chatId?: string }).chatId;
      await expect(f.service.read(request)).rejects.toMatchObject({ statusCode: 404 });
    }
    const allowed = await f.service.read(f.request({ op: 'messages' }));
    expect(JSON.stringify(allowed)).not.toContain('FOREIGN');
    expect(allowed).toMatchObject({ kind: 'json', body: { total: 1 } });
  });

  it('bounds poll state by the requested end date and the retired scope cutoff', async () => {
    const f = await fixture();
    const pollId = `poll-${f.id}`;
    const row = await f.message({ text: 'Choose', waMsgId: pollId });
    await db.waMessage.update({ where: { id: row.waMessageId }, data: { messageType: 'poll', payloadJson: { version: 1, kind: 'poll', poll: { question: 'Choose', options: [{ id: 'a', name: 'Alpha', ordinal: 1 }], selectableOptionsCount: 1, allowAddOption: false, hideParticipantName: false } } } });
    await db.waObjectStateEvent.create({ data: { runtimeBindingId: f.id, sourceWaMsgId: `vote-${f.id}`, targetWaMessageId: row.waMessageId, targetWaMsgId: pollId, eventKind: 'POLL_VOTE', actorWid: f.identity.wid, payloadJson: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'a' }] }, occurredAt: new Date('2030-01-01T00:00:00Z') } });
    const response = await f.service.read(f.request({ op: 'messages', until: '2025-01-01T00:00:00.000Z' }));
    expect(response).toMatchObject({ kind: 'json', body: { items: [{ objectView: { kind: 'poll', totalVoters: 0 } }] } });
    await db.groupRegistry.update({ where: { id: f.group.id }, data: { enrollmentStatus: 'LEFT' } });
    const retired = await f.service.read(f.request({ op: 'message', messageId: row.id }));
    expect(retired).toMatchObject({ kind: 'json', body: { message: { objectView: { kind: 'poll', totalVoters: 0 } } } });
  });

  it('suppresses OTP contents and quoted copies before search and exports, then revokes current membership', async () => {
    const f = await fixture();
    await f.message({ text: 'visible message' });
    await f.message({ text: '87654321 OTP', waMsgId: 'true_recipient@c.us_3EB0SENSITIVE' });
    await f.message({ text: '87654321 quoted OTP', reply: 'true_recipient@c.us_3EB0SENSITIVE' });
    await db.sensitiveMessageSuppression.create({ data: { runtimeBindingId: f.id, providerMessageId: '3EB0SENSITIVE', purpose: 'registration' } });
    const page = await f.service.read(f.request({ op: 'messages' }));
    expect(JSON.stringify(page)).not.toContain('87654321');
    const found = await f.service.read(f.request({ op: 'messages', query: '87654321' }));
    expect(found).toMatchObject({ kind: 'json', body: { total: 0, items: [] } });
    const document = await f.service.read(f.request({ op: 'export', format: 'html' }));
    if (document.kind !== 'binary') throw new Error();
    expect(document.buffer.toString()).not.toContain('87654321');
    await db.identityAccessRecord.update({ where: { id: f.membership.id }, data: { active: false } });
    await expect(f.service.read(f.request({ op: 'messages' }))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('resolves suppressed rows by provider id segment once instead of pattern-matching every archived message', async () => {
    const f = await fixture();
    await f.message({ text: 'visible message', timestamp: new Date('2021-01-01T00:00:00.000Z') });
    const otp = await f.message({ text: '87654321 OTP', waMsgId: `true_recipient@c.us_3EB0${f.id.slice(-8).toUpperCase()}_participant@lid`, timestamp: new Date('2022-01-01T00:00:00.000Z') });
    const quote = await f.message({ text: '87654321 quoted OTP', reply: `false_recipient@c.us_3EB0${f.id.slice(-8).toUpperCase()}`, timestamp: new Date('2023-01-01T00:00:00.000Z') });
    const outbox = await f.message({ text: 'outbox copy', waMsgId: `archive-outbox:${f.id}`, timestamp: new Date('2024-01-01T00:00:00.000Z') });
    const providerId = `3EB0${f.id.slice(-8).toUpperCase()}`;
    await db.sensitiveMessageSuppression.createMany({ data: [
      { runtimeBindingId: f.id, providerMessageId: providerId, purpose: 'registration' },
      { runtimeBindingId: f.id, providerMessageId: `archive-outbox:${f.id}`, purpose: 'registration' },
      { runtimeBindingId: f.id, providerMessageId: '3EB0UNRELATED', purpose: 'registration' }
    ] });
    const resolved = await suppressedArchiveMessageIds(db, f.id, [providerId, `archive-outbox:${f.id}`, '3EB0UNRELATED']);
    expect(resolved.sort()).toEqual([otp.waMessageId, quote.waMessageId, outbox.waMessageId].sort());
    expect(await suppressedArchiveMessageIds(db, `${f.id}-other`, [providerId])).toEqual([]);
    const chats = await f.service.read(f.request({ op: 'chats', chatId: undefined }));
    expect(chats).toMatchObject({ kind: 'json', body: { items: [{ messageCount: 1, lastMessage: { text: 'visible message' } }] } });
    const page = await f.service.read(f.request({ op: 'messages' }));
    expect(JSON.stringify(page)).not.toContain('87654321');
    expect(JSON.stringify(page)).not.toContain('outbox copy');
  });

  it.each([
    { purpose: 'TOPOMARE_LOGIN_OTP', prefix: 'topomare-login-otp' },
    { purpose: 'TOPOMARE_REGISTRATION_OTP', prefix: 'topomare-registration-otp' }
  ] as const)('backfills exact retained $purpose IDs while retaining ordinary numeric text', async ({ purpose, prefix }) => {
    const f = await fixture();
    const chatId = `351${(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 10)}`) % 1_000_000_000_000n).toString().padStart(12, '0')}@c.us`;
    await db.waIdentity.update({ where: { id: f.identity.id }, data: { aliases: { create: { wid: chatId } } } });
    const own = await db.waChat.create({ data: { runtimeBindingId: f.id, chatId, context: 'PRIVATE', displayName: 'My conversation' } });
    const challengeHmac = 'a'.repeat(64);
    const receipts = new PrismaTopomareMfaWhatsappReceiptStore(db, () => past);
    const delivery = { whatsAppAccountId: f.id, purpose, fingerprintKeyNamespace: 'wabp-topomare-mfa-hmac-v1', fingerprintKeyId: 'd'.repeat(64), challengeHmac, recipientHmac: 'b'.repeat(64), payloadHmac: 'c'.repeat(64), accountRateHmac: 'e'.repeat(64), recipientLimit: 3, accountLimit: 10, rateWindowMs: 60_000 };
    const claim = await receipts.claim(delivery);
    expect(claim.status).toBe('CLAIMED');
    if (claim.status !== 'CLAIMED') throw new Error('OTP delivery was not claimed');
    await receipts.complete({ whatsAppAccountId: f.id, purpose, challengeHmac, payloadHmac: delivery.payloadHmac, claimToken: claim.claimToken, providerReceiptHmac: 'f'.repeat(64), providerAcceptedAt: past });
    expect(await receipts.claim(delivery)).toEqual({ status: 'SENT' });
    const providerId = sensitiveProviderMessageId(chatId, `${prefix}:v2:${challengeHmac}`);
    const serializedId = `true_${chatId}_${providerId}`;
    await f.message({ chatId, text: '12345678 historical login code', waMsgId: serializedId });
    await f.message({ chatId, text: 'Ordinary reference 87654321' });
    await f.message({ text: '12345678 quoted copy', reply: serializedId });
    const recovery = await backfillLegacySensitiveMessages({ db, whatsAppAccountId: f.id, runtimeBindingId: f.id, candidateChatIds: [chatId], observedMessageIds: [serializedId] });
    expect(recovery).toMatchObject({ receiptCount: 1, registeredProviderIds: 2, unresolvedReceiptCount: 0 });
    const personal = f.request({ op: 'messages', selection: { personal: true }, chatId: own.id });
    const response = await f.service.read(personal);
    expect(response).toMatchObject({ kind: 'json', body: { total: 1, items: [{ text: 'Ordinary reference 87654321' }] } });
    const group = await f.service.read(f.request({ op: 'messages' }));
    expect(group).toMatchObject({ kind: 'json', body: { total: 0, items: [] } });
    const exported = await f.service.read({ ...personal, op: 'export', format: 'html' });
    if (exported.kind !== 'binary') throw new Error();
    expect(exported.buffer.toString()).toContain('87654321');
    expect(exported.buffer.toString()).not.toContain('12345678');
  });
});
