import { describe, expect, it, vi } from 'vitest';
import { canaryFixtureChats, chatFixtureStatus, createdChatId, readChatFixtureMarks, setChatFixture } from '../src/platform/governance/units/chatFixtures';
import { dismantledChats } from '../src/platform/governance/units/chatDepartures';

describe('the WABP fixture flag (12-10)', () => {
  const marks = new Map([
    ['root@g.us', { fixture: true, source: 'operator' as const, markedAt: '' }],
    ['kept@g.us', { fixture: false, source: 'operator' as const, markedAt: '' }]
  ]);
  const canary = new Set(['canary@g.us', 'kept@g.us']);

  it('takes the chat\'s own mark, else its community main group\'s, else the canary\'s groups, else production', () => {
    expect(chatFixtureStatus('root@g.us', { marks, rootChatId: 'root@g.us', canary })).toEqual({ fixture: true, reason: 'marked', source: 'operator' });
    expect(chatFixtureStatus('child@g.us', { marks, rootChatId: 'root@g.us', canary })).toEqual({ fixture: true, reason: 'community', source: 'operator' });
    // A production mark wins over the canary's list and over its community.
    expect(chatFixtureStatus('kept@g.us', { marks, rootChatId: 'root@g.us', canary })).toEqual({ fixture: false, reason: 'marked', source: 'operator' });
    expect(chatFixtureStatus('canary@g.us', { marks, canary })).toEqual({ fixture: true, reason: 'canary', source: null });
    expect(chatFixtureStatus('other@g.us', { marks, rootChatId: null, canary })).toEqual({ fixture: false, reason: null, source: null });
  });

  it('stores one platform setting per chat, and inherit removes it', async () => {
    const db = { botSetting: { upsert: vi.fn(async () => ({})), deleteMany: vi.fn(async () => ({ count: 1 })) } };
    await setChatFixture(db as never, { chatId: 'g@g.us', fixture: true, source: 'creation', now: new Date('2026-12-10T13:00:00.000Z') });
    expect(db.botSetting.upsert).toHaveBeenCalledWith({
      where: { key: 'chat.fixture/g@g.us' },
      create: { key: 'chat.fixture/g@g.us', valueJson: { fixture: true, source: 'creation', markedAt: '2026-12-10T13:00:00.000Z' },
        description: 'WABP fixture flag: whether this chat is a test group' },
      update: { valueJson: { fixture: true, source: 'creation', markedAt: '2026-12-10T13:00:00.000Z' } }
    });
    await setChatFixture(db as never, { chatId: 'g@g.us', fixture: null, source: 'operator' });
    expect(db.botSetting.deleteMany).toHaveBeenCalledWith({ where: { key: 'chat.fixture/g@g.us' } });
  });

  it('reads marks for given chats or all of them, skipping malformed rows', async () => {
    const findMany = vi.fn(async () => [
      { key: 'chat.fixture/a@g.us', valueJson: { fixture: true, source: 'grandfathered', markedAt: 'x' } },
      { key: 'chat.fixture/b@g.us', valueJson: { nope: 1 } }
    ]);
    const read = await readChatFixtureMarks({ botSetting: { findMany } } as never, ['a@g.us', 'a@g.us', 'b@g.us']);
    expect([...read]).toEqual([['a@g.us', { fixture: true, source: 'grandfathered', markedAt: 'x' }]]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { key: { in: ['chat.fixture/a@g.us', 'chat.fixture/b@g.us'] } } }));
    await readChatFixtureMarks({ botSetting: { findMany } } as never);
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { key: { startsWith: 'chat.fixture/' } } }));
    expect((await readChatFixtureMarks({ botSetting: { findMany } } as never, [])).size).toBe(0);
  });

  it('counts the canary\'s designated groups as fixtures', async () => {
    const db = { botSetting: { findUnique: vi.fn(async () => ({ valueJson: [{ sessionId: 's', groupChatId: 'c@g.us' }, { sessionId: 's', groupName: 'x' }, 'junk'] })) } };
    expect([...await canaryFixtureChats(db as never)]).toEqual(['c@g.us']);
    db.botSetting.findUnique = vi.fn(async () => null as never);
    expect((await canaryFixtureChats(db as never)).size).toBe(0);
  });

  it('finds the chat a console create made in the runtime\'s answer', () => {
    expect(createdChatId({ created: { chatId: 'new@g.us' }, group: {} })).toBe('new@g.us');
    expect(createdChatId({ result: { created: { chatId: 'new@g.us' } } })).toBe('new@g.us');
    expect(createdChatId({ created: { chatId: 'person@s.whatsapp.net' } })).toBeUndefined();
    expect(createdChatId(null)).toBeUndefined();
  });
});

describe('dismantled chats (12-10)', () => {
  it('reads the host\'s dismantle records and the console\'s dismantle controls; a community took its linked groups', async () => {
    const db = {
      auditLog: { findMany: vi.fn(async () => [
        { action: 'whatsapp.native_control.mutated', createdAt: new Date('2026-11-01T00:00:00Z'), groupId: 'g-root',
          targetJson: { chatId: 'root@g.us', controlId: 'community.dismantle', runtimeBindingId: 'mag' } },
        { action: 'whatsapp.native_control.mutated', createdAt: new Date('2026-11-02T00:00:00Z'), groupId: null,
          targetJson: { chatId: 'solo@g.us', controlId: 'group.dismantle' } },
        { action: 'group.dismantled', createdAt: new Date('2026-12-10T12:00:00Z'), groupId: 'g-ev', targetJson: { chatId: 'ev@g.us' } },
        { action: 'group.dismantled', createdAt: new Date('2026-12-10T12:00:00Z'), groupId: null, targetJson: { nope: true } }
      ]) },
      groupRegistry: { findMany: vi.fn(async () => [{ id: 'g-ev', runtimeBindingId: 'giz' }, { id: 'g-root', runtimeBindingId: 'mag' }]) },
      groupCommunityMetadata: { findMany: vi.fn(async () => [{ linkedParentChatId: 'root@g.us', group: { chatId: 'child@g.us' } }]) }
    };
    const found = await dismantledChats(db as never, ['root@g.us', 'child@g.us', 'solo@g.us', 'ev@g.us', 'other@g.us']);
    expect(Object.fromEntries([...found].map(([chatId, record]) => [chatId, [record.bindingId, record.via]]))).toEqual({
      'root@g.us': ['mag', 'group'], 'child@g.us': ['mag', 'community'], 'solo@g.us': [null, 'group'], 'ev@g.us': ['giz', 'group']
    });
    expect(db.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { OR: [
      { action: 'group.dismantled' },
      { action: 'whatsapp.native_control.mutated', targetJson: { path: ['controlId'], equals: 'group.dismantle' } },
      { action: 'whatsapp.native_control.mutated', targetJson: { path: ['controlId'], equals: 'community.dismantle' } }
    ] } }));
    expect((await dismantledChats(db as never, [])).size).toBe(0);
  });
});
