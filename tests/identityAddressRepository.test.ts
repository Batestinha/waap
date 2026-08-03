import { describe, expect, it } from 'vitest';
import type { PrismaClient, WaIdentity } from '@prisma/client';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';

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

  it('expands aliases through persisted identity aliases', async () => {
    const db = identityDb({
      identities: [identity({ id: 'owner-id', wid: 'owner@c.us' })],
      aliases: [
        { identityId: 'owner-id', wid: 'owner@c.us' },
        { identityId: 'owner-id', wid: 'owner-device@lid' }
      ]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.aliasesFor('owner-device@lid')).resolves.toEqual([
      'owner-device@lid',
      'owner@c.us',
      'owner@s.whatsapp.net'
    ]);
  });

  it('matches any two refs that belong to the same identity', async () => {
    const db = identityDb({
      identities: [identity({ id: 'owner-id', wid: 'owner@c.us' })],
      aliases: [
        { identityId: 'owner-id', wid: 'owner@c.us' },
        { identityId: 'owner-id', wid: 'owner-device@lid' }
      ]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.matches('owner-device@lid', 'owner@c.us')).resolves.toBe(true);
    await expect(resolver.matches({ wid: 'owner-device@lid', aliases: [], fromMe: true }, 'owner@c.us')).resolves.toBe(true);
    await expect(resolver.matches('other@c.us', 'owner@c.us')).resolves.toBe(false);
  });
});

function identity(input: { id: string; wid: string }): WaIdentity {
  return {
    id: input.id,
    wid: input.wid,
    displayName: null,
    firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
  };
}

function identityDb(input: {
  identities: WaIdentity[];
  aliases: Array<{ identityId: string; wid: string }>;
}): PrismaClient {
  return {
    waIdentity: {
      findFirst: async (args: { where: { wid: { in: string[] } }; include?: { aliases?: unknown } }) => {
        const row = input.identities.find((identityRow) => args.where.wid.in.includes(identityRow.wid));
        if (!row) return null;
        return args.include?.aliases
          ? { ...row, aliases: input.aliases.filter((alias) => alias.identityId === row.id).map((alias) => ({ wid: alias.wid })) }
          : row;
      },
      findUnique: async (args: { where: { id?: string; wid?: string }; include?: { aliases?: unknown } }) => {
        const row = args.where.id
          ? input.identities.find((identityRow) => identityRow.id === args.where.id)
          : input.identities.find((identityRow) => identityRow.wid === args.where.wid);
        if (!row) {
          return null;
        }
        return args.include?.aliases
          ? { ...row, aliases: input.aliases.filter((alias) => alias.identityId === row.id).map((alias) => ({ wid: alias.wid })) }
          : row;
      }
    },
    waIdentityAlias: {
      findFirst: async (args: { where: { wid: { in: string[] } }; include?: { identity?: unknown } }) => {
        const alias = input.aliases.find((row) => args.where.wid.in.includes(row.wid));
        const foundIdentity = alias ? input.identities.find((row) => row.id === alias.identityId) : null;
        return alias && foundIdentity && args.include?.identity
          ? {
              ...alias,
              identity: {
                ...foundIdentity,
                aliases: input.aliases.filter((row) => row.identityId === foundIdentity.id).map((row) => ({ wid: row.wid }))
              }
            }
          : alias ?? null;
      },
      findUnique: async (args: { where: { wid: string }; include?: { identity?: boolean } }) => {
        const alias = input.aliases.find((row) => row.wid === args.where.wid);
        const foundIdentity = alias ? input.identities.find((row) => row.id === alias.identityId) : null;
        return alias && foundIdentity && args.include?.identity ? { ...alias, identity: foundIdentity } : alias ?? null;
      }
    }
  } as unknown as PrismaClient;
}
