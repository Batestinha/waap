import { describe, expect, it, vi } from 'vitest';
import type { Prisma, PrismaClient, WaIdentity } from '@prisma/client';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import { buildGroupParticipantIdentityEvidence } from '../src/platform/identity/groupParticipantIdentityEvidence';
import { transportCapabilitySet } from '../src/platform/transport/capabilities';
import { createTransportRouter } from '../src/platform/transport/router';
import { MockTransportAdapter } from './support/transportTypes';

describe('IdentityAddressService delivery authority', () => {
  it('verifies the member appearing in a fresh roster without resolving the rest of the community', async () => {
    const service = new IdentityAddressService(recipientDb({
      identities: [identity({ id: 'member', wid: '351910000001@c.us' })],
      aliases: [{ identityId: 'member', wid: '10001@lid', kind: 'lid', source: 'primary' }]
    }));
    const resolve = vi.spyOn(service, 'resolveStableIdentity');
    expect(await service.isParticipantInRoster('member', ['10002@lid', '10001@lid', '10003@lid'])).toBe(true);
    expect(resolve.mock.calls.map(([wid]) => wid)).toEqual(['10001@lid']);
    expect(await service.isParticipantInRoster('member', [])).toBe(false);
  });

  it('keeps a persisted phone JID canonical and pins the known LID for whatsmeow delivery', async () => {
    const db = recipientDb({
      identities: [identity({ id: 'ivo-id', wid: '351999000104@c.us' })],
      aliases: [
        { identityId: 'ivo-id', wid: '351999000104@c.us', kind: 'c.us', source: 'primary' },
        { identityId: 'ivo-id', wid: '10000000000027@lid', kind: 'lid', source: 'primary' }
      ]
    });
    const resolver = new IdentityAddressService(db);

    await expect(resolver.resolve('10000000000027@lid')).resolves.toMatchObject({
      originalWid: '10000000000027@lid',
      deliveryChatId: '10000000000027@lid',
      canonicalWid: '351999000104@c.us',
      aliases: ['10000000000027@lid', '351999000104@c.us', '351999000104@s.whatsapp.net'],
      dedupeKey: 'identity:ivo-id',
      identityId: 'ivo-id'
    });
  });

  it('persists transport-discovered phone and LID aliases under one identity', async () => {
    const db = recipientDb({ identities: [], aliases: [] });
    const transport = {
      getContactAliases: vi.fn(async () => ['10000000000027@lid', '351999000104@c.us'])
    };
    const resolver = new IdentityAddressService(db);
    resolver.bindSource(transport);

    const first = await resolver.resolve('10000000000027@lid');
    const second = await resolver.resolve('351999000104@c.us');

    expect(first).toMatchObject({
      deliveryChatId: '10000000000027@lid',
      canonicalWid: '351999000104@c.us',
      aliases: ['10000000000027@lid', '351999000104@c.us', '351999000104@s.whatsapp.net']
    });
    expect(second).toMatchObject({
      deliveryChatId: '10000000000027@lid',
      canonicalWid: '351999000104@c.us',
      aliases: ['351999000104@c.us', '351999000104@s.whatsapp.net', '10000000000027@lid']
    });
    expect(second.dedupeKey).toBe(first.dedupeKey);
  });

  it('does not create an unknown private principal without provider evidence', async () => {
    const resolver = new IdentityAddressService(recipientDb({ identities: [], aliases: [] }));

    await expect(resolver.resolveStableIdentity('unknown@lid')).rejects.toThrow(
      'provider evidence is unavailable'
    );
    await expect(resolver.findByWid('unknown@lid')).resolves.toBeNull();
  });

  it('projects phone-only addresses by provider while never overriding a known LID', async () => {
    const phoneOnly = new IdentityAddressService(recipientDb({ identities: [], aliases: [] }));
    phoneOnly.bindSource({ getContactAliases: vi.fn(async (wid) => [wid]) });

    await expect(phoneOnly.resolve('351999000104@c.us', 'web')).resolves.toMatchObject({
      deliveryChatId: '351999000104@c.us',
      mentionWid: '351999000104@c.us'
    });
    await expect(phoneOnly.resolve('351999000104@c.us', 'whatsmeow')).resolves.toMatchObject({
      deliveryChatId: '351999000104@s.whatsapp.net',
      mentionWid: '351999000104@s.whatsapp.net'
    });

    const withLid = new IdentityAddressService(recipientDb({
      identities: [identity({ id: 'ivo-id', wid: '351999000104@c.us' })],
      aliases: [
        { identityId: 'ivo-id', wid: '351999000104@c.us' },
        { identityId: 'ivo-id', wid: '10000000000027@lid' }
      ]
    }));
    await expect(withLid.resolve('351999000104@c.us', 'web')).resolves.toMatchObject({
      deliveryChatId: '10000000000027@lid'
    });
    await expect(withLid.resolve('351999000104@c.us', 'baileys')).resolves.toMatchObject({
      deliveryChatId: '10000000000027@lid'
    });
  });

  it('addresses group participant IQs like delivery, by the preferred address', async () => {
    const resolver = new IdentityAddressService(recipientDb({
      identities: [identity({ id: 'ivo-id', wid: '351999000104@c.us' })],
      aliases: [
        { identityId: 'ivo-id', wid: '351999000104@c.us' },
        { identityId: 'ivo-id', wid: '10000000000027@lid' }
      ]
    }));

    await expect(resolver.resolveDeliveryAddress('10000000000027@lid', 'whatsmeow'))
      .resolves.toBe('10000000000027@lid');
    await expect(resolver.resolveGroupParticipantAddress('351999000104@c.us', 'whatsmeow'))
      .resolves.toBe('10000000000027@lid');
    await expect(resolver.resolveGroupParticipantAddress('120363000000000001@g.us', 'whatsmeow'))
      .resolves.toBe('120363000000000001@g.us');
  });

  it('addresses a LID-only group participant by its LID', async () => {
    const resolver = new IdentityAddressService(recipientDb({
      identities: [identity({ id: 'lid-only-id', wid: '10000000000027@lid' })],
      aliases: [{ identityId: 'lid-only-id', wid: '10000000000027@lid' }]
    }));

    await expect(resolver.resolveGroupParticipantAddress('10000000000027@lid', 'whatsmeow'))
      .resolves.toBe('10000000000027@lid');
  });

  it('owns one immutable PN/LID participant evidence snapshot and correlates both provider aliases', async () => {
    const resolver = new IdentityAddressService(recipientDb({
      identities: [identity({ id: 'ivo-id', wid: '351999000104@c.us' })],
      aliases: [
        { identityId: 'ivo-id', wid: '351999000104@c.us' },
        { identityId: 'ivo-id', wid: '10000000000027@lid' }
      ]
    }));
    const evidence = await resolver.resolveGroupParticipantEvidenceByIdentityId('ivo-id');

    expect(evidence).toMatchObject({
      version: 2,
      identityId: 'ivo-id',
      canonicalWid: '351999000104@c.us',
      targets: {
        phoneNumberJid: '351999000104@s.whatsapp.net',
        storageJid: '10000000000027@lid'
      },
      // Sorted by the SDK evidence builder (stable digest): this LID sorts before the PN.
      correlationWids: ['10000000000027@lid', '351999000104@s.whatsapp.net']
    });
    expect(evidence.evidenceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(evidence)).toBe(true);
    expect(Object.isFrozen(evidence.targets)).toBe(true);
    expect(Object.isFrozen(evidence.correlationWids)).toBe(true);
    expect(resolver.correlateGroupParticipantEvidence([evidence], {
      jid: '10000000000027@lid',
      phoneNumber: '351999000104@s.whatsapp.net'
    })).toBe(evidence);
    expect(resolver.correlateGroupParticipantEvidence([evidence], {
      jid: '10000000000027@lid'
    })).toBe(evidence);
    expect(resolver.correlateGroupParticipantEvidence([evidence], {
      jid: '351999000104@c.us'
    })).toBe(evidence);
  });

  it('version 2 evidence names its targets by use, not by provider, and refuses the version 1 shape', async () => {
    const resolver = new IdentityAddressService(recipientDb({
      identities: [identity({ id: 'ivo-id', wid: '351999000104@c.us' })],
      aliases: [{ identityId: 'ivo-id', wid: '351999000104@c.us' }]
    }));
    const evidence = await resolver.resolveGroupParticipantEvidenceByIdentityId('ivo-id');

    expect(Object.keys(evidence.targets)).toEqual(['phoneNumberJid', 'storageJid']);
    // No LID known yet: WhatsApp stores the participant under the phone number.
    expect(evidence.targets).toEqual({
      phoneNumberJid: '351999000104@s.whatsapp.net',
      storageJid: '351999000104@s.whatsapp.net'
    });
    expect(JSON.stringify(evidence)).not.toMatch(/baileys|providerTargets/i);
    const { targets: _targets, ...rest } = evidence;
    const versionOne = {
      ...rest,
      version: 1,
      providerTargets: { baileys: evidence.targets.phoneNumberJid, whatsmeow: evidence.targets.storageJid }
    };
    expect(() => resolver.correlateGroupParticipantEvidence(
      [versionOne as unknown as typeof evidence],
      { jid: '351999000104@s.whatsapp.net' }
    )).toThrow();
  });

  it('rejects unknown, contradictory, ambiguous, and duplicate participant alias evidence', async () => {
    const resolver = new IdentityAddressService(recipientDb({
      identities: [
        identity({ id: 'ivo-id', wid: '351999000104@c.us' }),
        identity({ id: 'other-id', wid: '351999000111@c.us' })
      ],
      aliases: [
        { identityId: 'ivo-id', wid: '351999000104@c.us' },
        { identityId: 'ivo-id', wid: '10000000000027@lid' },
        { identityId: 'other-id', wid: '351999000111@c.us' },
        { identityId: 'other-id', wid: '100000000000001@lid' }
      ]
    }));
    const ivo = await resolver.resolveGroupParticipantEvidenceByIdentityId('ivo-id');
    const other = await resolver.resolveGroupParticipantEvidenceByIdentityId('other-id');

    expect(() => resolver.correlateGroupParticipantEvidence([ivo], {
      jid: '10000000000029@lid'
    })).toThrow(/absent from authoritative identity evidence/);
    expect(() => resolver.correlateGroupParticipantEvidence([ivo], {
      jid: '10000000000027@lid',
      phoneNumber: '351999000111@s.whatsapp.net'
    })).toThrow(/contradict/);
    const ambiguousOther = buildGroupParticipantIdentityEvidence({
      identityId: other.identityId,
      canonicalWid: other.canonicalWid,
      targets: other.targets,
      correlationWids: [...other.correlationWids, '10000000000027@lid']
    });
    expect(() => resolver.correlateGroupParticipantEvidence(
      [ivo, ambiguousOther],
      { jid: '10000000000027@lid' }
    )).toThrow(/matches multiple authoritative identities/);
    expect(() => resolver.correlateGroupParticipantEvidence([ivo, ivo], {
      jid: '10000000000027@lid'
    })).toThrow(/duplicate identity/);
  });

  it('rejects a transport-discovered PN/LID split instead of choosing or reassigning either principal', async () => {
    const db = recipientDb({
      identities: [
        identity({ id: 'phone-principal', wid: '351999000104@c.us' }),
        identity({ id: 'lid-principal', wid: '10000000000027@lid' })
      ],
      aliases: [
        { identityId: 'phone-principal', wid: '351999000104@c.us' },
        { identityId: 'lid-principal', wid: '10000000000027@lid' }
      ]
    });
    const resolver = new IdentityAddressService(db);
    resolver.bindSource({
      getContactAliases: vi.fn(async () => ['351999000104@c.us', '10000000000027@lid'])
    });

    await expect(resolver.resolveStableIdentity('10000000000027@lid')).rejects.toThrow(
      'belong to multiple principals (lid-principal, phone-principal)'
    );
    await expect(resolver.findByWid('351999000104@c.us')).resolves.toMatchObject({ id: 'phone-principal' });
    await expect(resolver.findByWid('10000000000027@lid')).resolves.toMatchObject({ id: 'lid-principal' });
  });

  it('compares a configured phone to provider evidence without manufacturing an expected-phone principal', async () => {
    const db = recipientDb({ identities: [], aliases: [] });
    const createIdentity = vi.spyOn(db.waIdentity, 'create');
    const resolver = new IdentityAddressService(db);
    resolver.bindSource({
      getContactAliases: vi.fn(async () => ['100000000000001@lid', '351999000111@c.us'])
    });

    await expect(resolver.matchConfiguredAccount({
      identityId: null,
      wid: null,
      phoneNumber: '351222333444'
    }, '100000000000001@lid')).resolves.toEqual({
      ok: false,
      expected: '351222333444@c.us',
      actual: '351999000111@c.us'
    });

    expect(createIdentity).toHaveBeenCalledTimes(1);
    await expect(resolver.findByWid('351222333444@c.us')).resolves.toBeNull();
  });

  it('fails closed when alias discovery fails for an unknown private address', async () => {
    const db = recipientDb({ identities: [], aliases: [] });
    const resolver = new IdentityAddressService(db);
    resolver.bindSource({
      getContactAliases: vi.fn(async () => {
        throw new Error('transport unavailable');
      })
    });

    await expect(resolver.resolveStableIdentity('10000000000027@lid')).rejects.toThrow(
      'Unable to refresh authoritative WhatsApp identity addresses'
    );
    await expect(resolver.findByWid('10000000000027@lid')).resolves.toBeNull();
  });

  it('never logs or propagates a sensitive credential-delivery reference', async () => {
    const debug = vi.fn();
    const resolver = new IdentityAddressService(
      recipientDb({ identities: [], aliases: [] }),
      'whatsmeow',
      { debug }
    );
    const sensitivePhone = '+351900000001';
    const sensitiveWid = '351900000001@s.whatsapp.net';
    resolver.bindSource({
      getContactAliases: vi.fn(async () => {
        throw new Error(`provider rejected ${sensitiveWid}`);
      })
    });

    let message = '';
    try {
      await resolver.resolveSensitiveStableIdentityReference(sensitivePhone, 'whatsmeow');
    } catch (error) {
      message = error instanceof Error ? `${error.message} ${String(error.cause ?? '')}` : String(error);
    }

    expect(message.trim()).toBe('Sensitive WhatsApp identity resolution failed.');
    expect(JSON.stringify(debug.mock.calls)).not.toContain(sensitivePhone);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(sensitiveWid);
    expect(JSON.stringify(debug.mock.calls)).not.toContain('provider rejected');
    expect(debug).toHaveBeenCalledWith(
      { sensitiveIdentityResolution: true },
      'Unable to refresh a sensitive WhatsApp identity address'
    );
  });

  it('uses an already-persisted principal when alias refresh temporarily fails', async () => {
    const db = recipientDb({
      identities: [identity({ id: 'known-id', wid: '10000000000027@lid' })],
      aliases: [{ identityId: 'known-id', wid: '10000000000027@lid' }]
    });
    const resolver = new IdentityAddressService(db);
    resolver.bindSource({
      getContactAliases: vi.fn(async () => {
        throw new Error('transport unavailable');
      })
    });

    await expect(resolver.resolveStableIdentity('10000000000027@lid')).resolves.toMatchObject({
      identityId: 'known-id',
      canonicalWid: '10000000000027@lid'
    });
  });

  it('serializes concurrent first observation and keeps repeated resolve/find results on one principal', async () => {
    const db = recipientDb({ identities: [], aliases: [] });
    const resolver = new IdentityAddressService(db);
    resolver.bindSource({
      getContactAliases: vi.fn(async () => ['10000000000027@lid', '351999000104@c.us'])
    });

    const [fromLid, fromPhone] = await Promise.all([
      resolver.resolveStableIdentity('10000000000027@lid'),
      resolver.resolveStableIdentity('351999000104@c.us')
    ]);
    const repeated = await resolver.resolveStableIdentity('10000000000027@lid');
    const found = await resolver.findByWid('351999000104@s.whatsapp.net');

    expect(fromPhone.identityId).toBe(fromLid.identityId);
    expect(repeated.identityId).toBe(fromLid.identityId);
    expect(found?.id).toBe(fromLid.identityId);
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
  id?: string | undefined;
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
  const aliases = input.aliases.map((alias, index) => ({
    ...alias,
    id: alias.id ?? `alias-${index + 1}`,
    firstSeenAt: alias.firstSeenAt ?? new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: alias.lastSeenAt ?? new Date('2026-06-10T00:00:00.000Z')
  }));
  let identityCounter = identities.length;
  let transactionTail = Promise.resolve();
  const db = {
    $transaction: async <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) => {
      let release: () => void = () => undefined;
      const previous = transactionTail;
      transactionTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await callback(db as unknown as Prisma.TransactionClient);
      } finally {
        release();
      }
    },
    $executeRaw: async () => 1,
    waIdentity: {
      findMany: async (args: { where: { wid: { in: string[] } } }) => {
        return identities
          .filter((candidate) => args.where.wid.in.includes(candidate.wid))
          .map((row) => ({ id: row.id }));
      },
      findUnique: async (args: {
        where: { id?: string; wid?: string };
        include?: { aliases?: unknown };
      }) => {
        const row = identities.find((candidate) => args.where.id
          ? candidate.id === args.where.id
          : candidate.wid === args.where.wid);
        return row && args.include?.aliases
          ? { ...row, aliases: aliases.filter((alias) => alias.identityId === row.id).map((alias) => ({ wid: alias.wid })) }
          : row ?? null;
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
      findMany: async (args: { where: { wid: { in: string[] } } }) => {
        return aliases
          .filter((row) => args.where.wid.in.includes(row.wid))
          .map((row) => ({ identityId: row.identityId }));
      },
      findUnique: async (args: {
        where: { wid: string };
      }) => {
        return aliases.find((row) => row.wid === args.where.wid) ?? null;
      },
      create: async (args: { data: AliasRow }) => {
        const row = {
          ...args.data,
          id: `alias-${aliases.length + 1}`,
          firstSeenAt: args.data.firstSeenAt ?? new Date('2026-06-10T00:00:00.000Z'),
          lastSeenAt: args.data.lastSeenAt ?? new Date('2026-06-10T00:00:00.000Z')
        };
        aliases.push(row);
        return row;
      },
      update: async (args: { where: { id: string }; data: Partial<AliasRow> }) => {
        const row = aliases.find((candidate) => candidate.id === args.where.id);
        if (!row) {
          throw new Error(`Unknown alias ${args.where.id}`);
        }
        Object.assign(row, args.data);
        return row;
      }
    }
  };
  return db as unknown as PrismaClient;
}
