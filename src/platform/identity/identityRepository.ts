import { isMaskedPhoneLabel } from './maskedPhoneLabel';
import { Prisma, type PrismaClient, type WaIdentity } from '@prisma/client';
import { prisma } from '../db/prisma';

export interface IdentityAddressInput {
  wid: string;
  kind?: string | undefined;
  source?: string | undefined;
}

export type IdentityWithAliases = WaIdentity & { aliases: Array<{ wid: string }> };

/**
 * Alias lastSeenAt is bookkeeping that nothing reads. Refreshing it at most this often lets
 * repeated resolutions of unchanged addresses (every community member, every minute, from
 * Community Events' suggestion reconcile) skip the locked write transaction entirely.
 */
export const ALIAS_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

export class IdentityAddressConflictError extends Error {
  readonly addresses: string[];
  readonly identityIds: string[];

  constructor(addresses: string[], identityIds: string[]) {
    const sortedAddresses = unique(addresses.filter(Boolean)).sort();
    const sortedIdentityIds = unique(identityIds.filter(Boolean)).sort();
    super(
      `Authoritative WhatsApp identity conflict: addresses ${sortedAddresses.join(', ')} belong to multiple principals (${sortedIdentityIds.join(', ')}).`
    );
    this.name = 'IdentityAddressConflictError';
    this.addresses = sortedAddresses;
    this.identityIds = sortedIdentityIds;
  }
}

/** Persistence owned exclusively by IdentityAddressService. */
export class IdentityRepository {
  constructor(private readonly db: PrismaClient = prisma) {}

  async findByWid(wid: string): Promise<WaIdentity | null> {
    return await this.findIdentityWithAliases([wid]);
  }

  async findIdentityWithAliases(wids: string[]): Promise<IdentityWithAliases | null> {
    const cleanWids = unique(wids.filter(Boolean));
    if (cleanWids.length === 0) {
      return null;
    }
    return await this.db.$transaction(async (tx) => {
      await lockAddresses(tx, cleanWids);
      return await findSinglePrincipal(tx, cleanWids);
    });
  }

  async findById(identityId: string): Promise<IdentityWithAliases | null> {
    return await this.db.waIdentity.findUnique({
      where: { id: identityId },
      include: { aliases: { select: { wid: true } } }
    });
  }

  async findAllByWids(wids: string[], db: Pick<PrismaClient, 'waIdentity'> = this.db): Promise<IdentityWithAliases[]> {
    const cleanWids = unique(wids.filter(Boolean));
    if (cleanWids.length === 0) {
      return [];
    }
    return await db.waIdentity.findMany({
      where: {
        OR: [
          { wid: { in: cleanWids } },
          { aliases: { some: { wid: { in: cleanWids } } } }
        ]
      },
      include: { aliases: { select: { wid: true } } }
    });
  }

  async ensureIdentity(wid: string, observedDisplayName?: string, aliases: IdentityAddressInput[] = []): Promise<WaIdentity> {
    // A masked phone label is WhatsApp hiding the number from this bot, not a name: never store it,
    // and never let it replace a real name.
    const displayName = observedDisplayName && !isMaskedPhoneLabel(observedDisplayName) ? observedDisplayName : undefined;
    const allAliases = uniqueAddresses([{ wid, source: 'primary' }, ...aliases]);
    if (!wid || allAliases.length === 0) {
      throw new Error('An authoritative identity requires a non-empty address.');
    }
    const now = new Date();
    return await this.db.$transaction(async (tx) => {
      await lockAddresses(tx, allAliases.map((alias) => alias.wid));
      const existing = await findSinglePrincipal(tx, allAliases.map((alias) => alias.wid));
      const identity = existing
        ? await tx.waIdentity.update({
            where: { id: existing.id },
            data: {
              ...(displayName ? { displayName } : {}),
              lastSeenAt: now
            }
          })
        : await tx.waIdentity.create({
            data: {
              wid,
              displayName: displayName ?? null,
              firstSeenAt: now,
              lastSeenAt: now
            }
          });

      await rememberAliasesInTransaction(tx, identity.id, allAliases, now);
      return identity;
    });
  }

  async rememberAliases(identityId: string, aliases: IdentityAddressInput[], now: Date = new Date()): Promise<void> {
    const cleanAliases = uniqueAddresses(aliases);
    if (cleanAliases.length === 0) {
      return;
    }
    if (await this.aliasesAlreadyCurrent(identityId, cleanAliases, now)) {
      return;
    }
    await this.db.$transaction(async (tx) => {
      await lockAddresses(tx, cleanAliases.map((alias) => alias.wid));
      const identity = await tx.waIdentity.findUnique({ where: { id: identityId }, select: { id: true } });
      if (!identity) {
        throw new Error(`Authoritative identity ${identityId} is unavailable.`);
      }
      await assertAddressesOwnedByAtMost(tx, identityId, cleanAliases.map((alias) => alias.wid));
      await rememberAliasesInTransaction(tx, identityId, cleanAliases, now);
    });
  }

  /**
   * Read-only fast path: true only when every address is already an alias of this identity with
   * the same kind and source, no other identity owns any of them as its primary wid, and every
   * alias was touched within ALIAS_TOUCH_INTERVAL_MS. Anything else takes the locked transaction,
   * which keeps every write and every conflict check exactly as before.
   */
  private async aliasesAlreadyCurrent(identityId: string, aliases: IdentityAddressInput[], now: Date): Promise<boolean> {
    const wids = aliases.map((alias) => alias.wid);
    const [existing, primaries] = await Promise.all([
      this.db.waIdentityAlias.findMany({
        where: { wid: { in: wids } },
        select: { wid: true, identityId: true, kind: true, source: true, lastSeenAt: true }
      }),
      this.db.waIdentity.findMany({
        where: { wid: { in: wids } },
        select: { id: true }
      })
    ]);
    if (existing.length !== wids.length || primaries.some((primary) => primary.id !== identityId)) {
      return false;
    }
    const byWid = new Map(existing.map((row) => [row.wid, row]));
    return aliases.every((alias) => {
      const row = byWid.get(alias.wid);
      return row !== undefined
        && row.identityId === identityId
        && (!alias.kind || row.kind === alias.kind)
        && (!alias.source || row.source === alias.source)
        && row.lastSeenAt instanceof Date
        && now.getTime() - row.lastSeenAt.getTime() < ALIAS_TOUCH_INTERVAL_MS;
    });
  }
}

async function lockAddresses(tx: Prisma.TransactionClient, wids: string[]): Promise<void> {
  for (const wid of unique(wids.filter(Boolean)).sort()) {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${wid}, 7649231::bigint))`
    );
  }
}

async function findSinglePrincipal(
  tx: Prisma.TransactionClient,
  wids: string[]
): Promise<IdentityWithAliases | null> {
  const cleanWids = unique(wids.filter(Boolean));
  const [primaries, aliases] = await Promise.all([
    Promise.all(cleanWids.map((wid) => tx.waIdentity.findUnique({
      where: { wid },
      select: { id: true }
    }))),
    Promise.all(cleanWids.map((wid) => tx.waIdentityAlias.findUnique({
      where: { wid },
      select: { identityId: true }
    })))
  ]);
  const identityIds = unique([
    ...primaries.flatMap((row) => row ? [row.id] : []),
    ...aliases.flatMap((row) => row ? [row.identityId] : [])
  ]);
  if (identityIds.length > 1) {
    throw new IdentityAddressConflictError(cleanWids, identityIds);
  }
  const identityId = identityIds[0];
  if (!identityId) {
    return null;
  }
  return await tx.waIdentity.findUnique({
    where: { id: identityId },
    include: { aliases: { select: { wid: true } } }
  });
}

async function assertAddressesOwnedByAtMost(
  tx: Prisma.TransactionClient,
  identityId: string,
  wids: string[]
): Promise<void> {
  const cleanWids = unique(wids.filter(Boolean));
  const [primaries, aliases] = await Promise.all([
    Promise.all(cleanWids.map((wid) => tx.waIdentity.findUnique({
      where: { wid },
      select: { id: true }
    }))),
    Promise.all(cleanWids.map((wid) => tx.waIdentityAlias.findUnique({
      where: { wid },
      select: { identityId: true }
    })))
  ]);
  const conflictingIdentityIds = unique([
    ...primaries.flatMap((row) => row ? [row.id] : []),
    ...aliases.flatMap((row) => row ? [row.identityId] : [])
  ].filter((candidate) => candidate !== identityId));
  if (conflictingIdentityIds.length > 0) {
    throw new IdentityAddressConflictError(cleanWids, [identityId, ...conflictingIdentityIds]);
  }
}

async function rememberAliasesInTransaction(
  tx: Prisma.TransactionClient,
  identityId: string,
  aliases: IdentityAddressInput[],
  now: Date
): Promise<void> {
  await assertAddressesOwnedByAtMost(tx, identityId, aliases.map((alias) => alias.wid));
  for (const alias of aliases) {
    const existing = await tx.waIdentityAlias.findUnique({
      where: { wid: alias.wid },
      select: { id: true, identityId: true }
    });
    if (existing && existing.identityId !== identityId) {
      throw new IdentityAddressConflictError([alias.wid], [identityId, existing.identityId]);
    }
    if (existing) {
      await tx.waIdentityAlias.update({
        where: { id: existing.id },
        data: {
          lastSeenAt: now,
          ...(alias.kind ? { kind: alias.kind } : {}),
          ...(alias.source ? { source: alias.source } : {})
        }
      });
      continue;
    }
    await tx.waIdentityAlias.create({
      data: {
        identityId,
        wid: alias.wid,
        kind: alias.kind ?? inferAddressKind(alias.wid) ?? null,
        source: alias.source ?? null,
        firstSeenAt: now,
        lastSeenAt: now
      }
    });
  }
}

function uniqueAddresses(addresses: IdentityAddressInput[]): IdentityAddressInput[] {
  const seen = new Set<string>();
  const result: IdentityAddressInput[] = [];
  for (const address of addresses) {
    if (!address.wid || seen.has(address.wid)) {
      continue;
    }
    seen.add(address.wid);
    result.push({
      ...address,
      kind: address.kind ?? inferAddressKind(address.wid)
    });
  }
  return result;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function inferAddressKind(wid: string): string | undefined {
  const server = wid.split('@')[1];
  return server || undefined;
}
