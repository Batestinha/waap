import { describe, expect, it } from 'vitest';
import { joinCommunityUnit, leaveCommunityUnit, ownGroupUnitId } from '../src/platform/governance/units/unitMembership';

interface UnitRow { id: string; kind: string; name: string; rootChatId: string | null; whatsAppAccountId: string | null }
interface UnitChatRow { id: string; unitId: string; chatId: string; origin: string; derivedByPluginId: string | null }

function fakeDb(input: { units: UnitRow[]; chats: UnitChatRow[]; actedIn?: string[] }) {
  const { units, chats } = input;
  return {
    units, chats,
    unit: {
      findUnique: async ({ where }: { where: { id: string } }) => units.find((unit) => unit.id === where.id) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Partial<UnitRow> }) => Object.assign(units.find((unit) => unit.id === where.id)!, data),
      upsert: async ({ where, create }: { where: { id: string }; create: UnitRow }) => units.find((unit) => unit.id === where.id) ?? (units.push(create), create)
    },
    unitChat: {
      findUnique: async ({ where }: { where: { chatId: string } }) => chats.find((chat) => chat.chatId === where.chatId) ?? null,
      update: async ({ where, data }: { where: { chatId: string }; data: Partial<UnitChatRow> }) => Object.assign(chats.find((chat) => chat.chatId === where.chatId)!, data),
      upsert: async ({ where, create, update }: { where: { chatId: string }; create: UnitChatRow; update: Partial<UnitChatRow> }) => {
        const row = chats.find((chat) => chat.chatId === where.chatId);
        if (row) return Object.assign(row, update);
        chats.push({ ...create, derivedByPluginId: create.derivedByPluginId ?? null }); return create;
      },
      delete: async ({ where }: { where: { chatId: string } }) => { chats.splice(chats.findIndex((chat) => chat.chatId === where.chatId), 1); },
      create: async ({ data }: { data: UnitChatRow }) => { chats.push({ ...data, derivedByPluginId: data.derivedByPluginId ?? null }); return data; }
    },
    unitCoverage: { findFirst: async ({ where }: { where: { group: { chatId: string } } }) => (input.actedIn ?? []).includes(where.group.chatId) ? { id: 'link' } : null },
    groupRegistry: { findFirst: async () => ({ displayName: 'Group 2', binding: { whatsAppAccountId: 'acc' } }) }
  };
}

const governor = 'official.community-governor';

describe('community units under Community Governor', () => {
  it('makes the root\'s unit the community and moves a child out of its own group unit', async () => {
    const db = fakeDb({
      units: [{ id: 'u-root', kind: 'GROUP', name: 'Walking club', rootChatId: null, whatsAppAccountId: 'acc' },
        { id: 'u-child', kind: 'GROUP', name: 'Group 2', rootChatId: 'child@g.us', whatsAppAccountId: 'acc' }],
      chats: [{ id: 'c1', unitId: 'u-root', chatId: 'root@g.us', origin: 'DIRECT', derivedByPluginId: null },
        { id: 'c2', unitId: 'u-child', chatId: 'child@g.us', origin: 'DIRECT', derivedByPluginId: null }]
    });
    expect(await joinCommunityUnit(db as never, { rootChatId: 'root@g.us', childChatId: 'child@g.us', pluginId: governor }))
      .toEqual({ kind: 'joined', unitId: 'u-root', fromUnitId: 'u-child' });
    expect(db.units[0]).toEqual(expect.objectContaining({ kind: 'COMMUNITY', rootChatId: 'root@g.us' }));
    expect(db.chats).toEqual([
      expect.objectContaining({ chatId: 'root@g.us', origin: 'ROOT' }),
      expect.objectContaining({ chatId: 'child@g.us', unitId: 'u-root', origin: 'GOVERNOR_DERIVED', derivedByPluginId: governor })
    ]);
    expect(await joinCommunityUnit(db as never, { rootChatId: 'root@g.us', childChatId: 'child@g.us', pluginId: governor }))
      .toEqual({ kind: 'unchanged', unitId: 'u-root' });
  });

  it('never moves another community\'s root, and does nothing for a root without a unit', async () => {
    const db = fakeDb({
      units: [{ id: 'u-a', kind: 'COMMUNITY', name: 'A', rootChatId: 'a@g.us', whatsAppAccountId: 'acc' },
        { id: 'u-b', kind: 'COMMUNITY', name: 'B', rootChatId: 'b@g.us', whatsAppAccountId: 'acc' }],
      chats: [{ id: 'c1', unitId: 'u-a', chatId: 'a@g.us', origin: 'ROOT', derivedByPluginId: null },
        { id: 'c2', unitId: 'u-b', chatId: 'b@g.us', origin: 'ROOT', derivedByPluginId: null }]
    });
    expect(await joinCommunityUnit(db as never, { rootChatId: 'a@g.us', childChatId: 'b@g.us', pluginId: governor })).toEqual({ kind: 'unchanged', unitId: 'u-b' });
    expect(await joinCommunityUnit(db as never, { rootChatId: 'none@g.us', childChatId: 'x@g.us', pluginId: governor })).toEqual({ kind: 'unchanged', unitId: null });
  });

  it('gives a child that leaves its own group unit back, with the same id, while a bot still acts there', async () => {
    const own = ownGroupUnitId('child@g.us');
    const db = fakeDb({
      units: [{ id: 'u-root', kind: 'COMMUNITY', name: 'Walking club', rootChatId: 'root@g.us', whatsAppAccountId: 'acc' }],
      chats: [{ id: 'c1', unitId: 'u-root', chatId: 'root@g.us', origin: 'ROOT', derivedByPluginId: null },
        { id: 'c2', unitId: 'u-root', chatId: 'child@g.us', origin: 'GOVERNOR_DERIVED', derivedByPluginId: governor },
        { id: 'c3', unitId: 'u-root', chatId: 'other@g.us', origin: 'GOVERNOR_DERIVED', derivedByPluginId: 'someone.else' }],
      actedIn: ['child@g.us']
    });
    expect(await leaveCommunityUnit(db as never, { rootChatId: 'root@g.us', childChatId: 'other@g.us', pluginId: governor }))
      .toEqual({ kind: 'unchanged', unitId: 'u-root' });
    expect(await leaveCommunityUnit(db as never, { rootChatId: 'root@g.us', childChatId: 'child@g.us', pluginId: governor }))
      .toEqual({ kind: 'left', unitId: 'u-root', toUnitId: own });
    expect(db.chats.find((chat) => chat.chatId === 'child@g.us')).toEqual(expect.objectContaining({ unitId: own, origin: 'DIRECT' }));
    expect(db.units.find((unit) => unit.id === own)).toEqual(expect.objectContaining({ kind: 'GROUP', name: 'Group 2', rootChatId: 'child@g.us' }));
  });
});
