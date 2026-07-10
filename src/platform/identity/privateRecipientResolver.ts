import type { Logger } from 'pino';
import type { PrismaClient, WaIdentity } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { TransportAdapter } from '../transport/transportTypes';
import { IdentityRepository, type IdentityAddressInput } from '../governance/owners/identityRepository';

export interface PrivateRecipientResolution {
  originalWid: string;
  chatId: string;
  deliveryChatIds: string[];
  canonicalWid: string;
  aliases: string[];
  dedupeKey: string;
  identityId?: string | undefined;
}

type IdentityWithAliases = WaIdentity & { aliases: Array<{ wid: string }> };

export class PrivateRecipientResolver {
  private readonly identities: IdentityRepository;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly transport?: Pick<TransportAdapter, 'getContactAliases'> | undefined,
    private readonly logger?: Pick<Logger, 'debug'> | undefined
  ) {
    this.identities = new IdentityRepository(db);
  }

  async resolve(wid: string): Promise<PrivateRecipientResolution> {
    const originalWid = wid.trim();
    if (!originalWid || isGroupWid(originalWid)) {
      return unresolvedRecipient(originalWid);
    }

    const transportAliases = await this.transportAliases(originalWid);
    const identity = await this.findIdentityWithAliases(transportAliases);
    const aliases = uniqueStrings([
      originalWid,
      ...transportAliases,
      identity?.wid,
      ...(identity?.aliases.map((alias) => alias.wid) ?? [])
    ].filter((alias): alias is string => Boolean(alias)));

    const persistedIdentity = await this.persistDiscoveredAliases(identity, aliases);
    const allAliases = uniqueStrings([
      ...aliases,
      persistedIdentity?.wid,
      ...(persistedIdentity?.aliases.map((alias) => alias.wid) ?? [])
    ].filter((alias): alias is string => Boolean(alias)));
    const deliveryChatIds = preferredDeliveryPrivateWids(allAliases, originalWid);
    const chatId = deliveryChatIds[0] ?? originalWid;
    const canonicalWid = preferredPrivateWid([
      persistedIdentity?.wid,
      ...allAliases
    ].filter((alias): alias is string => Boolean(alias)), chatId);

    return {
      originalWid,
      chatId,
      deliveryChatIds,
      canonicalWid,
      aliases: allAliases,
      dedupeKey: persistedIdentity?.id ? `identity:${persistedIdentity.id}` : `wid:${canonicalWid}`,
      ...(persistedIdentity?.id ? { identityId: persistedIdentity.id } : {})
    };
  }

  private async transportAliases(wid: string): Promise<string[]> {
    if (!this.transport) {
      return [wid];
    }
    try {
      return uniqueStrings([wid, ...await this.transport.getContactAliases(wid)]);
    } catch (error) {
      this.logger?.debug({ error, wid }, 'Unable to resolve private recipient transport aliases');
      return [wid];
    }
  }

  private async persistDiscoveredAliases(
    identity: IdentityWithAliases | null,
    aliases: string[]
  ): Promise<IdentityWithAliases | null> {
    const privateAliases = aliases.filter((alias) => alias && !isGroupWid(alias));
    if (privateAliases.length === 0) {
      return identity;
    }

    if (identity) {
      await this.identities.rememberAliases(identity.id, privateAliases.map((alias) => aliasInput(alias)));
      return this.findIdentityWithAliases(privateAliases) ?? identity;
    }

    if (privateAliases.length <= 1) {
      return null;
    }

    const preferredWid = preferredPrivateWid(privateAliases, privateAliases[0] ?? '');
    const created = await this.identities.ensureIdentity(
      preferredWid,
      undefined,
      privateAliases.map((alias) => aliasInput(alias, 'private_recipient_resolution'))
    );
    return this.findIdentityWithAliases([created.wid, ...privateAliases]);
  }

  private async findIdentityWithAliases(wids: string[]): Promise<IdentityWithAliases | null> {
    const cleanWids = uniqueStrings(wids.filter(Boolean));
    if (cleanWids.length === 0) {
      return null;
    }

    const direct = await this.db.waIdentity.findFirst({
      where: { wid: { in: cleanWids } },
      include: { aliases: { select: { wid: true } } },
      orderBy: { firstSeenAt: 'asc' }
    });
    if (direct) {
      return direct;
    }

    const alias = await this.db.waIdentityAlias.findFirst({
      where: { wid: { in: cleanWids } },
      include: {
        identity: {
          include: { aliases: { select: { wid: true } } }
        }
      },
      orderBy: { firstSeenAt: 'asc' }
    });
    return alias?.identity ?? null;
  }
}

function unresolvedRecipient(wid: string): PrivateRecipientResolution {
  return {
    originalWid: wid,
    chatId: wid,
    deliveryChatIds: wid ? [wid] : [],
    canonicalWid: wid,
    aliases: wid ? [wid] : [],
    dedupeKey: `wid:${wid}`
  };
}

function aliasInput(wid: string, source?: string | undefined): IdentityAddressInput {
  return {
    wid,
    kind: addressKind(wid),
    ...(source ? { source } : {})
  };
}

function preferredPrivateWid(wids: string[], fallback: string): string {
  return wids.find(isPhoneWid) ??
    wids.find(isLidWid) ??
    wids.find((wid) => wid && !isGroupWid(wid)) ??
    fallback;
}

function preferredDeliveryPrivateWids(wids: string[], fallback: string): string[] {
  const candidates = uniqueStrings(wids.filter((wid) => wid && !isGroupWid(wid)));
  return uniqueStrings([
    ...(fallback && !isGroupWid(fallback) ? [fallback] : []),
    ...candidates.filter(isLidWid),
    ...candidates.filter(isPhoneWid),
    ...candidates
  ]);
}

function addressKind(wid: string): string | undefined {
  const [, suffix] = wid.split('@');
  return suffix || undefined;
}

function isPhoneWid(wid: string): boolean {
  return wid.endsWith('@c.us');
}

function isLidWid(wid: string): boolean {
  return wid.endsWith('@lid');
}

function isGroupWid(wid: string): boolean {
  return wid.endsWith('@g.us');
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
