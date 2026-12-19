import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { inboxAccountFactsQuery, readInboxAccountFacts, readInboxListState, transcriptDelivery } from '../src/platform/chatState/chatStateReads';
import { readChatOrganization } from '../src/platform/chatState/chatOrganizationStore';
import { readMessageActionState } from '../src/platform/chatState/messageActionState';
import { ChatStateStore } from '../src/platform/chatState/chatStateStore';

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
      await db.runtimeBinding.delete({ where: { id: giz } });
      expect(await readChatOrganization(db, [mag, giz])).toEqual([]);
      expect(await db.waChatState.count({ where: { runtimeBindingId: giz } })).toBe(0);
      expect(await db.waMessageDelivery.count({ where: { runtimeBindingId: giz } })).toBe(0);
    } finally {
      try {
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
        await db.runtimeBinding.deleteMany({ where: { id: { in: accounts } } });
        await db.whatsAppSession.deleteMany({ where: { id: { in: accounts } } });
        await db.whatsAppAccount.deleteMany({ where: { id: { in: accounts } } });
      } finally {
        await db.$disconnect();
      }
    }
  });

});
