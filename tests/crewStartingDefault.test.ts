import { describe, expect, it, vi } from 'vitest';
import {
  applyStartingDefault,
  captureStartingDefault,
  parseStartingDefault,
  planStartingDefault
} from '../src/platform/governance/crews/crewStartingDefault';

interface Group { id: string; bindingId: string; chatId: string; standsAside: boolean; profiles: Array<{ botProfileId: string; directlyAttached: boolean }> }
interface PrivateRow { bindingId: string; identityId: string; botProfileId: string | null; origin?: string }

function fakeDb(groups: Group[], privateRows: PrivateRow[], liveProfiles: string[]) {
  return {
    groupRegistry: {
      findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string; chatId?: { in: string[] } } }) => groups
        .filter((group) => group.bindingId === where.runtimeBindingId && (!where.chatId || where.chatId.in.includes(group.chatId)))
        .map((group) => ({ id: group.id, chatId: group.chatId, standsAside: group.standsAside,
          chatProfiles: group.profiles.filter((link) => link.directlyAttached).map(({ botProfileId }) => ({ botProfileId })),
          _count: { chatProfiles: group.profiles.length } }))),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { standsAside: boolean } }) => {
        groups.find((group) => group.id === where.id)!.standsAside = data.standsAside;
      })
    },
    chatProfile: { createMany: vi.fn(async ({ data }: { data: Array<{ botProfileId: string; groupId: string }> }) => {
      for (const row of data) groups.find((group) => group.id === row.groupId)!.profiles.push({ botProfileId: row.botProfileId, directlyAttached: true });
      return { count: data.length };
    }) },
    privateChatProfile: {
      findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string; identityId?: { in: string[] } } }) => privateRows
        .filter((row) => row.bindingId === where.runtimeBindingId && (!where.identityId || where.identityId.in.includes(row.identityId)))
        .map((row) => ({ identityId: row.identityId, botProfileId: row.botProfileId }))),
      createMany: vi.fn(async ({ data }: { data: Array<{ runtimeBindingId: string; identityId: string; botProfileId: string | null; origin: string }> }) => {
        for (const row of data) privateRows.push({ bindingId: row.runtimeBindingId, identityId: row.identityId, botProfileId: row.botProfileId, origin: row.origin });
        return { count: data.length };
      })
    },
    botProfile: { findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => liveProfiles.includes(id)).map((id) => ({ id }))) }
  };
}

describe('crew starting default', () => {
  it('captures a bot\'s own choices: direct chat profiles, stand-asides and private chats', async () => {
    const db = fakeDb([
      { id: 'g1', bindingId: 'mag', chatId: 'a@g.us', standsAside: false, profiles: [{ botProfileId: 'walk', directlyAttached: true }] },
      { id: 'g2', bindingId: 'mag', chatId: 'b@g.us', standsAside: false, profiles: [{ botProfileId: 'walk', directlyAttached: false }] },
      { id: 'g3', bindingId: 'mag', chatId: 'c@g.us', standsAside: true, profiles: [] }
    ], [
      { bindingId: 'mag', identityId: 'ana', botProfileId: 'help' },
      { bindingId: 'mag', identityId: 'ana', botProfileId: 'coach' },
      { bindingId: 'mag', identityId: 'rui', botProfileId: null }
    ], []);
    const captured = await captureStartingDefault(db as never, 'mag', 'op', new Date('2026-12-09T17:00:00Z'));
    expect(captured).toEqual({
      capturedFrom: 'mag', capturedAt: '2026-12-09T17:00:00.000Z', capturedBy: 'op',
      chats: [{ chatId: 'a@g.us', botProfileId: 'walk' }, { chatId: 'c@g.us', botProfileId: null }],
      people: [{ identityId: 'ana', botProfileIds: ['help', 'coach'] }, { identityId: 'rui', botProfileIds: null }]
    });
    expect(parseStartingDefault(JSON.parse(JSON.stringify(captured)))).toEqual(captured);
  });

  it('adds only what a bot has no choice for yet, and leaves out deleted profiles', async () => {
    const groups: Group[] = [
      { id: 'n1', bindingId: 'giz', chatId: 'a@g.us', standsAside: false, profiles: [] },
      { id: 'n2', bindingId: 'giz', chatId: 'b@g.us', standsAside: false, profiles: [{ botProfileId: 'own', directlyAttached: true }] },
      { id: 'n3', bindingId: 'giz', chatId: 'c@g.us', standsAside: false, profiles: [] },
      { id: 'n4', bindingId: 'giz', chatId: 'd@g.us', standsAside: false, profiles: [] }
    ];
    const privateRows: PrivateRow[] = [{ bindingId: 'giz', identityId: 'rui', botProfileId: 'mine' }];
    const db = fakeDb(groups, privateRows, ['walk', 'help']);
    const plan = await planStartingDefault(db as never, {
      capturedFrom: 'mag', capturedAt: '', capturedBy: 'op',
      chats: [{ chatId: 'a@g.us', botProfileId: 'walk' }, { chatId: 'b@g.us', botProfileId: 'walk' },
        { chatId: 'c@g.us', botProfileId: null }, { chatId: 'd@g.us', botProfileId: 'gone' }, { chatId: 'x@g.us', botProfileId: 'walk' }],
      people: [{ identityId: 'ana', botProfileIds: ['help', 'gone'] }, { identityId: 'rui', botProfileIds: null }, { identityId: 'eva', botProfileIds: ['gone'] }]
    }, 'giz');
    expect(plan).toEqual({ bindingId: 'giz',
      chats: [{ groupId: 'n1', chatId: 'a@g.us', botProfileId: 'walk' }, { groupId: 'n3', chatId: 'c@g.us', botProfileId: null }],
      people: [{ identityId: 'ana', botProfileIds: ['help'] }] });

    expect(await applyStartingDefault(db as never, plan)).toEqual({ chats: 2, people: 1 });
    expect(groups[0]!.profiles).toEqual([{ botProfileId: 'walk', directlyAttached: true }]);
    expect(groups[2]!.standsAside).toBe(true);
    expect(privateRows).toContainEqual({ bindingId: 'giz', identityId: 'ana', botProfileId: 'help', origin: 'CREW_DEFAULT' });
    expect(await planStartingDefault(db as never, { capturedFrom: 'mag', capturedAt: '', capturedBy: 'op',
      chats: [{ chatId: 'a@g.us', botProfileId: 'walk' }], people: [{ identityId: 'ana', botProfileIds: ['help'] }] }, 'giz'))
      .toEqual({ bindingId: 'giz', chats: [], people: [] });
  });
});
