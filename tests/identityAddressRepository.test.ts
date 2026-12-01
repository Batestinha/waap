import { describe, expect, it, vi } from 'vitest';
import type { Prisma, PrismaClient, WaIdentity } from '@prisma/client';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import {
  ALIAS_TOUCH_INTERVAL_MS,
  IdentityAddressConflictError,
  IdentityRepository
} from '../src/platform/identity/identityRepository';

describe('IdentityAddressService repository integration', () => {
  it('finds identities by primary wid or alias wid', async () => {
    const db = identityDb({
      identities: [identity({ id: 'owner-id', wid: 'owner@c.us' })],
      aliases: [{ identityId: 'owner-id', wid: 'owner-device@lid' }]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.findByWid('owner@c.us')).resolves.toMatchObject({ id: 'owner-id' });
    await expect(resolver.findByWid('owner-device@lid')).resolves.toMatchObject({ id: 'owner-id' });
  });

  it('normalizes a durable device-scoped WID inside the authoritative persisted lookup', async () => {
    const db = identityDb({
      identities: [identity({ id: 'voter-id', wid: '351900000001@c.us' })],
      aliases: [{ identityId: 'voter-id', wid: '219606660714619@lid' }]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.findByWid('219606660714619:46@lid')).resolves.toMatchObject({
      id: 'voter-id'
    });
  });

  it('resolves an observed device address to the persisted stable principal', async () => {
    const db = identityDb({
      identities: [identity({ id: 'owner-id', wid: 'owner@c.us' })],
      aliases: [
        { identityId: 'owner-id', wid: 'owner@c.us' },
        { identityId: 'owner-id', wid: 'owner-device@lid' }
      ]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.resolveStableIdentity('owner-device@lid')).resolves.toMatchObject({
      identityId: 'owner-id',
      canonicalWid: 'owner@c.us',
      deliveryChatId: 'owner-device@lid'
    });
  });

  it('returns the same stable identity id for every observed address of one principal', async () => {
    const db = identityDb({
      identities: [identity({ id: 'owner-id', wid: 'owner@c.us' })],
      aliases: [
        { identityId: 'owner-id', wid: 'owner@c.us' },
        { identityId: 'owner-id', wid: 'owner-device@lid' }
      ]
    });
    const resolver = new IdentityAddressService(db);

    const [device, phone] = await Promise.all([
      resolver.resolveStableIdentity('owner-device@lid'),
      resolver.resolveStableIdentity('owner@c.us')
    ]);
    expect(device.identityId).toBe('owner-id');
    expect(phone.identityId).toBe('owner-id');
  });

  it('matches configured accounts by authoritative identity across phone and LID addresses', async () => {
    const db = identityDb({
      identities: [identity({ id: 'bot-id', wid: '351999000101@c.us' })],
      aliases: [
        { identityId: 'bot-id', wid: '351999000101@c.us' },
        { identityId: 'bot-id', wid: '118000720031768@lid' }
      ]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.matchConfiguredAccount({
      wid: '351999000101@c.us',
      phoneNumber: '351999000101'
    }, '118000720031768@lid')).resolves.toEqual({
      ok: true,
      identityId: 'bot-id',
      accountWid: '351999000101@c.us',
      phoneNumber: '351999000101'
    });
  });

  it('resolves durable principals by identity id without deriving them from a stored wid', async () => {
    const db = identityDb({
      identities: [identity({ id: 'owner-id', wid: 'owner-device@lid', displayName: ' Owner ' })],
      aliases: [
        { identityId: 'owner-id', wid: 'owner-device@lid' },
        { identityId: 'owner-id', wid: '351900000000@c.us' }
      ]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.resolveStableIdentityById('owner-id')).resolves.toMatchObject({
      identityId: 'owner-id',
      canonicalWid: '351900000000@c.us',
      deliveryChatId: 'owner-device@lid',
      dedupeKey: 'identity:owner-id',
      displayName: 'Owner'
    });
    await expect(resolver.resolveStableIdentityById('missing-id')).rejects.toThrow(
      'Authoritative identity missing-id is unavailable.'
    );
  });

  it('batch-resolves persisted contact identities without probing or mutating WhatsApp state', async () => {
    const db = identityDb({
      identities: [
        identity({ id: 'phone-id', wid: '351900000001@c.us', displayName: 'Phone contact' }),
        identity({ id: 'lid-id', wid: '219606660714619@lid' })
      ],
      aliases: [
        { identityId: 'phone-id', wid: '351900000001@s.whatsapp.net' },
        { identityId: 'lid-id', wid: '219606660714619@lid' }
      ]
    });
    const getContactAliases = vi.fn(async () => ['unexpected@lid']);
    const resolver = new IdentityAddressService(db);
    resolver.bindSource({ getContactAliases });

    const matches = await resolver.resolvePersistedStableIdentities([
      '351900000001@s.whatsapp.net',
      '219606660714619:46@lid',
      'unknown@lid'
    ], 'web');

    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({
      wid: '351900000001@s.whatsapp.net',
      resolution: {
        identityId: 'phone-id',
        deliveryChatId: '351900000001@c.us',
        displayName: 'Phone contact'
      }
    });
    expect(matches[1]).toMatchObject({
      wid: '219606660714619:46@lid',
      resolution: {
        identityId: 'lid-id',
        deliveryChatId: '219606660714619@lid'
      }
    });
    expect(getContactAliases).not.toHaveBeenCalled();
  });

  it('creates and resolves an explicitly validated platform system principal', async () => {
    const db = identityDb({ identities: [], aliases: [] });
    const resolver = new IdentityAddressService(db);

    const created = await resolver.ensureIdentity('operator-console@system', 'Operator Console');

    expect(created).toMatchObject({
      wid: 'operator-console@system',
      displayName: 'Operator Console'
    });
    await expect(resolver.resolveStableIdentity('operator-console@system')).resolves.toMatchObject({
      identityId: created.id,
      canonicalWid: 'operator-console@system'
    });
    await expect(resolver.ensureIdentity('invalid@internal')).rejects.toThrow(
      'Authoritative identity is unavailable'
    );
  });

  it('fails closed when the same WID is split between a primary and another identity alias', async () => {
    const db = identityDb({
      identities: [
        identity({ id: 'primary-owner', wid: '351900000001@c.us' }),
        identity({ id: 'alias-owner', wid: 'alias-owner@lid' })
      ],
      aliases: [{ identityId: 'alias-owner', wid: '351900000001@c.us' }]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.findByWid('351900000001@c.us')).rejects.toThrow(
      'belong to multiple principals (alias-owner, primary-owner)'
    );
    await expect(resolver.findByWid('351900000001@s.whatsapp.net')).rejects.toThrow(
      'belong to multiple principals (alias-owner, primary-owner)'
    );
  });
});

describe('IdentityRepository.rememberAliases write avoidance', () => {
  const now = new Date('2026-11-10T01:00:00.000Z');

  function spiedDb(aliasLastSeenAt: Date, extra: { primaryOfOther?: boolean } = {}) {
    const db = identityDb({
      identities: [
        identity({ id: 'member-id', wid: '351900000002@c.us' }),
        ...(extra.primaryOfOther ? [identity({ id: 'other-id', wid: '219606660714620@lid' })] : [])
      ],
      aliases: [
        { identityId: 'member-id', wid: '351900000002@c.us', kind: 'c.us', lastSeenAt: aliasLastSeenAt },
        { identityId: 'member-id', wid: '219606660714620@lid', kind: 'lid', lastSeenAt: aliasLastSeenAt }
      ]
    }) as unknown as {
      $executeRaw: (...args: unknown[]) => Promise<number>;
      waIdentityAlias: { update: (...args: unknown[]) => Promise<unknown> };
    };
    const locks = vi.spyOn(db, '$executeRaw');
    const updates = vi.spyOn(db.waIdentityAlias, 'update');
    return { db: db as unknown as PrismaClient, locks, updates };
  }
  const aliases = [
    { wid: '351900000002@c.us', kind: 'c.us' },
    { wid: '219606660714620@lid', kind: 'lid' }
  ];

  it('skips the locked transaction when every alias is already current', async () => {
    const { db, locks, updates } = spiedDb(new Date(now.getTime() - 5 * 60_000));
    await new IdentityRepository(db).rememberAliases('member-id', aliases, now);
    expect(locks).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
  });

  it('still refreshes aliases whose lastSeenAt is older than the touch interval', async () => {
    const { db, locks, updates } = spiedDb(new Date(now.getTime() - ALIAS_TOUCH_INTERVAL_MS - 1));
    await new IdentityRepository(db).rememberAliases('member-id', aliases, now);
    expect(locks).toHaveBeenCalled();
    expect(updates).toHaveBeenCalledTimes(2);
  });

  it('takes the locked path when the kind would change', async () => {
    const { db, updates } = spiedDb(new Date(now.getTime() - 60_000));
    await new IdentityRepository(db).rememberAliases('member-id', [{ wid: '219606660714620@lid', kind: 'lid-device' }], now);
    expect(updates).toHaveBeenCalledTimes(1);
  });

  it('keeps failing closed when another identity owns an address as its primary wid', async () => {
    const { db } = spiedDb(new Date(now.getTime() - 60_000), { primaryOfOther: true });
    await expect(new IdentityRepository(db).rememberAliases('member-id', aliases, now))
      .rejects.toBeInstanceOf(IdentityAddressConflictError);
  });
});

function identity(input: { id: string; wid: string; displayName?: string | null }): WaIdentity {
  return {
    id: input.id,
    wid: input.wid,
    displayName: input.displayName ?? null,
    firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
  };
}

function identityDb(input: {
  identities: WaIdentity[];
  aliases: Array<{ identityId: string; wid: string; kind?: string | null; source?: string | null; lastSeenAt?: Date }>;
}): PrismaClient {
  const aliases = input.aliases.map((alias, index) => ({ ...alias, id: `alias-${index + 1}` }));
  const db = {
    $transaction: async <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) => {
      return await callback(db as unknown as Prisma.TransactionClient);
    },
    $executeRaw: async () => 1,
    waIdentity: {
      findMany: async (args: {
        where: {
          wid?: { in: string[] };
          OR?: Array<{
            wid?: { in: string[] };
            aliases?: { some: { wid: { in: string[] } } };
          }>;
        };
        include?: { aliases?: unknown };
      }) => {
        if (args.where.OR) {
          const primaryWids = args.where.OR.flatMap((clause) => clause.wid?.in ?? []);
          const aliasWids = args.where.OR.flatMap((clause) => clause.aliases?.some.wid.in ?? []);
          const matchingAliasIdentityIds = new Set(aliases
            .filter((alias) => aliasWids.includes(alias.wid))
            .map((alias) => alias.identityId));
          return input.identities
            .filter((identityRow) => (
              primaryWids.includes(identityRow.wid) || matchingAliasIdentityIds.has(identityRow.id)
            ))
            .map((row) => ({
              ...row,
              aliases: aliases
                .filter((alias) => alias.identityId === row.id)
                .map((alias) => ({ wid: alias.wid }))
            }));
        }
        return input.identities
          .filter((identityRow) => (args.where.wid?.in ?? []).includes(identityRow.wid))
          .map((row) => ({ id: row.id }));
      },
      findUnique: async (args: { where: { id?: string; wid?: string }; include?: { aliases?: unknown } }) => {
        const row = args.where.id
          ? input.identities.find((identityRow) => identityRow.id === args.where.id)
          : input.identities.find((identityRow) => identityRow.wid === args.where.wid);
        if (!row) {
          return null;
        }
        return args.include?.aliases
          ? { ...row, aliases: aliases.filter((alias) => alias.identityId === row.id).map((alias) => ({ wid: alias.wid })) }
          : row;
      },
      update: async (args: { where: { id: string }; data: Partial<WaIdentity> }) => {
        const row = input.identities.find((candidate) => candidate.id === args.where.id);
        if (!row) throw new Error(`Unknown identity ${args.where.id}`);
        Object.assign(row, args.data);
        return row;
      },
      create: async (args: { data: { wid: string; displayName?: string | null } }) => {
        const row = identity({
          id: `identity-${input.identities.length + 1}`,
          wid: args.data.wid,
          ...(args.data.displayName !== undefined ? { displayName: args.data.displayName } : {})
        });
        input.identities.push(row);
        return row;
      }
    },
    waIdentityAlias: {
      findMany: async (args: { where: { wid: { in: string[] } } }) => {
        return aliases
          .filter((row) => args.where.wid.in.includes(row.wid))
          .map((row) => ({
            wid: row.wid,
            identityId: row.identityId,
            kind: row.kind ?? null,
            source: row.source ?? null,
            lastSeenAt: row.lastSeenAt
          }));
      },
      findUnique: async (args: { where: { wid: string } }) => {
        return aliases.find((row) => row.wid === args.where.wid) ?? null;
      },
      update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const alias = aliases.find((row) => row.id === args.where.id);
        if (!alias) throw new Error(`Unknown alias ${args.where.id}`);
        Object.assign(alias, args.data);
        return alias;
      },
      create: async (args: { data: { identityId: string; wid: string } }) => {
        const alias = { ...args.data, id: `alias-${aliases.length + 1}` };
        aliases.push(alias);
        return alias;
      }
    }
  };
  return db as unknown as PrismaClient;
}
