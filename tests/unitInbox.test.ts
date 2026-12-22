import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { InboxChat } from '../src/platform/operatorConsole/crewInboxContract';
import { UnitThreads, unitMenu, type UnitSummary } from '../src/platform/operatorConsole/unitInbox';
import { unitChange } from '../src/platform/operatorConsole/unitDirectory';
import { readInboxListState } from '../src/platform/chatState/chatStateReads';

vi.mock('../src/platform/chatState/chatStateReads', () => ({ readInboxListState: vi.fn() }));

const summary = (id: string) => ({ id, bindings: ['a', 'b'] } as UnitSummary);
const person = (binding: string) => ({ id: 'alice@lid', aliases: ['alice:2@s.whatsapp.net'],
  kind: 'personal', threadBindingId: binding } as InboxChat);

describe('Management unit conversations', () => {
  it('keeps the receiving account, aliases, collisions and history distinct', () => {
    const threads = new UnitThreads();
    threads.link('one', 'a', 'alice@c.us');
    threads.link('two', 'a', 'alice@c.us');
    threads.link('one', 'old', 'alice@lid', true);
    const shared = person('a');
    expect(threads.contains(summary('one'), shared)).toBe(true);
    expect(threads.contains(summary('two'), shared)).toBe(true);
    expect(shared.shared).toBe(true);
    expect(threads.contains(summary('one'), person('b'))).toBe(false);
    expect(threads.contains(summary('unassigned'), person('b'))).toBe(true);
    expect(threads.linkedHistory.get('one')).toEqual(new Set(['old']));
    expect(threads.searchKeys(summary('one'), ['a','old']).threads).toEqual(['a|alice@c.us','old|alice@lid']);
    expect(threads.searchKeys(summary('unassigned'), ['a','b'])).toEqual({ groups: [], threads: ['a|alice@c.us'], unassigned: true });
  });

  it('deduplicates unread groups and shared private chats, follows explicit links and remembers the selection', async () => {
    const rows = ['one','two'].map(id => ({ id, name: id, kind: 'GROUP', chats: [{ chatId: id + '@g.us' }],
      authority: { crewId: 'west', crew: { name: 'West' } } }));
    const db = {
      unit: { findMany: async () => rows },
      bot: { findMany: async () => ['b','a'].map(id => ({ id, name: id, binding: { id },
        memberships: [{ crewId: 'west', position: id === 'a' ? 0 : 1 }] })) },
      $queryRaw: async () => rows.map(row => ({ unit: row.id, binding: 'b', address: 'alice@lid', direct: false })),
      botSetting: { findMany: async () => [] }, dismantledChat: { findMany: async () => [] },
      waChat: { findMany: async () => ['one@g.us','one@g.us','alice@lid','other@lid','two@g.us'].map((chatId, i) =>
        ({ chatId, runtimeBindingId: i ? 'b' : 'a', lastMessageAt: new Date(i + 1) })) }
    } as unknown as PrismaClient;
    vi.mocked(readInboxListState).mockImplementation(async (_, chats) =>
      new Map(chats.map(c => [c.chatId, { unreadCount: 1 }])));
    const menu = await unitMenu(db, {});
    expect(menu.selected).toBe('two');
    expect(menu.elsewhere).toBe(2);
    expect(menu.units.find(u => u.id === 'one')).toMatchObject({ bindings: ['a','b'], unread: 2 });
    expect((await unitMenu(db, { chatId: 'alice@lid', binding: 'b' })).matches).toEqual(['one','two']);
    expect((await unitMenu(db, { chatId: 'alice@lid', binding: 'a' })).selected).toBe('unassigned');
    expect((await unitMenu(db, { selected: 'one' })).selected).toBe('one');
    expect((await unitMenu(db, { selected: 'gone' })).selected).toBe('two');
  });

  it('rejects blank names, external pictures and oversized payloads', () => {
    const appearance = { action: 'appearance', name: 'One', unitId: 'one', revision: 1 };
    for (const invalid of [{ name: ' ' }, { avatar: 'https://example.test/a.jpg' },
      { avatar: 'data:image/jpeg;base64,/9j/' + 'a'.repeat(60000) }])
      expect(unitChange.safeParse({ ...appearance, ...invalid }).success).toBe(false);
  });
});
