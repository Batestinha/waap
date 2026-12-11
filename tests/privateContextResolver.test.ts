import { describe, expect, it, vi } from 'vitest';
import { UnitKind } from '@prisma/client';
import {
  PRIVATE_CONTEXT_CHOICE_TTL_MS,
  PrivateContextResolver,
  decidePrivateContext,
  directUnitId,
  type PrivateContext
} from '../src/platform/governance/units/privateContextResolver';
import type { UnitResolver } from '../src/platform/governance/units/unitResolver';

interface Fixture {
  v2?: boolean;
  /** Chats this bot acts in: chat → profile, unit. */
  acting: Array<{ chatId: string; botProfileId: string; unitId: string | null }>;
  units: Array<{ id: string; kind: UnitKind; name: string }>;
  memberOf: Array<{ chatId: string; displayName: string }>;
  privateProfiles?: Array<string | null>;
  profiles: Record<string, string>;
  /** Another crew bot's setup with the person, and whether this bot wrote to them for it. */
  employer?: { acting: Fixture['acting']; memberOf: Fixture['memberOf']; privateProfiles?: Array<string | null> };
  handedOff?: boolean;
}

function setup(input: Fixture) {
  let now = 1_000_000;
  const choices = new Map<string, { unitId: string | null; botProfileId: string; expiresAt: Date }>();
  const db = {
    privateChatProfile: { findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string } }) =>
      ((where.runtimeBindingId === 'mag' ? input.employer?.privateProfiles : input.privateProfiles) ?? []).map((botProfileId) => ({ botProfileId }))) },
    identityAccessRecord: { findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string } }) =>
      (where.runtimeBindingId === 'mag' ? input.employer?.memberOf ?? [] : input.memberOf).map((group) => ({ group }))) },
    unit: { findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => input.units.filter((unit) => where.id.in.includes(unit.id))) },
    botProfile: { findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.filter((id) => input.profiles[id]).map((id) => ({ id, name: input.profiles[id]! }))) },
    privateContextChoice: {
      findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_identityId_pluginId: { identityId: string; pluginId: string } } }) =>
        choices.get(`${where.runtimeBindingId_identityId_pluginId.identityId}:${where.runtimeBindingId_identityId_pluginId.pluginId}`) ?? null),
      upsert: vi.fn(async ({ create }: { create: { identityId: string; pluginId: string; unitId: string | null; botProfileId: string; expiresAt: Date } }) => {
        choices.set(`${create.identityId}:${create.pluginId}`, { unitId: create.unitId, botProfileId: create.botProfileId, expiresAt: create.expiresAt });
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { identityId: string; pluginId: string }; data: { expiresAt: Date } }) => {
        const row = choices.get(`${where.identityId}:${where.pluginId}`);
        if (row) row.expiresAt = data.expiresAt;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { identityId: string; pluginId: string } }) => { choices.delete(`${where.identityId}:${where.pluginId}`); })
    }
  };
  const units = {
    actingChats: async (binding?: string) => (binding === 'mag' ? input.employer?.acting ?? [] : input.acting)
      .map((chat) => ({ ...chat, unitName: null, isUnitRoot: false }))
  } as unknown as UnitResolver;
  const resolver = new PrivateContextResolver(db as never, 'giz', units, () => now, async () => input.handedOff ? 'mag' : null);
  return { resolver, db, choices, advance: (ms: number) => { now += ms; } };
}

const walkingClub: Fixture = {
  acting: [
    { chatId: 'root@g.us', botProfileId: 'walking', unitId: 'unit-walking' },
    { chatId: 'g1@g.us', botProfileId: 'walking', unitId: 'unit-walking' },
    { chatId: 'g5@g.us', botProfileId: 'group5', unitId: 'unit-walking' },
    { chatId: 'chess@g.us', botProfileId: 'chess', unitId: 'unit-chess' },
    { chatId: 'other@g.us', botProfileId: 'other', unitId: 'unit-other' }
  ],
  units: [
    { id: 'unit-walking', kind: UnitKind.COMMUNITY, name: 'Walking club' },
    { id: 'unit-chess', kind: UnitKind.GROUP, name: 'Chess' },
    { id: 'unit-other', kind: UnitKind.GROUP, name: 'Other' }
  ],
  memberOf: [{ chatId: 'g1@g.us', displayName: 'Walkers 1' }, { chatId: 'chess@g.us', displayName: 'Chess night' }],
  profiles: { walking: 'Walking club', group5: 'Group 5', chess: 'Chess', other: 'Other', helpdesk: 'Help desk' }
};

describe('private contexts', () => {
  it('adds the employer\'s contexts when this worker wrote to the person for it (a crew hand-off)', async () => {
    const employer = { acting: [{ chatId: 'chess@g.us', botProfileId: 'chess', unitId: 'unit-chess' }], memberOf: [{ chatId: 'chess@g.us', displayName: 'Chess night' }] };
    const alone = setup({ ...walkingClub, memberOf: [], employer });
    expect(await alone.resolver.contextsFor('id-ana')).toEqual([]);
    const handedOff = setup({ ...walkingClub, memberOf: [], employer, handedOff: true });
    expect((await handedOff.resolver.contextsFor('id-ana')).map((context) => context.key)).toEqual(['GROUP:unit-chess:chess']);
    // This bot staying out of the person's private chat wins over the hand-off.
    const out = setup({ ...walkingClub, memberOf: [], employer, handedOff: true, privateProfiles: [null] });
    expect(await out.resolver.contextsFor('id-ana')).toEqual([]);
  });

  it('gives every profile of a community, each ungoverned group\'s profile and each private-only profile', async () => {
    const { resolver } = setup({ ...walkingClub, privateProfiles: ['helpdesk'] });
    expect(await resolver.contextsFor('id-ana')).toEqual([
      { key: 'COMMUNITY:unit-walking:group5', source: 'COMMUNITY', unitId: 'unit-walking', botProfileId: 'group5', label: 'Walking club · Group 5' },
      { key: 'COMMUNITY:unit-walking:walking', source: 'COMMUNITY', unitId: 'unit-walking', botProfileId: 'walking', label: 'Walking club · Walking club' },
      { key: 'GROUP:unit-chess:chess', source: 'GROUP', unitId: 'unit-chess', botProfileId: 'chess', label: 'Chess night' },
      { key: 'PRIVATE:helpdesk', source: 'PRIVATE', unitId: directUnitId('id-ana'), botProfileId: 'helpdesk', label: 'Help desk' }
    ]);
  });

  it('honors contexts regardless of the old flag and gives none when the bot does not act in the person\'s private chat', async () => {
    expect(await setup({ ...walkingClub, v2: false }).resolver.contextsFor('id-ana')).toEqual(await setup(walkingClub).resolver.contextsFor('id-ana'));
    expect(await setup({ ...walkingClub, privateProfiles: ['helpdesk', null] }).resolver.contextsFor('id-ana')).toEqual([]);
  });

  it('caches contexts for a minute unless invalidated', async () => {
    const { resolver, db, advance } = setup(walkingClub);
    await resolver.contextsFor('id-ana'); await resolver.contextsFor('id-ana');
    expect(db.identityAccessRecord.findMany).toHaveBeenCalledTimes(1);
    resolver.invalidate('id-ana'); await resolver.contextsFor('id-ana');
    advance(61_000); await resolver.contextsFor('id-ana');
    expect(db.identityAccessRecord.findMany).toHaveBeenCalledTimes(3);
  });
});

describe('choosing a private context', () => {
  const context = (key: string, unitId: string, botProfileId: string, source: PrivateContext['source'] = 'GROUP'): PrivateContext =>
    ({ key, unitId, botProfileId, source, label: key });

  it('dispatches a single enabling context and asks once between several', async () => {
    const { resolver } = setup(walkingClub);
    const one = context('a', 'unit-a', 'p-a');
    const two = context('b', 'unit-b', 'p-b');
    expect(await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'p', enabling: [] })).toEqual({ kind: 'none' });
    expect(await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'p', enabling: [one] })).toEqual({ kind: 'one', context: one });
    expect(await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'p', enabling: [one, two] })).toEqual({ kind: 'ask', contexts: [one, two] });
  });

  it('remembers an answer per plugin, renews it on use, and forgets it after a quiet period or when the context goes', async () => {
    const { resolver, advance, choices } = setup(walkingClub);
    const one = context('a', 'unit-a', 'p-a');
    const two = context('b', 'unit-b', 'p-b');
    await resolver.remember({ identityId: 'id-ana', pluginId: 'p', context: two });
    expect(await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'p', enabling: [one, two] })).toEqual({ kind: 'one', context: two });
    expect(await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'other', enabling: [one, two] })).toEqual({ kind: 'ask', contexts: [one, two] });
    advance(PRIVATE_CONTEXT_CHOICE_TTL_MS - 1);
    expect((await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'p', enabling: [one, two] })).kind).toBe('one');
    advance(PRIVATE_CONTEXT_CHOICE_TTL_MS - 1);
    expect((await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'p', enabling: [one, two] })).kind).toBe('one');
    advance(PRIVATE_CONTEXT_CHOICE_TTL_MS + 1);
    expect((await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'p', enabling: [one, two] })).kind).toBe('ask');
    await resolver.remember({ identityId: 'id-ana', pluginId: 'p', context: two });
    const three = context('c', 'unit-c', 'p-c');
    expect((await decidePrivateContext({ resolver, identityId: 'id-ana', pluginId: 'p', enabling: [one, three] })).kind).toBe('ask');
    expect(choices.has('id-ana:p')).toBe(false);
  });

  it('remembers a private-only profile without a unit', async () => {
    const { resolver, choices } = setup(walkingClub);
    const own = context('PRIVATE:helpdesk', directUnitId('id-ana'), 'helpdesk', 'PRIVATE');
    await resolver.remember({ identityId: 'id-ana', context: own });
    expect(choices.get('id-ana:')).toEqual(expect.objectContaining({ unitId: null, botProfileId: 'helpdesk' }));
    expect(await decidePrivateContext({ resolver, identityId: 'id-ana', enabling: [context('a', 'unit-a', 'p-a'), own] }))
      .toEqual({ kind: 'one', context: own });
  });
});
