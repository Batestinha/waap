import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveMemberReader, type MemberReader } from '../src/platform/chatArchive/archiveMemberReader';
import { ChatArchiveWebService } from '../src/platform/chatArchive/chatArchiveWebService';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { ChatArchiveExportService } from '../src/platform/chatArchive/chatArchiveExportService';
import { archiveSendQuoteResolver } from '../src/platform/chatArchive/archiveSendQuote';
import { ChatArchiveAccessService } from '../src/platform/chatArchive/chatArchiveAccessService';
import { backfillChatArchiveScopeHistory } from '../src/platform/chatArchive/chatArchiveScopeHistory';
import { chatArchiveWebMessagesSchema, chatArchiveWebChatsSchema, chatArchiveWebViewSchema } from '../src/platform/chatArchive/chatArchiveWebContracts';
import { backfillLegacySensitiveMessages, sensitiveProviderMessageId, suppressedArchiveMessageIds } from '../src/platform/chatArchive/sensitiveMessageSuppression';
import { PrismaTopomareMfaWhatsappReceiptStore } from '../src/platform/integrations/topomareMfaWhatsapp/receiptStore';
import { UnitResolver } from '../src/platform/governance/units/unitResolver';
import { HOST_CONTRACTS } from '../src/platform/pluginRuntime/hostContracts';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
const issuer = 'https://id.example/realms/topomare';
const past = new Date('2020-01-01T00:00:00.000Z');
const now = new Date('2040-01-01T00:00:00.000Z');
const archiveProvider = {
  pluginId: 'official.chat-archive',
  hostContracts: [{ contract: HOST_CONTRACTS.chatArchiveAccess, serviceId: 'archive-access' }]
};
database('archive scope and read isolation with PostgreSQL', () => {
  let db: PrismaClient;
  const accounts: string[] = [];
  beforeAll(() => { db = new PrismaClient({ datasourceUrl: url! }); });
  afterAll(async () => {
    for (const id of accounts) {
      await db.waChatArchiveUnitLink.deleteMany({ where: { whatsAppAccountId: id } });
      await db.sensitiveMessageSuppression.deleteMany({ where: { runtimeBindingId: id } });
      await db.topomareMfaWhatsappReceipt.deleteMany({ where: { whatsAppAccountId: id } });
      await db.topomareMfaWhatsappRateWindow.deleteMany({ where: { whatsAppAccountId: id } });
      await db.waMessage.deleteMany({ where: { runtimeBindingId: id } });
      await db.unitAuthority.deleteMany({ where: { solo: { whatsAppAccountId: id } } });
      await db.bot.deleteMany({ where: { whatsAppAccountId: id } });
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
    const profile = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'GROUP_BUNDLE', memberCollection: true, name: 'My community', pluginInstances: { create: { pluginId: archiveProvider.pluginId, enabled: true } } } });
    const memberChatId = `${id}-member@g.us`;
    const archiveChatId = `${id}-archive@g.us`;
    const scope = await db.unit.create({ data: { id: profile.id, whatsAppAccountId: id, kind: 'COMMUNITY', name: profile.name,
      rootChatId: memberChatId, chats: { create: [{ chatId: memberChatId, origin: 'ROOT' }, { chatId: archiveChatId, origin: 'GOVERNOR_DERIVED' }] } } });
    const bot = await db.bot.create({ data: { name: id, whatsAppAccountId: id } });
    await db.unitProfile.create({ data: { unitId: scope.id, profileId: profile.id } });
    await db.unitAuthority.create({ data: { unitId: scope.id, soloBotId: bot.id, defaultProfileId: profile.id } });
    // The member reader checks freshness against the wall clock.
    const memberGroup = await db.groupRegistry.create({ data: {
      runtimeBindingId: id, chatId: memberChatId, displayName: 'Current membership', enrollmentStatus: 'ENROLLED',
      participantSyncStatus: 'success', participantsSyncedAt: new Date()
    } });
    const membership = await db.identityAccessRecord.create({ data: { runtimeBindingId: id, identityId: identity.id, plane: 'GROUP_MEMBER', sourceKind: 'MANAGED_GROUP_MEMBER', groupId: memberGroup.id, active: true } });
    const group = await db.groupRegistry.create({ data: { runtimeBindingId: id, chatId: archiveChatId, displayName: 'History', enrollmentStatus: 'ENROLLED' } });
    await db.groupCommunityMetadata.create({ data: {
      groupId: group.id, isHidden: false, visibilityObservedAt: new Date(),
      metadataSource: 'whatsmeow.GetGroupInfo', metadataKeysJson: ['isHidden']
    } });
    const chat = await db.waChat.create({ data: { runtimeBindingId: id, chatId: group.chatId, context: 'GROUP', displayName: 'History', groupId: group.id } });
    const buffers = new Map<string, Buffer>();
    const archive = new ChatArchiveService(db, id, { runtimeBindingId: id, mediaStore: { read: async key => buffers.get(key) ?? null, write: async () => 'unused', delete: async () => {} } });
    const units = new UnitResolver(db, id);
    const memberReader = archiveMemberReader(db, id, [archiveProvider], async (pluginId, unitId) => {
      const botProfileId = await units.profileForUnit(unitId);
      if (!botProfileId) return false;
      const instance = await db.pluginInstance.findUnique({ where: { pluginId_botProfileId: { pluginId, botProfileId } } });
      return instance?.enabled === true;
    }, async (_pluginId, _serviceId, _unitId, groups) => ({
      // This fixture's plugin shares observed visible history with current unit members.
      chatIds: groups.filter(group => group.member || group.hidden === false).map(group => group.chatId)
    }));
    function createService({ source = archive, externalAccess = true, readMembers = memberReader }: {
      source?: ChatArchiveService; externalAccess?: boolean; readMembers?: MemberReader;
    } = {}) {
      const access = new ChatArchiveAccessService(db, id, id, undefined, undefined, readMembers);
      const exporter = new ChatArchiveExportService(source, access);
      return new ChatArchiveWebService({
        db, archive: source, exporter, whatsAppAccountId: id, runtimeBindingId: id, issuer,
        allowLegacyV1: true, installationId: 'installation', scopePluginId: archiveProvider.pluginId,
        allowedUnitIds: [scope.id], now: () => now, memberReader: readMembers,
        externalAccess: async unitId => externalAccess && unitId === scope.id
      });
    }
    const service = createService();
    const request = (extra: object) => ({ schemaVersion: 1, actor, selection: { unitId: scope.id }, chatId: chat.id, ...extra });
    async function message(input: { chatId?: string; text: string; timestamp?: Date; waMsgId?: string; reply?: string; fromMe?: boolean }) {
      const waMsgId = input.waMsgId ?? randomUUID();
      const stored = await db.waMessage.create({ data: { runtimeBindingId: id, chatId: input.chatId ?? chat.chatId, authorWid: identity.wid, waMsgId, fromMe: input.fromMe ?? false, timestamp: input.timestamp ?? past, messageType: 'chat', ...(input.reply ? { reply: { create: { targetWaMsgId: input.reply, targetBodyText: 'UNAUTHORIZED QUOTE SNAPSHOT' } } } : {}) } });
      return db.waMessageSearchDocument.create({ data: { waMessageId: stored.id, runtimeBindingId: id, chatId: input.chatId ?? chat.chatId, authorWid: identity.wid, fromMe: input.fromMe ?? false, timestamp: input.timestamp ?? past, messageType: 'chat', bodyText: input.text, searchText: input.text, bodyLength: input.text.length } });
    }
    return { id, bot, actor, identity, scope, membership, group, chat, buffers, archive, service, createService, request, message };
  }

  it('shows a hidden album quote only on its first visible linked item', async () => {
    const f = await fixture();
    const chatId = f.chat.chatId;
    const original = await f.message({ waMsgId: 'original', text: 'Original album quote' });
    const albumAt = new Date('2020-06-05T00:00:00Z');
    await db.waMessage.create({ data: {
      runtimeBindingId: f.id, chatId, waMsgId: `false_${chatId}_album-parent_${f.identity.wid}`,
      timestamp: albumAt, messageType: 'album', archiveDisposition: 'technical_hidden',
      reply: { create: { targetWaMsgId: 'original', targetBodyText: 'UNAUTHORIZED QUOTE SNAPSHOT' } }
    } });
    const item = async (label: string, index?: number) => {
      const waMsgId = `false_${chatId}_${label}_${f.identity.wid}`;
      const document = await f.message({ waMsgId, timestamp: albumAt, text: label });
      await db.waMessage.update({ where: { id: document.waMessageId }, data: {
        messageType: 'image', hasMedia: true, archiveViewOnce: false,
        ...(index === undefined ? {} : { albumParentStanzaId: 'album-parent', albumItemIndex: index })
      } });
      await db.waMessageSearchDocument.update({ where: { id: document.id }, data: { paginationTimestamp: albumAt, messageType: 'image' } });
      return { id: document.id, waMsgId };
    };
    const unlinked = await item('unlinked-photo');
    const second = await item('second-photo', 1);
    const first = await item('first-photo', 0);
    const read = async (query?: string) => {
      const result = await f.service.read(f.request({ op: 'messages', ...(query ? { query } : {}) }));
      return chatArchiveWebMessagesSchema.parse((result as { body: unknown }).body);
    };
    const replies = async () => (await read()).items.flatMap(row => row.reply ? [{ item: row.id, target: row.reply.messageId }] : []);
    expect((await read()).total).toBe(4);
    expect(await replies()).toEqual([{ item: first.id, target: original.id }]);
    expect((await read('second-photo')).items[0]?.reply).toBeUndefined();
    expect((await read('unlinked-photo')).items[0]).toMatchObject({ id: unlinked.id });
    await expect(f.archive.listMessages({ chatId, now, excludeHidden: true })).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ searchDocumentId: first.id,
        replyTo: expect.objectContaining({ messageId: 'original' }) })])
    );
    await expect(archiveSendQuoteResolver(db, f.id)(second.waMsgId)).resolves.toMatchObject({
      quoteSnapshot: { messageId: second.waMsgId, messageType: 'image' }
    });

    const document = await f.service.read(f.request({ op: 'export', format: 'html' }));
    if (document.kind !== 'binary') throw new Error('Expected an archive export.');
    const text = document.buffer.toString();
    expect(text.match(/class="quote-text">Original album quote<\/div>/g)).toHaveLength(1);
    expect(text).not.toContain('UNAUTHORIZED QUOTE SNAPSHOT');

    await db.waMessage.create({ data: {
      runtimeBindingId: f.id, chatId, waMsgId: 'album-item-deletion', timestamp: albumAt,
      messageType: 'message_deleted', reply: { create: { targetWaMsgId: first.waMsgId } }
    } });
    expect(await replies()).toEqual([{ item: second.id, target: original.id }]);
    await db.waMessageSearchDocument.update({ where: { id: original.id }, data: { redactedAt: now } });
    expect(await replies()).toEqual([]);
  });

  it('paginates, searches and exports one authorized copy of a group message across overlapping bindings', async () => {
    const serving = await fixture();
    const observer = await fixture();
    const chatId = serving.chat.chatId;
    await db.waChat.create({ data: {
      runtimeBindingId: observer.id, chatId, context: 'GROUP', displayName: 'Earlier copy'
    } });
    // The serving window comes from the scope's existing archive-link trigger.
    await db.waChatArchiveUnitLink.create({ data: {
      whatsAppAccountId: observer.id, runtimeBindingId: observer.id, chatId, unitId: serving.scope.id,
      provenance: 'fixture', evidenceKey: `overlap:${observer.id}`
    } });
    const shared = 'DUPLICATE-STANZA';
    const at = new Date('2020-06-05T00:00:00Z');
    const preferred = await serving.message({ waMsgId: shared, timestamp: at, text: 'Recorded by serving bot' });
    const duplicate = await observer.message({ chatId, waMsgId: shared, timestamp: at, text: 'Recorded by observer' });
    await db.waMessageSearchDocument.update({ where: { id: duplicate.id }, data: { firstArchivedAt: new Date('2021-01-01') } });
    await db.waMessageSearchDocument.update({ where: { id: preferred.id }, data: { firstArchivedAt: new Date('2022-01-01') } });
    for (const [binding, document, filename] of [[serving, preferred, 'serving.jpg'], [observer, duplicate, 'observer.jpg']] as const) {
      await db.waMessage.update({ where: { id: document.waMessageId }, data: { hasMedia: true } });
      await db.waMessageMedia.create({ data: {
        waMessageId: document.waMessageId, runtimeBindingId: binding.id, filename, mimeType: 'image/jpeg'
      } });
      const source = await db.waMessage.create({ data: {
        runtimeBindingId: binding.id, chatId, waMsgId: 'REACTION-STANZA', timestamp: at, messageType: 'reaction'
      } });
      await db.waMessageReaction.create({ data: {
        runtimeBindingId: binding.id, sourceWaMessageId: source.id, targetWaMsgId: shared,
        reactorWid: binding === serving ? serving.identity.wid : `${serving.id}@lid`, emoji: '👍', reactedAt: at
      } });
    }
    const older = await observer.message({ chatId, fromMe: true, text: 'Observer-only earlier message' });
    const latest = await serving.message({ timestamp: new Date('2020-06-06'), fromMe: true, text: 'Latest reply', reply: shared });
    for (const row of [preferred, duplicate, older, latest]) {
      await db.waMessageSearchDocument.update({ where: { id: row.id }, data: { paginationTimestamp: row.timestamp } });
    }
    const read = (input: object) => serving.service.read(serving.request(input));

    await expect(read({ op: 'chats' })).resolves.toMatchObject({ body: { items: [
      { id: serving.chat.id, messageCount: 3, lastMessage: { text: 'Latest reply' } }
    ] } });
    await expect(read({ op: 'chats', query: 'Recorded' })).resolves.toMatchObject({ body: { items: [
      { id: serving.chat.id, messageCount: 1 }
    ] } });
    await expect(read({ op: 'messages', query: 'Recorded' })).resolves.toMatchObject({ body: { total: 1, items: [
      { id: preferred.id, text: 'Recorded by serving bot' }
    ] } });
    const head = await read({ op: 'messages', pageSize: 1 });
    expect(head).toMatchObject({ body: { total: 3, items: [{ id: latest.id, reply: { messageId: preferred.id, text: 'Recorded by serving bot' } }] } });
    const headPage = chatArchiveWebMessagesSchema.parse((head as { body: unknown }).body);
    const earlier = await read({ op: 'messages', pageSize: 1, cursor: headPage.pageInfo.nextCursor });
    const secondPage = chatArchiveWebMessagesSchema.parse((earlier as { body: unknown }).body);
    expect(secondPage.items.map(item => item.id)).toEqual([preferred.id]);
    await expect(read({ op: 'messages', pageSize: 1, cursor: secondPage.pageInfo.nextCursor })).resolves
      .toMatchObject({ body: { total: 3, items: [{ id: older.id }], pageInfo: { hasNextPage: false } } });
    await expect(read({ op: 'messages', pageSize: 1, cursor: secondPage.pageInfo.previousCursor })).resolves
      .toMatchObject({ body: { total: 3, items: [{ id: latest.id }] } });
    await expect(read({ op: 'locate-message', messageId: duplicate.id, pageSize: 1 })).resolves
      .toMatchObject({ body: { messageId: preferred.id, page: 2 } });
    await expect(read({ op: 'locate-page', section: 'messages', page: 4, pageSize: 1 })).resolves
      .toMatchObject({ body: { page: 3, pageCount: 3 } });
    await expect(read({ op: 'locate-page', section: 'media', page: 2, pageSize: 1 })).resolves
      .toMatchObject({ body: { page: 1, pageCount: 1 } });
    await expect(read({ op: 'message', messageId: duplicate.id })).resolves
      .toMatchObject({ body: { message: { id: preferred.id, text: 'Recorded by serving bot' } } });

    const history = await read({ op: 'view', presentation: 'embedded', deferredMedia: true, includeMediaTotal: true });
    const transcript = chatArchiveWebViewSchema.parse((history as { body: unknown }).body);
    if (!('html' in transcript)) throw new Error('Expected a rendered transcript.');
    expect(transcript).toMatchObject({ total: 3, mediaTotal: 1 });
    expect(transcript.html).toContain('message-row outgoing');
    expect(transcript.html.match(/data-archive-copy-text="Recorded by serving bot"/g)).toHaveLength(1);
    for (const text of ['Observer-only earlier message', 'Latest reply']) {
      expect(transcript.html.match(new RegExp(`data-archive-copy-text="${text}"`, 'g'))).toHaveLength(1);
    }
    expect(transcript.html.match(/class="reaction-event-lead"/g)).toHaveLength(1);
    expect(transcript.html.match(/class="reaction"/g)).toHaveLength(1);
    expect(transcript.html).not.toContain('Recorded by observer');
    const media = await read({ op: 'media-view', presentation: 'embedded' });
    expect(media).toMatchObject({ body: { total: 1, html: expect.stringContaining('serving.jpg') } });
    const document = await read({ op: 'export', format: 'html' });
    expect(document.kind).toBe('binary');
    if (document.kind !== 'binary') throw new Error('Expected an HTML export.');
    expect(document.buffer.toString()).not.toContain('Recorded by observer');
    expect(document.buffer.toString()).toContain('Recorded by serving bot');
    expect(await db.waMessage.count({ where: { chatId, waMsgId: shared } })).toBe(2);

    const laterObserver = await fixture();
    await db.waChat.create({ data: {
      runtimeBindingId: laterObserver.id, chatId, context: 'GROUP', displayName: 'Later copy'
    } });
    await db.waChatArchiveUnitLink.create({ data: {
      whatsAppAccountId: laterObserver.id, runtimeBindingId: laterObserver.id, chatId, unitId: serving.scope.id,
      provenance: 'fixture', evidenceKey: `overlap:${laterObserver.id}`
    } });
    const laterCopy = await laterObserver.message({ chatId, waMsgId: shared, timestamp: at, text: 'Recorded by later observer' });
    await db.waMessageSearchDocument.update({ where: { id: laterCopy.id }, data: { firstArchivedAt: new Date('2021-02-01') } });
    const oldSnapshot = await read({ op: 'view', snapshot: '2021-07-01T00:00:00.000Z' });
    expect(oldSnapshot).toMatchObject({ body: { total: 1, html: expect.stringContaining('Recorded by observer') } });

    // A suppression on one binding must also cover the observer's copy and its quotes.
    const sensitiveId = `false_${chatId}_SUPPRESSEDSTANZA`;
    await observer.message({ chatId, waMsgId: sensitiveId, text: 'Rare suppression marker' });
    await observer.message({ chatId, reply: sensitiveId, text: 'Rare suppression marker in quote' });
    await db.sensitiveMessageSuppression.create({ data: {
      runtimeBindingId: serving.id, providerMessageId: 'SUPPRESSEDSTANZA', purpose: 'fixture'
    } });
    await expect(read({ op: 'messages', query: 'Rare suppression marker' })).resolves
      .toMatchObject({ body: { total: 0, items: [] } });

    // The sending bot's copy wins even when the serving bot recorded the same stanza first.
    const stanza = '3EB0E84936535CF1209575';
    const participant = '219606660714619@lid';
    const outgoingId = `true_${chatId}_${stanza}_${participant}`;
    const incomingId = `false_${chatId}_${stanza}_${participant}`;
    const botSentAt = new Date('2020-06-07T00:00:00Z');
    const incoming = await serving.message({ waMsgId: incomingId, timestamp: botSentAt, text: 'Observed bot send' });
    await db.waIdentity.update({ where: { id: observer.identity.id }, data: { displayName: 'Sending bot' } });
    const outgoing = await observer.message({ chatId, waMsgId: outgoingId, fromMe: true, timestamp: botSentAt, text: 'Original bot send' });
    const variant = await laterObserver.message({
      chatId, waMsgId: `false_${chatId}_${stanza}_219606660714619:75@lid`, timestamp: botSentAt, text: 'Device alias copy'
    });
    const reply = await serving.message({ text: 'Reply to bot send', reply: incomingId });
    const reactionAt = new Date('2020-06-08T00:00:00Z');
    const reaction = await db.waMessage.create({ data: {
      runtimeBindingId: serving.id, chatId, waMsgId: `true_${chatId}_BOTREACTION_${participant}`,
      timestamp: reactionAt, messageType: 'reaction'
    } });
    await db.waMessageReaction.create({ data: {
      runtimeBindingId: serving.id, sourceWaMessageId: reaction.id, targetWaMsgId: incomingId,
      reactorWid: serving.identity.wid, emoji: '💚', reactedAt: reactionAt
    } });

    // The member archive renders from the signed-in viewer's perspective (0d6331ca8).
    await expect(read({ op: 'messages' })).resolves.toMatchObject({ body: { total: 5, items: expect.arrayContaining([
      { id: reply.id, reply: expect.objectContaining({ messageId: outgoing.id, text: 'Original bot send' }) },
      { id: outgoing.id, fromMe: false, author: { name: 'Sending bot' }, text: 'Original bot send' },
      { id: older.id, fromMe: false }, { id: latest.id, fromMe: true }
    ].map(fields => expect.objectContaining(fields))) } });
    for (const id of [incoming.id, variant.id]) {
      await expect(read({ op: 'locate-message', messageId: id })).resolves.toMatchObject({ body: { messageId: outgoing.id } });
    }
    await expect(read({ op: 'messages', query: 'bot send' })).resolves.toMatchObject({ body: { total: 2 } });
    const update = await read({ op: 'view', presentation: 'embedded', deferredMedia: true, since: reactionAt.toISOString(),
      until: '2020-06-09T00:00:00Z', includeTimelineEvents: true });
    const updatedTranscript = chatArchiveWebViewSchema.parse((update as { body: unknown }).body);
    if (!('html' in updatedTranscript)) throw new Error('Expected the refreshed transcript.');
    expect(updatedTranscript.total).toBe(1);
    expect(updatedTranscript.html.match(/class="reaction-event-lead"/g)).toHaveLength(1);
    expect(updatedTranscript.html).toContain(`data-archive-reaction-target="${outgoing.id}"`);
    const sendMarkup = updatedTranscript.html.split('data-archive-copy-text="Original bot send"')[1];
    expect(sendMarkup?.split('</article>')[0]).toContain('message-row incoming');

    // A removal leaves no reaction to draw, but an open transcript must still replace the message.
    const removedAt = new Date('2020-06-08T01:00:00Z');
    const change = (data: { emoji: string; removed: boolean; reactedAt: Date }) => db.waMessageReaction.updateMany({
      where: { sourceWaMessageId: reaction.id }, data });
    await change({ emoji: '', removed: true, reactedAt: removedAt });
    const removal = chatArchiveWebViewSchema.parse((await read({ op: 'view', presentation: 'embedded', deferredMedia: true,
      since: removedAt.toISOString(), until: '2020-06-09T00:00:00Z', includeTimelineEvents: true }) as { body: unknown }).body);
    if (!('html' in removal)) throw new Error('Expected the transcript without the reaction.');
    expect(removal.html).toContain(`data-archive-message-id="${outgoing.id}"`);
    expect(removal.html).toContain('data-archive-reaction-sync="1"');
    expect(removal.html).not.toContain('class="reaction"');
    expect(removal.html).not.toContain('class="reaction-event-lead"');
    await change({ emoji: '💚', removed: false, reactedAt: reactionAt });

    await db.waMessage.create({ data: {
      runtimeBindingId: observer.id, chatId, waMsgId: 'DELETION-STANZA', timestamp: reactionAt, messageType: 'message_deleted',
      reply: { create: { targetWaMsgId: outgoingId } }
    } });
    const afterDeletion = await read({ op: 'messages', query: 'Reply to bot send' });
    const deletionPage = chatArchiveWebMessagesSchema.parse((afterDeletion as { body: unknown }).body);
    expect(deletionPage.items).toHaveLength(1);
    expect(deletionPage.items[0]?.reply).toBeUndefined();
  });

  it('resolves a live reply before since but inside the member access window', async () => {
    const f = await fixture();
    const validFrom = new Date('2039-01-02T00:00:00Z');
    await db.waChatArchiveUnitLink.updateMany({ where: { unitId: f.scope.id, chatId: f.chat.chatId }, data: { validFrom } });
    await f.message({ waMsgId: 'allowed-original', timestamp: validFrom, text: 'Original inside access' });
    await f.message({ waMsgId: 'denied-original', timestamp: new Date('2039-01-01'), text: 'Original outside access' });
    const since = new Date('2039-01-03T00:00:00Z');
    const allowed = await f.message({ timestamp: since, text: 'Reply to allowed original', reply: 'allowed-original' });
    const denied = await f.message({ timestamp: since, text: 'Reply to denied original', reply: 'denied-original' });
    await db.waMessageSearchDocument.updateMany({ where: { id: { in: [allowed.id, denied.id] } }, data: { firstArchivedAt: since } });
    const response = await f.service.read(f.request({ op: 'view', presentation: 'embedded', deferredMedia: true,
      since: since.toISOString(), includeTimelineEvents: true }));
    const body = chatArchiveWebViewSchema.parse((response as { body: unknown }).body);
    if (!('html' in body)) throw new Error('Expected the live transcript.');
    expect(body.html).toContain('Original inside access');
    expect(body.html).not.toContain('Original outside access');
    expect(body.html).not.toContain('UNAUTHORIZED QUOTE SNAPSHOT');
  });

  it('detects a photo resolving behind the member head and keeps historic imports out of the delta', async () => {
    const f = await fixture();
    const photoAt = new Date('2039-01-01T10:00:00Z');
    const headAt = new Date('2039-01-01T10:00:01Z');
    const photo = await f.message({ timestamp: photoAt, text: '' });
    const head = await f.message({ timestamp: headAt, text: 'Newer head' });
    const history = await f.message({ timestamp: new Date('2039-01-01T09:00:00Z'), text: 'Old repair' });
    await db.waMessage.update({ where: { id: photo.waMessageId }, data: { messageType: 'media' } });
    for (const document of [head, photo, history]) {
      await db.waMessageSearchDocument.update({ where: { id: document.id },
        data: { paginationTimestamp: document.timestamp, firstArchivedAt: headAt, storedAt: headAt } });
    }
    const poll = async () => {
      const response = await f.service.read(f.request({ op: 'messages', order: 'desc', pageSize: 1 }));
      return chatArchiveWebMessagesSchema.parse((response as { body: unknown }).body);
    };
    const pending = await poll();
    await db.waMessage.update({ where: { id: photo.waMessageId }, data: { messageType: 'image', hasMedia: true } });
    await db.waMessageSearchDocument.update({ where: { id: photo.id },
      data: { messageType: 'image', storedAt: new Date('2039-01-01T10:00:02Z') } });
    const ready = await poll();
    expect(pending.items[0]?.id).toBe(head.id);
    expect(ready.items[0]?.id).toBe(head.id);
    expect(ready.activity?.key).not.toBe(pending.activity?.key);
    expect((await poll()).activity).toEqual(ready.activity);

    const response = await f.service.read(f.request({ op: 'view', order: 'asc', presentation: 'embedded',
      since: headAt.toISOString(), includeTimelineEvents: true, deferredMedia: true }));
    const body = chatArchiveWebViewSchema.parse((response as { body: unknown }).body);
    if (!('html' in body)) throw new Error('Expected the live transcript.');
    expect(body.html).toContain(`data-archive-message-id="${photo.id}"`);
    expect(body.html).toContain('data-archive-live-target="arrival"');
    expect(body.html).not.toContain('Old repair');
  });

  it('requires local chat membership evidence for centrally authorized reads and preserves identity and scope boundaries', async () => {
    const f = await fixture();
    const other = await fixture();
    await f.message({ text: 'central grant history' });
    await other.message({ text: 'FOREIGN PRIVATE DATA' });
    const authorization = { installationId: 'installation', identityIds: [f.identity.id], unitIds: [f.scope.id], expiresAt: '2040-01-01T00:05:00Z' };
    const read = (extra: object, grants = authorization) => f.service.read({ schemaVersion: 2, request: f.request(extra), authorization: grants });
    expect(await read({ op: 'messages' })).toMatchObject({ body: { total: 1, items: [{ text: 'central grant history' }] } });
    await expect(read({ op: 'messages', chatId: other.chat.id })).rejects.toMatchObject({ statusCode: 404 });
    await expect(read({ op: 'messages' }, { ...authorization, unitIds: [other.scope.id] })).rejects.toMatchObject({ statusCode: 404 });
    await expect(read({ op: 'messages' }, { ...authorization, identityIds: [other.identity.id] })).rejects.toMatchObject({ statusCode: 404 });
    // Centrally granted units still require the local member reader to open chats (ce9de9702).
    await db.identityAccessRecord.update({ where: { id: f.membership.id }, data: { active: false } });
    await expect(read({ op: 'messages' })).rejects.toMatchObject({ statusCode: 404 });
    await db.identityAccessRecord.update({ where: { id: f.membership.id }, data: { active: true } });
    await db.federatedSubjectLink.updateMany({ where: { identityId: f.identity.id }, data: { revokedAt: past } });
    await expect(read({ op: 'messages' })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('requires both external access and a readable chat to open group history', async () => {
    const f = await fixture();
    await f.message({ text: 'History behind both access checks' });
    const chats = f.request({ op: 'chats', chatId: undefined });
    const messages = f.request({ op: 'messages' });
    await expect(f.service.read(messages)).resolves.toMatchObject({ body: { total: 1 } });

    const externalAccessOff = f.createService({ externalAccess: false });
    await expect(externalAccessOff.read({ schemaVersion: 1, actor: f.actor, op: 'catalog' }))
      .resolves.toMatchObject({ body: { units: [], personal: { available: false } } });
    await expect(externalAccessOff.read(chats)).rejects.toMatchObject({ statusCode: 404 });
    await expect(externalAccessOff.read(messages)).rejects.toMatchObject({ statusCode: 404 });

    const noReadableChats = f.createService({ readMembers: async () => new Set<string>() });
    await expect(noReadableChats.read(chats)).resolves.toMatchObject({ body: { items: [] } });
    await expect(noReadableChats.read(messages)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('returns the same employer chat identifiers and visible history from the standby', async () => {
    const employer = await fixture();
    const standby = await fixture();
    await employer.message({ text: 'Authorized employer history' });
    await standby.message({ text: 'Unrelated standby history' });
    const service = employer.createService({ source: standby.archive });
    const authorization = { installationId: 'installation', identityIds: [employer.identity.id],
      unitIds: [employer.scope.id], expiresAt: '2040-01-01T00:05:00Z' };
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
      data: { participantSyncStatus: 'success', participantsSyncedAt: new Date() }
    });
    await db.groupCommunityMetadata.update({
      where: { groupId: f.group.id },
      data: {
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

    const durableLink = await db.waChatArchiveUnitLink.findFirstOrThrow({
      where: { runtimeBindingId: f.id, unitId: f.scope.id, chatId: f.chat.chatId }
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
      data: { participantsSyncedAt: new Date() }
    });
    await db.identityAccessRecord.update({ where: { id: exactMembership.id }, data: { active: false } });
    await expect(f.service.read(f.request({ op: 'messages' }))).rejects.toMatchObject({ statusCode: 404 });

    await db.groupRegistry.delete({ where: { id: f.group.id } });
    await expect(db.waChatArchiveUnitLink.findUnique({ where: { id: durableLink.id } })).resolves.toMatchObject({
      linkedParentChatId: `${f.id}-member@g.us`,
      isHidden: true
    });
    await expect(f.service.read(f.request({ op: 'messages' }))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('preserves detached/deleted history and filters later ownership before search, counts and export', async () => {
    const f = await fixture();
    await f.message({ text: 'old retained needle' });
    await db.unitChat.delete({ where: { chatId: f.chat.chatId } });
    const link = await db.waChatArchiveUnitLink.findFirstOrThrow({ where: { runtimeBindingId: f.id, unitId: f.scope.id, chatId: f.chat.chatId } });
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
    const closed = await db.waChatArchiveUnitLink.findFirstOrThrow({ where: { runtimeBindingId: f.id, chatId: f.chat.chatId } });
    expect(closed.validUntil).not.toBeNull();
    await db.groupRegistry.update({ where: { id: f.group.id }, data: { enrollmentStatus: 'ENROLLED' } });
    const links = await db.waChatArchiveUnitLink.findMany({ where: { runtimeBindingId: f.id, chatId: f.chat.chatId }, orderBy: { createdAt: 'asc' } });
    expect(links).toHaveLength(2); expect(links[1]!.validFrom!.getTime()).toBeGreaterThanOrEqual(closed.validUntil!.getTime());
    await db.auditLog.create({ data: { groupId: f.group.id, action: 'group.unenrolled', targetJson: { chatId: f.chat.chatId, detachedUnitIds: [f.scope.id] } } });
    await backfillChatArchiveScopeHistory({ db, whatsAppAccountId: f.id, runtimeBindingId: f.id });
    expect(await db.waChatArchiveUnitLink.count({ where: { runtimeBindingId: f.id, chatId: f.chat.chatId } })).toBe(2);
  });

  it('lists private histories separately for bots sharing an authorized profile context', async () => {
    const owner = await fixture();
    const peer = await fixture();
    const stranger = await fixture();
    const viewerChatId = `${owner.id}@lid`;
    const crewId = owner.id;
    await db.crewIdentity.create({ data: { id: crewId, createdBy: 'test', createdAt: '', position: 0,
      members: { create: [owner.bot, peer.bot].map(({ id }, position) => ({ botId: id, position, addedAt: '', addedBy: 'test' })) } } });
    await db.unitAuthority.update({ where: { unitId: owner.scope.id }, data: { soloBotId: null, crewId } });
    const shared = await db.groupRegistry.create({ data: { runtimeBindingId: peer.id,
      chatId: owner.group.chatId, displayName: 'Shared group', enrollmentStatus: 'ENROLLED'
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

    await db.unitAuthority.update({ where: { unitId: owner.scope.id }, data: { soloBotId: owner.bot.id, crewId: null } });
    await db.$transaction([
      db.crewMembership.deleteMany({ where: { crewId } }),
      db.crewIdentity.delete({ where: { id: crewId } }),
    ]);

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
      { op: 'chats', selection: { unitId: otherScope.id } },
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
