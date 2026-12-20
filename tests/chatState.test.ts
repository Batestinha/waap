import { describe, expect, it, vi } from 'vitest';
import { ChatStateStore, deliveryTick, mergeChatState, mergeReceipts } from '../src/platform/chatState/chatStateStore';
import { Prisma } from '@prisma/client';
import { inboxAccountFactsQuery, readInboxAccountFacts, readInboxListState, transcriptDelivery } from '../src/platform/chatState/chatStateReads';
import type { ChatReceipt, ChatStateObservation } from '../src/platform/transport/chatStateEvents';
import { createKeyedResultCache } from '../src/platform/operatorConsole/keyedResultCache';

const chatId = '123@g.us';
const at = (second: number) => new Date(Date.UTC(2026, 11, 18, 12, 0, second)).toISOString();
const receipt = (type: ChatReceipt['type'], participant: string, second: number): ChatReceipt =>
  ({ chatId, type, participant, at: at(second), messageIds: ['stanza'] });
const sent = (recipientCount: number) => ({ chatId, messageId: 'stanza', recipientCount });
const fact = (second: number, fields: Partial<ChatStateObservation>): ChatStateObservation =>
  ({ chatId, at: at(second), fromFullSync: false, ...fields });

describe('delivery and chat-state writes', () => {
  it('publishes a row-state hint only for a newly recorded star revision', async () => {
    const db = { $executeRaw: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0) };
    const publish = vi.fn();
    const store = new ChatStateStore(db as never, 'binding', { publish });
    const star = { chatId, stanzaId: 'stanza', fromMe: false, starred: true, at: at(1) };
    await store.onMessageStar(star);
    await store.onMessageStar(star);
    expect(publish).toHaveBeenCalledExactlyOnceWith(chatId, 'message-state');
  });

  it('deduplicates recipients, keeps stronger out-of-order receipts and requires each group recipient', () => {
    const first = mergeReceipts(undefined, [receipt('read', 'one@lid', 5)], sent(2))!;
    expect(first).toMatchObject({ deliveredCount: 1, readCount: 1, deliveredAt: null, readAt: null });
    expect(deliveryTick(first)).toBe('sent');
    expect(mergeReceipts(first, [receipt('delivered', 'one@lid', 2), receipt('read', 'one@lid', 4)])).toBeUndefined();
    const delivered = mergeReceipts(first, [
      { ...receipt('read', 'one@c.us', 5), participantAlias: 'one@lid' }, receipt('delivered', 'two@lid', 3)
    ])!;
    expect(deliveryTick(delivered)).toBe('delivered');
    expect(delivered).toMatchObject({ deliveredCount: 2, readCount: 1, deliveredAt: new Date(at(5)) });
    const read = mergeReceipts(delivered, [receipt('played', 'two@lid', 7)])!;
    expect(read).toMatchObject({ deliveredCount: 2, readCount: 2, playedCount: 1, readAt: new Date(at(7)) });
    expect(deliveryTick(read)).toBe('read');
    expect(mergeReceipts(read, [receipt('played', 'two@lid', 7)])).toBeUndefined();
  });

  it('retains individual progress when the group recipient count is unknown', () => {
    const unknown = mergeReceipts(undefined, [receipt('read', 'one@lid', 3), receipt('read', 'two@lid', 4)])!;
    expect(unknown).toMatchObject({ recipientCount: null, deliveredCount: 2, readCount: 2 });
    expect(deliveryTick(unknown)).toBe('sent');
    expect(deliveryTick(mergeReceipts(undefined, [{ ...receipt('read', 'one@lid', 3), chatId: '44@lid' }]))).toBe('read');
  });

  it('converges when the send observation comes before or after receipts and seals the first total', () => {
    const receipts = [receipt('read', 'one@lid', 4), receipt('read', 'two@lid', 5)];
    const earlySend = mergeReceipts(undefined, [], sent(2))!;
    const earlyReceipts = mergeReceipts(undefined, receipts)!;
    expect(deliveryTick(earlySend)).toBe('sent');
    expect(deliveryTick(earlyReceipts)).toBe('sent');
    const complete = mergeReceipts(earlySend, receipts)!;
    expect(complete).toEqual(mergeReceipts(earlyReceipts, [], sent(2)));
    expect(deliveryTick(complete)).toBe('read');
    expect(mergeReceipts(complete, [], sent(1))).toBeUndefined();
    expect(mergeReceipts(complete, [], sent(3))).toBeUndefined();
  });

  it('keeps a group tick partial for one person seen under both addresses', () => {
    const first = mergeReceipts(undefined, [receipt('read', 'one@c.us', 1)], sent(2))!;
    const unlinked = mergeReceipts(first, [receipt('read', 'one@lid', 2)])!;
    expect(unlinked).toMatchObject({ deliveredCount: 1, readCount: 1, readAt: null });
    const linked = mergeReceipts(unlinked, [{ ...receipt('read', 'one@c.us', 3), participantAlias: 'one@lid' }])!;
    expect(linked).toMatchObject({ deliveredCount: 1, readCount: 1, readAt: null });
    const repeatedLid = mergeReceipts(linked, [receipt('read', 'one@lid', 4)])!;
    expect(repeatedLid).toMatchObject({ readCount: 1, readAt: null });
    const both = mergeReceipts(repeatedLid, [receipt('read', 'two@lid', 5)])!;
    expect(both).toMatchObject({ readCount: 2, readAt: new Date(at(5)) });
  });

  it('keeps sent for a group phone send with no send observation and for an empty recipient set', () => {
    const phoneReceipt = receipt('read', 'one@lid', 3);
    const phone = mergeReceipts(undefined, [phoneReceipt])!;
    const empty = mergeReceipts(undefined, [phoneReceipt], sent(0))!;
    expect(phone.recipientCount).toBeNull();
    expect(empty.recipientCount).toBe(0);
    expect(deliveryTick(phone)).toBe('sent');
    expect(deliveryTick(empty)).toBe('sent');
    expect(mergeReceipts(empty, [], sent(2))).toBeUndefined();
  });

  it('reconciles independent facts and never rewinds a read marker or replaces live marked-unread with an older seed', () => {
    const read = mergeChatState(undefined, fact(5, { readThroughAt: at(4), markedUnread: false, pinned: true }))!;
    const marked = mergeChatState(read, fact(8, { markedUnread: true }))!;
    const seeded = mergeChatState(marked, fact(1, { seededUnread: 5, markedUnread: false, fromFullSync: true }))!;
    expect(seeded).toMatchObject({ readThroughAt: new Date(at(4)), markedUnread: true, seededUnread: 5 });
    expect(mergeChatState(seeded, fact(2, { readThroughAt: at(2), markedUnread: false }))).toBeUndefined();
    const snapshot = mergeChatState(seeded, fact(9, { snapshot: true, pinned: false, archived: true, mutedUntil: at(30) }))!;
    expect(snapshot).toMatchObject({ pinnedAt: null, archived: true, mutedUntil: new Date(at(30)) });
    expect(mergeChatState(snapshot, fact(10, { snapshot: true, pinned: false, archived: true, mutedUntil: at(30) }))).toBeUndefined();
    expect(mergeChatState(snapshot, fact(6, { pinned: true, archived: false }))).toBeUndefined();
  });

  it('writes one batch and publishes after commit, skips duplicate writes and ignores bot-sent messages for unread', async () => {
    const received = receipt('read', 'one@lid', 3);
    const existing = { ...mergeReceipts(undefined, [received])!, waMsgId: 'stanza' };
    const waMessageDelivery = { findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([existing]) };
    const waChatState = { findMany: vi.fn().mockResolvedValue([]) };
    const writes = vi.fn();
    const tx = {
      waMessageDelivery, waChatState,
      $queryRaw: vi.fn(async () => [{ one: 1 }]),
      $executeRaw: vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
        if (sql[0]?.includes('INSERT INTO')) writes(sql.join('?'), values);
        return 1;
      })
    };
    let inTransaction = false;
    const db = { $transaction: async (run: (transaction: typeof tx) => Promise<unknown>) => {
      inTransaction = true;
      try { return await run(tx); } finally { inTransaction = false; }
    } };
    const publish = vi.fn(() => expect(inTransaction).toBe(false));
    const store = new ChatStateStore(db as never, 'binding', { publish });
    await store.onReceipts([received, { ...received, messageIds: ['other'] }, received]);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenLastCalledWith(chatId, 'receipt');
    await store.onReceipts([received, received]);
    expect(writes).toHaveBeenCalledTimes(1);
    await store.primaryPhoneMessage({ chatId, fromMe: true, timestamp: new Date(at(8)) });
    expect(writes).toHaveBeenCalledTimes(1);
    await store.primaryPhoneMessage({ chatId, fromMe: true, fromPrimaryPhone: true, timestamp: new Date(at(9)) });
    expect(writes).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith(chatId, 'state');
    await store.onGroupMessageSent(sent(1));
    expect(writes).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith(chatId, 'receipt');
    waMessageDelivery.findMany.mockResolvedValue([{ ...mergeReceipts(existing, [], sent(1))!, waMsgId: 'stanza' }]);
    await store.onGroupMessageSent(sent(2));
    expect(writes).toHaveBeenCalledTimes(3);
  });

  it('reads the whole visible page in one query and preserves unknown unread independently of the marked flag', async () => {
    const blank = { markedUnread: null, mentioned: null, pinned: null, muted: false, mutedUntil: null, archived: null, own: false };
    const $queryRaw = vi.fn(async () => [
      { ...blank, id: chatId, unreadCount: null, markedUnread: true },
      { ...blank, id: '456@g.us', unreadCount: 100, mentioned: true, own: true, hasDelivery: true, readAt: new Date(at(3)) }
    ]);
    const result = await readInboxAccountFacts({ $queryRaw } as never, [
      { chatId, bindingId: 'one', aliases: [] }, { chatId: '456@g.us', bindingId: 'two', aliases: [] }
    ]);
    expect($queryRaw).toHaveBeenCalledOnce();
    expect(result.get(chatId)).toEqual({ unreadCount: null, markedUnread: true });
    expect(result.get('456@g.us')).toEqual({ unreadCount: 100, delivery: 'read', mentioned: true });
  });

  it('distinguishes a missing delivery row from a row with an unconfirmed receipt', async () => {
    const stages = [
      { id: 'unknown', hasDelivery: false, deliveredAt: null, readAt: null },
      { id: 'sent', hasDelivery: true, deliveredAt: null, readAt: null },
      { id: 'delivered', hasDelivery: true, deliveredAt: new Date(at(2)), readAt: null },
      { id: 'read', hasDelivery: true, deliveredAt: new Date(at(2)), readAt: new Date(at(3)) }
    ];
    const db = {
      waMessageDelivery: { findMany: vi.fn().mockResolvedValue(stages.slice(1).map(row => ({ ...row, waMsgId: row.id }))) },
      $queryRaw: vi.fn().mockResolvedValue(stages.map(row => ({
        ...row, own: true, markedUnread: null, mentioned: null, pinned: null, muted: null, archived: null
      })))
    } as never;
    const transcript = await transcriptDelivery(db, 'account', stages.map(({ id }) => ({ searchDocumentId: id, waMsgId: id })));
    expect([...transcript]).toEqual([['sent', 'sent'], ['delivered', 'delivered'], ['read', 'read']]);
    const inbox = await readInboxAccountFacts(db, stages.map(({ id }) => ({ chatId: id, bindingId: 'account', aliases: [] })), false);
    expect([...inbox]).toEqual([['unknown', {}], ['sent', { delivery: 'sent' }],
      ['delivered', { delivery: 'delivered' }], ['read', { delivery: 'read' }]]);
  });

  it('keeps JSON input bound when composing the PostgreSQL EXPLAIN statement', () => {
    const query = inboxAccountFactsQuery([{ chatId: '123@g.us', bindingId: 'account', aliases: ['quoted"identifier@lid'] }]);
    const explain = Prisma.sql`EXPLAIN (COSTS OFF) ${query}`;
    expect(explain.text).toBe('EXPLAIN (COSTS OFF) ' + query.text);
    expect(explain.values).toEqual(query.values);
    expect(JSON.parse(String(explain.values[0]))[0].addresses).toContain('quoted"identifier@lid');
  });

  it('only reads crew-wide message ranges for the unread filter', async () => {
    const $queryRaw = vi.fn(async (_strings: TemplateStringsArray | Prisma.Sql, ..._values: unknown[]) => []);
    const db = { $queryRaw } as never;
    const chats = [{ chatId, bindingId: 'one', aliases: ['999@lid'] }];
    await readInboxListState(db, chats, false);
    await readInboxListState(db, chats, true);
    await readInboxAccountFacts(db, chats, false);
    const queries = $queryRaw.mock.calls.map(([strings, ...values]) => ('sql' in strings ? strings : Prisma.sql(strings, ...values)).sql);
    expect(queries[0]).toContain('JOIN "WaChatState"');
    expect(queries[0]).not.toContain('FROM "WaMessage"');
    expect(queries[1]).toContain('FROM "WaMessage"');
    expect(queries[2]).not.toContain('FROM "WaMessage"');
    expect(queries[2]).toContain('WaMessageDelivery');
  });

});

describe('strict inbox count cache', () => {
  it('joins callers, partitions by scope, and forgets a count even if deletion overlaps its query', async () => {
    let now = 0;
    let complete!: (value: number) => void;
    const slow = vi.fn(() => new Promise<number>(resolve => { complete = resolve; }));
    const cache = createKeyedResultCache<number>({ ttlMs: 30_000, now: () => now, staleWhileRevalidate: false });
    const inFlight = cache.get('crew one', slow);
    expect(cache.get('crew one', slow)).toBe(inFlight);
    expect(slow).toHaveBeenCalledOnce();
    expect(await cache.get('crew two', async () => 4)).toBe(4);
    cache.clear();
    complete(20);
    expect(await inFlight).toBe(20);
    expect(await cache.get('crew one', async () => 2)).toBe(2);
    now = 29_999;
    expect(await cache.get('crew one', async () => 3)).toBe(2);
    now++;
    expect(await cache.get('crew one', async () => 3)).toBe(3);
  });
});
