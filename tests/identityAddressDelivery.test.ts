import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient, WaIdentity } from '@prisma/client';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';

describe('IdentityAddressService delivery authority', () => {
  it('keeps a persisted phone JID canonical and pins the known LID for whatsmeow delivery', async () => {
    const db = recipientDb({
      identities: [identity({ id: 'ivo-id', wid: '351962326736@c.us' })],
      aliases: [
        { identityId: 'ivo-id', wid: '351962326736@c.us', kind: 'c.us', source: 'primary' },
        { identityId: 'ivo-id', wid: '75570285142027@lid', kind: 'lid', source: 'primary' }
      ]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.resolve('75570285142027@lid')).resolves.toMatchObject({
      originalWid: '75570285142027@lid',
      deliveryChatId: '75570285142027@lid',
      canonicalWid: '351962326736@c.us',
      aliases: ['75570285142027@lid', '351962326736@c.us', '351962326736@s.whatsapp.net'],
      dedupeKey: 'identity:ivo-id',
      identityId: 'ivo-id'
    });
  });

  it('persists transport-discovered phone and LID aliases under one identity', async () => {
    const db = recipientDb({ identities: [], aliases: [] });
    const transport = {
      getContactAliases: vi.fn(async () => ['75570285142027@lid', '351962326736@c.us'])
    };
    const resolver = new IdentityAddressService(db);
    resolver.bindSource(transport);

    const first = await resolver.resolve('75570285142027@lid');
    const second = await resolver.resolve('351962326736@c.us');

    expect(first).toMatchObject({
      deliveryChatId: '75570285142027@lid',
      canonicalWid: '351962326736@c.us',
      aliases: ['75570285142027@lid', '351962326736@c.us', '351962326736@s.whatsapp.net']
    });
    expect(second).toMatchObject({
      deliveryChatId: '75570285142027@lid',
      canonicalWid: '351962326736@c.us',
      aliases: ['351962326736@c.us', '351962326736@s.whatsapp.net', '75570285142027@lid']
    });
    expect(second.dedupeKey).toBe(first.dedupeKey);
  });

  it('falls back to the original private WID when no aliases are known', async () => {
    const resolver = new IdentityAddressService(recipientDb({ identities: [], aliases: [] }));

    await expect(resolver.resolve('unknown@lid')).resolves.toEqual({
      originalWid: 'unknown@lid',
      deliveryChatId: 'unknown@lid',
      canonicalWid: 'unknown@lid',
      mentionWid: 'unknown@lid',
      addressBookWid: 'unknown@lid',
      lidWid: 'unknown@lid',
      phoneWids: [],
      lidWids: ['unknown@lid'],
      aliases: ['unknown@lid'],
      dedupeKey: 'wid:unknown@lid'
    });
  });

  it('projects phone-only addresses by provider while never overriding a known LID', async () => {
    const phoneOnly = new IdentityAddressService(recipientDb({ identities: [], aliases: [] }));

    await expect(phoneOnly.resolve('351962326736@c.us', 'web')).resolves.toMatchObject({
      deliveryChatId: '351962326736@c.us',
      mentionWid: '351962326736@c.us'
    });
    await expect(phoneOnly.resolve('351962326736@c.us', 'whatsmeow')).resolves.toMatchObject({
      deliveryChatId: '351962326736@s.whatsapp.net',
      mentionWid: '351962326736@s.whatsapp.net'
    });

    const withLid = new IdentityAddressService(recipientDb({
      identities: [identity({ id: 'ivo-id', wid: '351962326736@c.us' })],
      aliases: [
        { identityId: 'ivo-id', wid: '351962326736@c.us' },
        { identityId: 'ivo-id', wid: '75570285142027@lid' }
      ]
    }));
    await expect(withLid.resolve('351962326736@c.us', 'web')).resolves.toMatchObject({
      deliveryChatId: '75570285142027@lid'
    });
    await expect(withLid.resolve('351962326736@c.us', 'baileys')).resolves.toMatchObject({
      deliveryChatId: '75570285142027@lid'
    });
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

interface AliasRow {
  identityId: string;
  wid: string;
  kind?: string | null | undefined;
  source?: string | null | undefined;
  firstSeenAt?: Date | undefined;
  lastSeenAt?: Date | undefined;
}

function recipientDb(input: {
  identities: WaIdentity[];
  aliases: AliasRow[];
}): PrismaClient {
  const identities = [...input.identities];
  const aliases = input.aliases.map((alias) => ({
    ...alias,
    firstSeenAt: alias.firstSeenAt ?? new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: alias.lastSeenAt ?? new Date('2026-06-10T00:00:00.000Z')
  }));
  let identityCounter = identities.length;
  return {
    waIdentity: {
      findFirst: async (args: { where: { wid: { in: string[] } }; include?: { aliases?: unknown } }) => {
        const row = identities.find((candidate) => args.where.wid.in.includes(candidate.wid));
        if (!row) {
          return null;
        }
        return args.include?.aliases
          ? { ...row, aliases: aliases.filter((alias) => alias.identityId === row.id).map((alias) => ({ wid: alias.wid })) }
          : row;
      },
      create: async (args: { data: { wid: string; displayName?: string | null } }) => {
        identityCounter += 1;
        const row = identity({ id: `identity-${identityCounter}`, wid: args.data.wid });
        row.displayName = args.data.displayName ?? null;
        identities.push(row);
        return row;
      },
      update: async (args: { where: { id: string }; data: Partial<WaIdentity> }) => {
        const row = identities.find((candidate) => candidate.id === args.where.id);
        if (!row) {
          throw new Error(`Unknown identity ${args.where.id}`);
        }
        Object.assign(row, args.data);
        return row;
      }
    },
    waIdentityAlias: {
      findFirst: async (args: { where: { wid: { in: string[] } }; include?: { identity?: unknown } }) => {
        const alias = aliases.find((row) => args.where.wid.in.includes(row.wid));
        if (!alias) {
          return null;
        }
        const foundIdentity = identities.find((row) => row.id === alias.identityId);
        if (args.include?.identity && foundIdentity) {
          return {
            ...alias,
            identity: {
              ...foundIdentity,
              aliases: aliases.filter((row) => row.identityId === foundIdentity.id).map((row) => ({ wid: row.wid }))
            }
          };
        }
        return alias;
      },
      upsert: async (args: {
        where: { wid: string };
        create: AliasRow;
        update: Partial<AliasRow>;
      }) => {
        const existing = aliases.find((row) => row.wid === args.where.wid);
        if (existing) {
          Object.assign(existing, args.update);
          return existing;
        }
        const row = {
          ...args.create,
          firstSeenAt: args.create.firstSeenAt ?? new Date('2026-06-10T00:00:00.000Z'),
          lastSeenAt: args.create.lastSeenAt ?? new Date('2026-06-10T00:00:00.000Z')
        };
        aliases.push(row);
        return row;
      }
    }
  } as unknown as PrismaClient;
}
