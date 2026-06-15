import type { PrismaClient, WaIdentity } from '@prisma/client';
import { prisma } from '../../db/prisma';

export interface IdentityAddressInput {
  wid: string;
  kind?: string | undefined;
  source?: string | undefined;
}

export class IdentityRepository {
  constructor(private readonly db: PrismaClient = prisma) {}

  async findByWid(wid: string): Promise<WaIdentity | null> {
    const direct = await this.db.waIdentity.findUnique({ where: { wid } });
    if (direct) {
      return direct;
    }
    const alias = await this.db.waIdentityAlias.findUnique({
      where: { wid },
      include: { identity: true }
    });
    return alias?.identity ?? null;
  }

  async ensureIdentity(wid: string, displayName?: string, aliases: IdentityAddressInput[] = []): Promise<WaIdentity> {
    const allAliases = uniqueAddresses([{ wid, source: 'primary' }, ...aliases]);
    const existing = await this.findFirstIdentityForAliases(allAliases.map((alias) => alias.wid));
    const now = new Date();
    const identity = existing
      ? await this.db.waIdentity.update({
          where: { id: existing.id },
          data: {
            ...(displayName ? { displayName } : {}),
            lastSeenAt: now
          }
        })
      : await this.db.waIdentity.create({
          data: {
            wid,
            displayName: displayName ?? null,
            firstSeenAt: now,
            lastSeenAt: now
          }
        });

    await this.rememberAliases(identity.id, allAliases, now);
    return identity;
  }

  async rememberAliases(identityId: string, aliases: IdentityAddressInput[], now: Date = new Date()): Promise<void> {
    for (const alias of uniqueAddresses(aliases)) {
      await this.db.waIdentityAlias.upsert({
        where: { wid: alias.wid },
        create: {
          identityId,
          wid: alias.wid,
          kind: alias.kind ?? inferAddressKind(alias.wid) ?? null,
          source: alias.source ?? null,
          firstSeenAt: now,
          lastSeenAt: now
        },
        update: {
          lastSeenAt: now,
          ...(alias.kind ? { kind: alias.kind } : {}),
          ...(alias.source ? { source: alias.source } : {})
        }
      });
    }
  }

  private async findFirstIdentityForAliases(wids: string[]): Promise<WaIdentity | null> {
    const cleanWids = unique(wids.filter(Boolean));
    if (cleanWids.length === 0) {
      return null;
    }
    const direct = await this.db.waIdentity.findFirst({
      where: { wid: { in: cleanWids } },
      orderBy: { firstSeenAt: 'asc' }
    });
    if (direct) {
      return direct;
    }
    const alias = await this.db.waIdentityAlias.findFirst({
      where: { wid: { in: cleanWids } },
      include: { identity: true },
      orderBy: { firstSeenAt: 'asc' }
    });
    return alias?.identity ?? null;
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
