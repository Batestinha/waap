import { pinnedMessagesQuery, readTranscriptMessageMarks, readTranscriptPollVotes, starredMessagesQuery, type StarCursor } from '../src/platform/chatState/messageMarkerReads';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { readRuntimeAccountIdentityMatcher } from '../src/platform/identity/identityAddressService';
import { archiveAvatarToken, chooseArchiveAvatars } from '../src/platform/chatArchive/archiveAvatarChoice';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { inboxAccountFactsQuery, readInboxAccountFacts, readInboxListState, transcriptDelivery } from '../src/platform/chatState/chatStateReads';
import { readChatOrganization } from '../src/platform/chatState/chatOrganizationStore';
import { readMessageActionState } from '../src/platform/chatState/messageActionState';
import { ChatStateStore } from '../src/platform/chatState/chatStateStore';
import { loadConfig } from '../src/platform/config/runtimeConfig';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { pendingMessageRetentionMs } from '../src/platform/operatorConsole/operatorPendingMessage';
import { OutboxService } from '../src/platform/outbox/outboxService';

const url = process.env.WABP_CHAT_STATE_TEST_DATABASE_URL;
describe.skipIf(!url)('chat state against the migrated PostgreSQL schema', () => {
  it('reads unknown and capped unread, tracks only phone read-through, and preserves account boundaries', async () => {
    const db = new PrismaClient({ datasourceUrl: url!, log: [{ emit: 'event', level: 'query' }] });
    const statements: Array<{ query: string }> = [];
    db.$on('query', event => statements.push(event));
    const at = (second: number) => new Date(Date.UTC(2026, 11, 18, 12, 0, second));
    const chatId = '123@g.us';
    const emptyChat = '456@g.us';
    const testId = randomUUID();
    const mag = testId + '-mag';
    const giz = testId + '-giz';
    const mentionsWid = testId + '@lid';
    const documentId = testId + '-message-doc';
    const mentionDocumentId = testId + '-mention-doc';
    try {
      for (const binding of [mag, giz]) {
        const ownWid = binding === mag ? testId + '@c.us' : mentionsWid;
        await db.runtimeBinding.create({ data: {
          id: binding, account: { create: { id: binding, wid: ownWid } },
          whatsAppSession: { create: { id: binding, localAuthPath: binding, wid: ownWid } }
        } });
        await db.waChat.create({ data: { runtimeBindingId: binding, chatId, context: 'GROUP' } });
      }
      const publish = vi.fn();
      const store = new ChatStateStore(db, giz, { publish });
      await store.onState([{ chatId, at: at(1).toISOString(), fromFullSync: true, seededUnread: 6, markedUnread: true }]);
      const request = [
        { chatId, bindingId: giz, aliases: [], searchDocumentId: documentId },
        { chatId: emptyChat, bindingId: giz, aliases: [] }
      ];
      expect((await readInboxAccountFacts(db, request)).get(chatId)).toEqual({ unreadCount: null, markedUnread: true });

      await db.waMessage.createMany({ data: [
        { id: testId + '-old', runtimeBindingId: giz, chatId, waMsgId: 'old', timestamp: at(2), messageType: 'chat' },
        { id: testId + '-own', runtimeBindingId: giz, chatId, waMsgId: 'own', timestamp: at(4), messageType: 'chat', fromMe: true },
        { id: testId + '-hidden', runtimeBindingId: giz, chatId, waMsgId: 'hidden', timestamp: at(5), messageType: 'chat', archiveDisposition: 'technical_hidden' },
        { id: testId + '-mention', runtimeBindingId: giz, chatId, waMsgId: 'mention', timestamp: at(6), messageType: 'chat' },
        { id: testId + '-other', runtimeBindingId: mag, chatId, waMsgId: 'other', timestamp: at(7), messageType: 'chat' },
      ] });
      await db.waMessageSearchDocument.create({ data: {
        id: mentionDocumentId, waMessageId: testId + '-mention', runtimeBindingId: giz, chatId, timestamp: at(6),
        messageType: 'chat', bodyText: 'Hi', searchText: 'Hi', bodyLength: 2,
        mentions: { create: { mentionedWid: mentionsWid, token: '@222', ordinal: 0 } }
      } });
      await db.waMessageSearchDocument.create({ data: {
        id: documentId, waMessageId: testId + '-own', runtimeBindingId: giz, chatId, timestamp: at(4),
        messageType: 'chat', fromMe: true, bodyText: 'Hi', searchText: 'Hi', bodyLength: 2
      } });
      await store.primaryPhoneMessage({ chatId, fromMe: true, fromPrimaryPhone: true, timestamp: at(3) });
      await store.primaryPhoneMessage({ chatId, fromMe: true, timestamp: at(8) });
      await store.onReceipts([{ chatId, type: 'read', messageIds: ['own'], participant: '333@lid', at: at(8).toISOString() }]);
      await store.onGroupMessageSent({ chatId, messageId: 'own', recipientCount: 1 });
      await expect(readInboxListState(db, request, false)).resolves.toEqual(new Map([[chatId, { markedUnread: false }], [emptyChat, {}]]));
      expect(statements.at(-1)?.query).not.toContain('FROM "WaMessage"');
      await expect(readInboxListState(db, request, true)).resolves.toEqual(new Map([
        [chatId, { unreadCount: 1, markedUnread: false }], [emptyChat, { unreadCount: null }]
      ]));
      const one = await readInboxAccountFacts(db, request);
      expect(one.get(chatId)).toEqual({ unreadCount: 1, markedUnread: false, mentioned: true, delivery: 'read' });
      expect(one.get(emptyChat)).toEqual({ unreadCount: null });

      const archive = new ChatArchiveService(db, giz, { runtimeBindingId: giz });
      expect(await archive.inboxChatHeads()).toMatchObject([{ chatId, searchDocumentId: mentionDocumentId }]);
      expect((await transcriptDelivery(db, mag, [{ searchDocumentId: documentId, waMsgId: 'own' }])).has(documentId)).toBe(false);
      expect((await transcriptDelivery(db, giz, [{ searchDocumentId: documentId, waMsgId: 'own' }])).get(documentId)).toBe('read');

      await db.waMessage.createMany({ data: Array.from({ length: 110 }, (_, index) => ({
        id: testId + '-unread-' + index, runtimeBindingId: giz, chatId, waMsgId: 'unread-' + index,
        timestamp: at(9), messageType: 'chat'
      })) });
      expect((await readInboxAccountFacts(db, request)).get(chatId)?.unreadCount).toBe(100);
      expect((await readInboxAccountFacts(db, [{ chatId, bindingId: mag, aliases: [] }])).get(chatId)?.unreadCount).toBeNull();

      // Give the planner realistic chat selectivity without adding rows to the
      // chats used by the assertions. Binding deletion also removes these rows.
      await db.$executeRaw`
        INSERT INTO "WaMessage" ("id", "runtimeBindingId", "chatId", "waMsgId", "timestamp", "messageType")
        SELECT ${testId} || '-plan-' || n,
          CASE WHEN n % 2 = 0 THEN ${mag} ELSE ${giz} END,
          (10000 + n % 401)::text || '@g.us',
          'plan-' || n, ${at(9)}::timestamp - n * interval '1 minute', 'chat'
        FROM generate_series(1, 20000) AS series(n)
      `;
      await db.$executeRaw`ANALYZE "WaMessage"`;
      const explain = await db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
        return tx.$queryRaw<Array<{ 'QUERY PLAN': string }>>(Prisma.sql`EXPLAIN (COSTS OFF) ${inboxAccountFactsQuery(request)}`);
      });
      const plan = explain.map(row => row['QUERY PLAN']).join('\n');
      if (process.env.CHAT_STATE_PRINT_PLAN === '1') console.info(plan);
      expect(plan).toContain('WaMessage_runtimeBindingId_chatId_timestamp_idx');

      publish.mockClear();
      await store.onReceipts([{ chatId, type: 'read', messageIds: ['own'], participant: '333@lid', at: at(8).toISOString() }]);
      expect(publish).not.toHaveBeenCalled();
      await store.onOrganization([{ kind: 'favorites', at: 100, chats: [chatId] }]);
      const restarted = new ChatStateStore(db, giz, { publish });
      await restarted.onOrganization([{ kind: 'favorites', at: 99, chats: [] }]);
      await restarted.onOrganization({
        collection: 'lists', version: '2', startedAt: 110,
        actions: [{ kind: 'list', at: 101, id: '17', name: 'Trips' },
          { kind: 'membership', at: 102, id: '17', chatId, member: true }]
      });
      const organization = await readChatOrganization(db, [mag, giz]);
      expect(organization).toEqual(expect.arrayContaining([
        expect.objectContaining({ runtimeBindingId: giz, collection: 'favorites', state: { actions: [{ kind: 'favorites', at: 100, chats: [chatId] }] } }),
        expect.objectContaining({ runtimeBindingId: giz, collection: 'lists' })
      ]));
      expect(organization).toHaveLength(2);
      expect(publish).toHaveBeenCalledTimes(2);
      // Deleting either parent must roll back completely while the binding has history.
      const messages = { runtimeBindingId: giz };
      const count = await db.waMessage.count({ where: messages });
      expect(count).toBeGreaterThan(0);
      await expect(db.runtimeBinding.delete({ where: { id: giz } })).rejects.toMatchObject({ code: 'P2003' });
      await expect(db.whatsAppSession.delete({ where: { id: giz } })).rejects.toMatchObject({ code: 'P2003' });
      expect(await db.waMessage.count({ where: messages })).toBe(count);
      expect(await readChatOrganization(db, [mag, giz])).toEqual(organization);

      // Explicitly remove the fixture history before exercising the metadata cascade.
      await db.waMessage.deleteMany({ where: messages });
      await db.runtimeBinding.delete({ where: { id: giz } });
      expect(await readChatOrganization(db, [mag, giz])).toEqual([]);
      expect(await db.waChatState.count({ where: { runtimeBindingId: giz } })).toBe(0);
      expect(await db.waMessageDelivery.count({ where: { runtimeBindingId: giz } })).toBe(0);
    } finally {
      try {
        await db.waMessage.deleteMany({ where: { runtimeBindingId: { in: [mag, giz] } } });
        await db.runtimeBinding.deleteMany({ where: { id: { in: [mag, giz] } } });
        await db.whatsAppSession.deleteMany({ where: { id: { in: [mag, giz] } } });
        await db.whatsAppAccount.deleteMany({ where: { id: { in: [mag, giz] } } });
      } finally {
        await db.$disconnect();
      }
    }
  }, 30_000);
  it('orders stars from phone and LID addresses separately for each sender and reads exact pin expiry', async () => {
    const db = new PrismaClient({ datasourceUrl: url! });
    const accounts = [randomUUID(), randomUUID()];
    const [sender, other] = accounts as [string, string];
    const phone = '351900000001@c.us';
    const lid = '123@lid';
    const group = '456@g.us';
    const at = (second: number) => new Date(Date.UTC(2026, 11, 18, 12, 0, second));
    try {
      for (const id of accounts) await db.runtimeBinding.create({ data: {
        id, account: { create: { id } }, whatsAppSession: { create: { id, localAuthPath: id } }
      } });
      const publish = vi.fn();
      const store = new ChatStateStore(db, sender, { publish });
      const star = { chatId: lid, fromMe: false, stanzaId: 'target', starred: true, at: at(1).toISOString() };
      await store.onMessageStar(star);
      const phoneTarget = { runtimeBindingId: sender, addresses: [phone, lid], waMsgId: `false_${phone}_target`,
        fromMe: false, disappearing: true };
      await expect(readMessageActionState(db, phoneTarget, at(2))).resolves.toMatchObject({ starred: true });
      const otherState = await readMessageActionState(db, { ...phoneTarget, runtimeBindingId: other }, at(2));
      expect(otherState.starred).toBeUndefined();

      await store.onMessageStar({ ...star, chatId: phone, starred: false, at: at(3).toISOString() });
      await store.onMessageStar(star);
      const lidTarget = { ...phoneTarget, addresses: [lid, phone], waMsgId: `false_${lid}_target` };
      await expect(readMessageActionState(db, lidTarget, at(4))).resolves.toMatchObject({ starred: false });

      const target = { ...phoneTarget, addresses: [group], waMsgId: `false_${group}_target_123@lid` };
      const notice = (messageType: string, timestamp: Date, archivePinExpiresAt?: Date) => db.waMessage.create({ data: {
        runtimeBindingId: sender, chatId: group, waMsgId: messageType + timestamp.toISOString(), messageType,
        timestamp, ...(archivePinExpiresAt ? { archivePinExpiresAt } : {}),
        reply: { create: { targetWaMsgId: `false_${group}_target_351900000001@c.us` } }
      } });
      await notice('pin_in_chat', at(1), at(10));
      await notice('keep_in_chat', at(2));
      await expect(readMessageActionState(db, target, at(9))).resolves.toMatchObject({ pinned: true, kept: true, deleted: false });
      await expect(readMessageActionState(db, target, at(10))).resolves.toMatchObject({ pinned: false, kept: true });
      await notice('unkeep_in_chat', at(11));
      await notice('message_deleted', at(12));
      await expect(readMessageActionState(db, target, at(13))).resolves.toMatchObject({ pinned: false, kept: false, deleted: true });
    } finally {
      try {
        await db.waMessage.deleteMany({ where: { runtimeBindingId: { in: accounts } } });
        await db.runtimeBinding.deleteMany({ where: { id: { in: accounts } } });
        await db.whatsAppSession.deleteMany({ where: { id: { in: accounts } } });
        await db.whatsAppAccount.deleteMany({ where: { id: { in: accounts } } });
      } finally {
        await db.$disconnect();
      }
    }
  });

  it('projects private marks, caps active pins at three and keyset-pages the acting account’s starred chats', async () => {
    await withBindings(async (db, [sender, other]) => {
      const now = new Date();
      const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
      const group = '456@g.us';
      const otherChat = '987@g.us';
      for (const binding of [sender, other]) for (const chatId of [group, otherChat]) {
        await db.waChat.create({ data: { runtimeBindingId: binding, chatId, context: 'GROUP', displayName: 'Fixture chat' } });
      }
      const makeMessage = (binding: string, chatId: string, key: string, timestamp: Date) => db.waMessage.create({ data: {
        runtimeBindingId: binding, chatId, waMsgId: `false_${chatId}_${key}_123@lid`, timestamp, messageType: 'chat',
        searchDocument: { create: { runtimeBindingId: binding, chatId, timestamp, messageType: 'chat',
          bodyText: key, searchText: key, bodyLength: key.length } }
      }, include: { searchDocument: true } });
      const messages = await db.$transaction(Array.from({ length: 34 }, (_, index) =>
        makeMessage(sender, index < 32 ? group : otherChat, `stanza${index}`, at(-120))));
      const foreign = await makeMessage(other, group, 'stanza0', at(-120));
      const doc = (index: number) => messages[index]!.searchDocument!.id;
      const store = new ChatStateStore(db, sender, { publish: vi.fn() });
      for (let index = 0; index < messages.length; index++) {
        await store.onMessageStar({ chatId: messages[index]!.chatId, fromMe: false, stanzaId: `stanza${index}`,
          starred: true, at: at(-80 + index).toISOString() });
      }
      await new ChatStateStore(db, other, { publish: vi.fn() }).onMessageStar({
        chatId: group, fromMe: false, stanzaId: 'stanza0', starred: true, at: at(-1).toISOString()
      });
      const pin = (index: number, when: number, expiry: number | null) => db.waMessage.create({ data: {
        runtimeBindingId: sender, chatId: group, waMsgId: `pin-${index}-${when}`, timestamp: at(when), messageType: 'pin_in_chat',
        archivePinExpiresAt: expiry === null ? null : at(expiry),
        reply: { create: { targetWaMsgId: `false_${group}_stanza${index}_351900000001@c.us` } },
        searchDocument: { create: { runtimeBindingId: sender, chatId: group, timestamp: at(when),
          messageType: 'pin_in_chat', bodyText: expiry === null ? 'Unpinned a message' : 'Pinned a message', searchText: '', bodyLength: 0 } }
      } });
      await db.$transaction([pin(0, -9, 20), pin(1, -8, 20), pin(2, -7, 20), pin(3, -6, 20),
        pin(4, -5, -1), pin(5, -4, 20), pin(5, -3, null)]);
      const pinned = await db.$queryRaw<{ id: string; expiry: Date }[]>(pinnedMessagesQuery(sender, [group], now));
      expect(pinned).toEqual([3, 2, 1].map(index => ({ id: doc(index), previewId: doc(index), expiry: at(20) })));
      const marked = messages.slice(0, 6).map((message, index) => ({ ...message, searchDocumentId: doc(index) }));
      const marks = await readTranscriptMessageMarks(db, sender, [group], marked, now);
      expect(marks.get(doc(3))).toEqual({ starred: true, pinExpiresAt: at(20).toISOString() });
      expect(marks.get(doc(4))).toEqual({ starred: true, pinExpiresAt: null });
      expect(marks.get(doc(5))?.pinExpiresAt).toBeNull();
      const foreignMarks = await readTranscriptMessageMarks(db, other, [group], marked, now);
      expect(foreignMarks.get(doc(3))).toEqual({ starred: false, pinExpiresAt: null });
      expect(foreignMarks.get(doc(0))).toEqual({ starred: true, pinExpiresAt: null });
      const archive = new ChatArchiveService(db, sender, { runtimeBindingId: sender }).forReadBindings([sender]);
      expect(await archive.operatorPinnedMessages(sender, [group], now)).toEqual(pinned);
      const alternateView = archive.forReadBindings([other]);
      expect((await alternateView.operatorStarredMessages(sender, [group], undefined, now)).map(row => row.id))
        .toEqual([foreign.searchDocument!.id]);

      type Row = Omit<StarCursor, 'observedAt'> & { id: string; observedAt: Date };
      const first = await db.$queryRaw<Row[]>(starredMessagesQuery(sender, undefined, undefined, now));
      expect(first.map(row => row.id)).toEqual(Array.from({ length: 31 }, (_, index) => doc(33 - index)));
      const boundary = first[29]!;
      const cursor = { chatId: boundary.chatId, stanzaId: boundary.stanzaId, fromMe: boundary.fromMe,
        observedAt: boundary.observedAt.toISOString() };
      const next = await db.$queryRaw<Row[]>(starredMessagesQuery(sender, undefined, cursor, now));
      expect(next.map(row => row.id)).toEqual([3, 2, 1, 0].map(doc));
      const onlyGroup = await db.$queryRaw<Row[]>(starredMessagesQuery(sender, [group], undefined, now));
      expect(onlyGroup[0]?.id).toBe(doc(31));
    });
  });

  it('resolves reaction people and the acting poll vote across recorded phone and LID aliases', async () => {
    await withBindings(async (db, [sender, other]) => {
      const now = new Date();
      const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
      const group = '456@g.us';
      const ownPhone = '351900000011@c.us';
      const ownLid = '111@lid';
      const peer = '222@lid';
      for (const [id, wid, displayName] of [[sender, ownPhone, 'Acting bot'], [other, peer, 'Bea']] as const) {
        await db.waIdentity.create({ data: { id, wid, displayName,
          ...(id === sender ? { aliases: { create: { wid: ownLid } } } : {}) } });
        await db.whatsAppAccount.update({ where: { id }, data: { wid, identityId: id } });
        await db.waChat.create({ data: { runtimeBindingId: id, chatId: group, context: 'GROUP' } });
      }
      const waMsgId = `false_${group}_POLL_${peer}`;
      const target = await db.waMessage.create({ data: {
        runtimeBindingId: sender, chatId: group, waMsgId, timestamp: at(-20), messageType: 'poll_creation'
      } });
      const react = (binding: string, id: string, reactorWid: string, emoji: string, when: number, removed = false) => db.waMessage.create({
        data: { runtimeBindingId: binding, chatId: group, waMsgId: id, timestamp: at(when), messageType: 'reaction',
          reaction: { create: { runtimeBindingId: binding, targetWaMsgId: `false_${group}_POLL_351900000022@c.us`,
            reactorWid, emoji, removed, reactedAt: at(when) } } }
      });
      await db.$transaction([react(sender, 'own-old', ownPhone, '👏', -8), react(sender, 'own-new', ownLid, '👍', -7),
        react(sender, 'peer', peer, '👍', -6), react(other, 'foreign', peer, '👋', -5)]);
      const actor = await readRuntimeAccountIdentityMatcher(db, [sender]);
      const archive = new ChatArchiveService(db, sender, { runtimeBindingId: sender });
      expect(await archive.operatorReactionPeople(sender, [group], waMsgId, actor)).toEqual([{ emoji: '👍', people: [
        { name: 'Bea', avatarRef: archiveAvatarToken(other), own: false },
        { name: 'Acting bot', avatarRef: archiveAvatarToken(sender), own: true }
      ] }]);
      const vote = (id: string, actorWid: string, when: number, removed = false) => db.waObjectStateEvent.create({
        data: { runtimeBindingId: sender, sourceWaMsgId: id, targetWaMessageId: target.id, targetWaMsgId: waMsgId,
          eventKind: 'POLL_VOTE', actorWid, occurredAt: at(when), receivedAt: at(when),
          payloadJson: { version: 1, kind: 'poll_vote', selectedOptions: removed ? [] : [{ id: 'key-1', name: 'First' }] }, removed }
      });
      await db.$transaction([vote('own-vote', ownPhone, -4), vote('own-clear', ownLid, -3, true), vote('peer-vote', peer, -2)]);
      const crewCopy = [{ searchDocumentId: 'crew-document', waMsgId: `true_${group}_POLL_${peer}`, fromMe: false }];
      const selected = await readTranscriptPollVotes(db, sender, [group], crewCopy, at(-4));
      expect(selected.get('crew-document')?.payload).toMatchObject({ selectedOptions: [{ id: 'key-1', name: 'First' }] });
      const cleared = await readTranscriptPollVotes(db, sender, [group], crewCopy, now);
      expect(cleared.get('crew-document')).toMatchObject({ removed: true, payload: { selectedOptions: [] } });
    });
  });

  it('archives new forwarding and preview metadata without putting a thumbnail in searchable text', async () => {
    await withBindings(async (db, [sender]) => {
      const archive = new ChatArchiveService(db, sender, { runtimeBindingId: sender });
      const chatId = '123@lid';
      await db.waIdentity.create({ data: { id: sender, wid: chatId } });
      const message = { id: 'false_123@lid_NEW', chatId, body: 'https://example.test/', type: 'chat',
        context: 'private' as const, timestamp: new Date(), fromMe: false, authorWid: chatId, senderWid: chatId,
        links: [], mentions: [], hasMedia: false };
      const archiveContent = { forwarded: true, forwardingScore: 4, linkPreview: {
        url: message.body, title: 'The link', description: 'Summary', thumbnailJpeg: '/9j/2Q=='
      } };
      await archive.archiveMessage({ ...message, archiveContent });
      await archive.archiveMessage(message);
      const detail = await archive.getMessageDetail({ chatId, waMsgId: message.id, includeActivity: false });
      expect(detail?.archiveContent).toEqual(archiveContent);
      const found = await db.waMessageSearchDocument.findUnique({ where: { id: detail?.searchDocumentId ?? '' } });
      expect(found?.searchText).not.toContain(archiveContent.linkPreview.thumbnailJpeg);
      const poll = { ...message, id: 'false_123@lid_POLL', type: 'poll_creation', body: 'Pick one',
        archiveContent: { forwarded: true }, payload: { version: 1, kind: 'poll', poll: {
          question: 'Pick one', options: [{ id: 'first', name: 'First', ordinal: 1 }],
          selectableOptionsCount: 1, allowAddOption: false, hideParticipantName: false
        } } } as const;
      await archive.archiveMessage({ ...poll, payload: { ...poll.payload, poll: { ...poll.payload.poll, options: [...poll.payload.poll.options] } } });
      expect(await archive.getMessageDetail({ chatId, waMsgId: poll.id, includeActivity: false }))
        .toMatchObject({ payload: poll.payload, archiveContent: { forwarded: true } });
      const older = { ...message, id: 'false_123@lid_OLD' };
      await archive.archiveMessage(older);
      await archive.archiveMessage({ ...older, isHistoryMessage: true, archiveContent });
      expect((await archive.getMessageDetail({ chatId, waMsgId: older.id, includeActivity: false }))?.archiveContent).toBeUndefined();
    });
  });

  it('coalesces forced avatar refresh requests until an attempt starts', async () => {
    await withBindings(async (db, [sender]) => {
      const archive = new ChatArchiveService(db, sender, { runtimeBindingId: sender });
      const wid = '456@g.us';
      const get = () => db.waArchiveAvatar.findUniqueOrThrow({ where: { runtimeBindingId_wid: { runtimeBindingId: sender, wid } } });
      const now = new Date();
      const at = (second: number) => new Date(now.getTime() + second * 1000);
      const readStarted = deferred<string>();
      const readResult = deferred<{ status: 'unavailable' }>();
      let refresh: Promise<void> | undefined;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(at(0));
        await Promise.all([archive.requestChangedAvatar(wid), archive.requestChangedAvatar(wid)]);
        expect((await get()).refreshRequestedAt).toEqual(at(0));

        vi.setSystemTime(at(1));
        await archive.requestChangedAvatar(wid);
        expect((await get()).refreshRequestedAt).toEqual(at(0));

        vi.setSystemTime(at(2));
        refresh = archive.refreshRequestedAvatars(address => {
          readStarted.resolve(address);
          return readResult.promise;
        }, () => true);
        await expect(Promise.race([readStarted.promise, refresh.then(() => undefined)])).resolves.toBe(wid);
        expect((await get()).refreshAttemptedAt).toEqual(at(2));

        vi.setSystemTime(at(3));
        await archive.requestChangedAvatar(wid);
        expect((await get()).refreshRequestedAt).toEqual(at(3));
        vi.setSystemTime(at(4));
        await archive.requestChangedAvatar(wid);
        expect((await get()).refreshRequestedAt).toEqual(at(3));

        readResult.resolve({ status: 'unavailable' });
        await refresh;
        expect((await get()).refreshRequestedAt).toEqual(at(3));
        const nextRead = vi.fn(async () => ({ status: 'unavailable' as const }));
        await archive.refreshRequestedAvatars(nextRead, () => true);
        expect(nextRead).toHaveBeenCalledExactlyOnceWith(wid);
        expect((await get()).refreshRequestedAt).toBeNull();
      } finally {
        readResult.resolve({ status: 'unavailable' });
        vi.useRealTimers();
        await refresh;
      }
    });
  });

  it('prefers the verified own avatar, then the newest copy, and honors confirmed removal', async () => {
    await withBindings(async (db, [sender, other]) => {
      const wid = '351900000011@s.whatsapp.net';
      const phone = '351900000011@c.us';
      const lid = '351900000011@lid';
      const identity = await db.waIdentity.create({ data: { id: sender, wid } });
      await db.whatsAppAccount.update({ where: { id: sender }, data: { wid, identityId: identity.id } });
      const refs = new Map([['sender', [phone, lid]]]);
      const at = (second: number) => new Date(Date.UTC(2026, 11, 18, 12, 0, second));
      const copy = (runtimeBindingId: string, address: string, second: number, storageKey: string | null, confirmedAbsent = false) => ({
        runtimeBindingId, wid: address, refreshedAt: at(second), storageKey, confirmedAbsent, mimeType: storageKey ? 'image/png' : null
      });
      await db.waArchiveAvatar.createMany({ data: [
        copy(sender, wid, 1, 'own'), copy(other, phone, 2, 'older-copy'), copy(other, lid, 3, 'newest-copy')
      ] });
      const candidates = { in: [sender, other] };
      expect((await chooseArchiveAvatars(db, candidates, refs)).get('sender')?.storageKey).toBe('own');
      expect((await chooseArchiveAvatars(db, other, refs)).get('sender')?.storageKey).toBe('newest-copy');
      const archive = new ChatArchiveService(db, sender, { runtimeBindingId: sender,
        mediaStore: { read: async () => null, write: async () => { throw new Error('Unexpected image write'); }, delete: async () => {} } });
      expect(await archive.storeAccountAvatar(wid, null, at(4))).toBe(true);
      expect((await chooseArchiveAvatars(db, candidates, refs)).get('sender')).toBeUndefined();
      await db.waArchiveAvatar.update({ where: { runtimeBindingId_wid: { runtimeBindingId: other, wid: lid } },
        data: { refreshedAt: at(5), storageKey: null, confirmedAbsent: true } });
      expect((await chooseArchiveAvatars(db, other, refs)).get('sender')).toBeUndefined();
    });
  });

  it('reads transcript delivery across saved aliases and limits failed sends to the last 24 hours', async () => {
    await withBindings(async (db, [sender, other]) => {
      const chatId = '351900000012@c.us';
      const alias = '351900000012@lid';
      await db.waIdentity.create({ data: { id: sender, wid: chatId, aliases: { create: { wid: alias } } } });
      const now = Date.now();
      const cutoff = now - pendingMessageRetentionMs;
      const row = (requestId: string, status: 'FAILED' | 'PENDING' | 'SENT', createdAt: number, changes?: Partial<Prisma.OutboxMessageCreateManyInput>) => ({
        runtimeBindingId: sender, chatId: alias, operatorPrincipalId: 'operator', dedupeKey: sender + ':' + requestId,
        createdAt: new Date(createdAt), status, operatorRetrySafe: true,
        payloadJson: { kind: 'operator-message', operatorPrincipalId: 'operator', requestId, content: { kind: 'text', text: requestId } },
        ...changes
      });
      await db.outboxMessage.createMany({ data: [
        row('alias', 'FAILED', now, { lastError: 'Refused' }),
        row('boundary', 'FAILED', cutoff, { chatId: '351900000012@s.whatsapp.net', operatorPrincipalId: 'another-operator' }),
        row('expired', 'FAILED', cutoff - 1),
        row('elsewhere', 'FAILED', now, { chatId: '351900000013@lid' }),
        row('other-account', 'FAILED', now, { runtimeBindingId: other }),
        row('automation', 'FAILED', now, { operatorPrincipalId: null }),
        row('pending', 'PENDING', cutoff - 1),
        row('recent-sent', 'SENT', cutoff - 1, { sentAt: new Date(now) }),
        row('old-sent', 'SENT', cutoff - 1, { sentAt: new Date(now - 4 * 60_000) })
      ] });
      const operations = new OperatorConsoleOperationsService(db, loadConfig({
        DATABASE_URL: url!, REDIS_URL: 'redis://127.0.0.1:1', SECRET_ENCRYPTION_KEY: '0'.repeat(64)
      }));
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        await expect(operations.operatorDelivery({ runtimeBindingId: sender, chatId, transcript: 'true' }, 'operator')).resolves.toMatchObject([
          { requestId: 'pending', status: 'pending', canRetry: false },
          { requestId: 'alias', status: 'failed', canRetry: true, reason: 'Refused' },
          { requestId: 'boundary', status: 'failed', canRetry: false },
          { requestId: 'recent-sent', status: 'sent', canRetry: false }
        ]);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it.each([false, true])('lets only one safe retry claim a failure (worker already attempted again: %s)', async attemptedAgain => {
    await withBindings(async (db, [sender]) => {
      const { id } = await db.outboxMessage.create({ data: {
        runtimeBindingId: sender, chatId: '456@g.us', dedupeKey: sender, payloadJson: { kind: 'operator-message' },
        status: 'FAILED', attempts: 2, lastError: 'Refused', nextAttemptAt: new Date(), operatorRetrySafe: true
      } });
      const bothRead = deferred<void>();
      const firstRetried = deferred<void>();
      let reads = 0;
      const racingDb = db.$extends({ query: { outboxMessage: {
        async findUnique({ args, query }) {
          const row = await query(args);
          const read = ++reads;
          if (read === 2) bothRead.resolve();
          await bothRead.promise;
          if (read === 2 && attemptedAgain) await firstRetried.promise;
          return row;
        }
      } } });
      const record = vi.fn(async () => {});
      const wake = vi.fn(async () => {
        try {
          if (attemptedAgain) await db.outboxMessage.update({ where: { id },
            data: { status: 'FAILED', attempts: { increment: 1 } } });
        } finally {
          firstRetried.resolve();
        }
      });
      const retries = new OutboxService(racingDb as unknown as PrismaClient, { record }, sender, { wake });
      const results = await Promise.all([retries.retryOutboxMessage({ id, requireSafeOperatorRetry: true }),
        retries.retryOutboxMessage({ id, requireSafeOperatorRetry: true })]);
      expect(results.map(result => result.kind).sort()).toEqual([attemptedAgain ? 'not-found' : 'noop', 'updated']);
      expect(wake).toHaveBeenCalledExactlyOnceWith({ outboxId: id, reason: 'manual-retry' });
      expect(record).toHaveBeenCalledOnce();
      expect(await db.outboxMessage.findUnique({ where: { id } })).toMatchObject({
        status: attemptedAgain ? 'FAILED' : 'PENDING', nextAttemptAt: null, attempts: attemptedAgain ? 3 : 2
      });
    });
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function withBindings(run: (db: PrismaClient, ids: [string, string]) => Promise<void>) {
  const db = new PrismaClient({ datasourceUrl: url! });
  const ids: [string, string] = [randomUUID(), randomUUID()];
  try {
    for (const id of ids) await db.runtimeBinding.create({ data: {
      id, account: { create: { id } }, whatsAppSession: { create: { id, localAuthPath: id } }
    } });
    await run(db, ids);
  } finally {
    try {
      await db.outboxMessage.deleteMany({ where: { runtimeBindingId: { in: ids } } });
      await db.waMessage.deleteMany({ where: { runtimeBindingId: { in: ids } } });
      await db.runtimeBinding.deleteMany({ where: { id: { in: ids } } });
      await db.whatsAppSession.deleteMany({ where: { id: { in: ids } } });
      await db.whatsAppAccount.deleteMany({ where: { id: { in: ids } } });
      await db.waIdentity.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await db.$disconnect();
    }
  }
}
