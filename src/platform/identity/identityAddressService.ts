import type { Logger } from 'pino';
import type { PrismaClient, WaIdentity } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/prisma';
import type { TransportProviderRuntimeId } from '../transport/transportTypes';
import { IdentityRepository, type IdentityAddressInput } from '../governance/owners/identityRepository';

export type IdentityAddressRef =
  | string
  | readonly string[]
  | { wid: string; aliases: string[]; fromMe?: boolean }
  | undefined
  | null;

export interface IdentityAddressSource {
  getContactAliases(wid: string): Promise<string[]>;
}

export interface IdentityAddressResolution {
  originalWid: string;
  deliveryChatId: string;
  canonicalWid: string;
  mentionWid: string;
  addressBookWid: string;
  phoneWid?: string | undefined;
  lidWid?: string | undefined;
  phoneWids: string[];
  lidWids: string[];
  aliases: string[];
  dedupeKey: string;
  identityId?: string | undefined;
}

export const identityAddressResolutionSchema = z.object({
  originalWid: z.string(),
  deliveryChatId: z.string(),
  canonicalWid: z.string(),
  mentionWid: z.string(),
  addressBookWid: z.string(),
  phoneWid: z.string().optional(),
  lidWid: z.string().optional(),
  phoneWids: z.array(z.string()),
  lidWids: z.array(z.string()),
  aliases: z.array(z.string()),
  dedupeKey: z.string(),
  identityId: z.string().optional()
});

export type ConfiguredAccountAddressMatch =
  | { ok: true; normalizedWid: string; phoneNumber: string | null }
  | { ok: false; expected: string; actual: string };

type IdentityWithAliases = WaIdentity & { aliases: Array<{ wid: string }> };

/**
 * Authoritative owner of WhatsApp private identity/address mapping.
 *
 * Transports and business code must consume this service's decisions. They must
 * not discover, merge, rank, project, or retry private identity aliases.
 */
export class IdentityAddressService {
  private readonly identities: IdentityRepository;
  private source: IdentityAddressSource | undefined;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly defaultProviderId: TransportProviderRuntimeId = 'whatsmeow',
    private readonly logger?: Pick<Logger, 'debug'> | undefined
  ) {
    this.identities = new IdentityRepository(db);
  }

  bindSource(source: IdentityAddressSource): void {
    if (this.source && this.source !== source) {
      throw new Error('IdentityAddressService source is already bound.');
    }
    this.source = source;
  }

  findByWid(wid: string): Promise<WaIdentity | null> {
    return this.identities.findByWid(normalizeDeviceWid(wid));
  }

  async findWithAliases(wid: string): Promise<IdentityWithAliases | null> {
    const identity = await this.findByWid(wid);
    return identity
      ? this.db.waIdentity.findUnique({
          where: { id: identity.id },
          include: { aliases: { select: { wid: true } } }
        })
      : null;
  }

  async resolve(
    wid: string,
    providerId: TransportProviderRuntimeId = this.defaultProviderId
  ): Promise<IdentityAddressResolution> {
    const originalWid = normalizeDeviceWid(wid);
    if (!originalWid || isGroupWid(originalWid)) {
      return unresolvedAddress(originalWid);
    }

    const observedAliases = await this.discoverAliases(originalWid);
    const identity = await this.findIdentityWithAliases(observedAliases);
    const aliases = normalizedAliases([
      originalWid,
      ...observedAliases,
      identity?.wid,
      ...(identity?.aliases?.map((alias) => alias.wid) ?? [])
    ]);
    const persistedIdentity = await this.persistDiscoveredAliases(identity, aliases);
    const allAliases = normalizedAliases([
      ...aliases,
      persistedIdentity?.wid,
      ...(persistedIdentity?.aliases?.map((alias) => alias.wid) ?? [])
    ]);
    const canonicalWid = canonicalIdentityWid(allAliases, originalWid);
    const deliveryChatId = providerDeliveryWid(allAliases, originalWid, providerId);
    const mentionWid = providerMentionWid(allAliases, deliveryChatId, providerId);
    const addressBookWid = addressBookIdentityWid(allAliases, canonicalWid);
    const phoneWids = [...new Set(allAliases.filter(isPhoneWid).map((alias) => projectPhoneWid(alias, 'web')))];
    const lidWids = allAliases.filter(isLidWid);
    const phoneWid = phoneWids[0];
    const lidWid = lidWids[0];

    return {
      originalWid,
      deliveryChatId,
      canonicalWid,
      mentionWid,
      addressBookWid,
      ...(phoneWid ? { phoneWid: projectPhoneWid(phoneWid, 'web') } : {}),
      ...(lidWid ? { lidWid } : {}),
      phoneWids,
      lidWids,
      aliases: allAliases,
      dedupeKey: persistedIdentity?.id ? `identity:${persistedIdentity.id}` : `wid:${canonicalWid}`,
      ...(persistedIdentity?.id ? { identityId: persistedIdentity.id } : {})
    };
  }

  async resolveDeliveryAddress(wid: string, providerId: TransportProviderRuntimeId): Promise<string> {
    if (!isPrivateWid(wid)) {
      return wid;
    }
    return (await this.resolve(wid, providerId)).deliveryChatId;
  }

  async resolveMentionAddress(wid: string, providerId: TransportProviderRuntimeId): Promise<string> {
    if (!isPrivateWid(wid)) {
      return wid;
    }
    return (await this.resolve(wid, providerId)).mentionWid;
  }

  async aliasesFor(ref: IdentityAddressRef): Promise<string[]> {
    const inputWids = identityAddressWids(ref);
    const aliases = new Set(inputWids.map(normalizeDeviceWid).filter(Boolean));
    for (const wid of inputWids) {
      const resolved = await this.resolve(wid);
      for (const alias of resolved.aliases) aliases.add(alias);
    }
    return [...aliases];
  }

  async matches(left: IdentityAddressRef, right: IdentityAddressRef): Promise<boolean> {
    const [leftAliases, rightAliases] = await Promise.all([this.aliasesFor(left), this.aliasesFor(right)]);
    const rightSet = new Set(rightAliases);
    return leftAliases.some((wid) => rightSet.has(wid));
  }

  async matchesAny(wid: string, candidates: Iterable<string>): Promise<boolean> {
    const aliases = new Set((await this.resolve(wid)).aliases);
    for (const candidate of candidates) {
      if (aliases.has(normalizeDeviceWid(candidate))) return true;
    }
    return false;
  }

  private async discoverAliases(wid: string): Promise<string[]> {
    if (!this.source) return [wid];
    try {
      return normalizedAliases([wid, ...await this.source.getContactAliases(wid)]);
    } catch (error) {
      this.logger?.debug({ error, wid }, 'Unable to refresh authoritative WhatsApp identity addresses');
      return [wid];
    }
  }

  private async persistDiscoveredAliases(
    identity: IdentityWithAliases | null,
    aliases: string[]
  ): Promise<IdentityWithAliases | null> {
    const privateAliases = aliases.filter(isPrivateWid);
    if (privateAliases.length === 0) return identity;
    if (!identityPersistenceAvailable(this.db)) return identity;
    if (identity) {
      await this.identities.rememberAliases(identity.id, privateAliases.map((wid) => aliasInput(wid)));
      return await this.findIdentityWithAliases(privateAliases) ?? identity;
    }
    if (privateAliases.length <= 1) return null;
    const canonicalWid = canonicalIdentityWid(privateAliases, privateAliases[0] ?? '');
    const created = await this.identities.ensureIdentity(
      canonicalWid,
      undefined,
      privateAliases.map((wid) => aliasInput(wid, 'identity_address_service'))
    );
    return await this.findIdentityWithAliases([created.wid, ...privateAliases]);
  }

  private async findIdentityWithAliases(wids: string[]): Promise<IdentityWithAliases | null> {
    const cleanWids = normalizedAliases(wids);
    if (cleanWids.length === 0) return null;
    if (!identityLookupAvailable(this.db)) return null;
    const direct = await this.db.waIdentity.findFirst({
      where: { wid: { in: cleanWids } },
      include: { aliases: { select: { wid: true } } },
      orderBy: { firstSeenAt: 'asc' }
    });
    if (direct) return direct;
    const alias = await this.db.waIdentityAlias.findFirst({
      where: { wid: { in: cleanWids } },
      include: { identity: { include: { aliases: { select: { wid: true } } } } },
      orderBy: { firstSeenAt: 'asc' }
    });
    return alias?.identity ?? null;
  }
}

function unresolvedAddress(wid: string): IdentityAddressResolution {
  const phoneWids = isPhoneWid(wid) ? [projectPhoneWid(wid, 'web')] : [];
  const lidWids = isLidWid(wid) ? [wid] : [];
  return {
    originalWid: wid,
    deliveryChatId: wid,
    canonicalWid: wid,
    mentionWid: wid,
    addressBookWid: wid,
    ...(phoneWids[0] ? { phoneWid: phoneWids[0] } : {}),
    ...(lidWids[0] ? { lidWid: lidWids[0] } : {}),
    phoneWids,
    lidWids,
    aliases: wid ? [wid] : [],
    dedupeKey: `wid:${wid}`
  };
}

function identityAddressWids(ref: IdentityAddressRef): string[] {
  if (!ref) return [];
  if (typeof ref === 'string') return ref ? [ref] : [];
  if (typeof ref === 'object' && 'wid' in ref) {
    return [...new Set([ref.wid, ...ref.aliases].filter(Boolean))];
  }
  return [...new Set(ref.filter(Boolean))];
}

function aliasInput(wid: string, source?: string): IdentityAddressInput {
  return { wid, kind: wid.split('@')[1], ...(source ? { source } : {}) };
}

function canonicalIdentityWid(wids: string[], fallback: string): string {
  const phone = wids.find(isPhoneWid);
  if (phone) return projectPhoneWid(phone, 'web');
  return wids.find(isLidWid) ?? wids.find(isPrivateWid) ?? fallback;
}

function providerDeliveryWid(
  wids: string[],
  fallback: string,
  providerId: TransportProviderRuntimeId
): string {
  const lid = wids.find(isLidWid);
  if (lid) return lid;
  const phone = wids.find(isPhoneWid);
  if (phone) return projectPhoneWid(phone, providerId);
  const candidate = wids.find(isPrivateWid) ?? fallback;
  return isPhoneWid(candidate) ? projectPhoneWid(candidate, providerId) : candidate;
}

function providerMentionWid(wids: string[], fallback: string, providerId: TransportProviderRuntimeId): string {
  const phone = wids.find(isPhoneWid);
  return phone ? projectPhoneWid(phone, providerId) : wids.find(isLidWid) ?? fallback;
}

function addressBookIdentityWid(wids: string[], fallback: string): string {
  const phone = wids.find(isPhoneWid);
  return phone ? projectPhoneWid(phone, 'web') : wids.find(isLidWid) ?? fallback;
}

function projectPhoneWid(wid: string, providerId: TransportProviderRuntimeId): string {
  const user = normalizeDeviceWid(wid).split('@')[0] ?? '';
  return providerId === 'web' ? `${user}@c.us` : `${user}@s.whatsapp.net`;
}

function normalizedAliases(values: Array<string | null | undefined>): string[] {
  const expanded: string[] = [];
  for (const value of values) {
    const wid = normalizeDeviceWid(value ?? '');
    if (!wid) continue;
    expanded.push(wid);
    if (isPhoneWid(wid)) {
      const user = wid.split('@')[0] ?? '';
      expanded.push(`${user}@c.us`, `${user}@s.whatsapp.net`);
    }
  }
  return [...new Set(expanded)];
}

function normalizeDeviceWid(wid: string): string {
  return wid.trim().replace(/^([^:@]+):\d+@(lid|c\.us|s\.whatsapp\.net)$/i, '$1@$2');
}

export function identityPhoneNumber(wid: string | null | undefined): string | null {
  const normalized = normalizeDeviceWid(wid ?? '');
  const match = /^(\d+)@(?:c\.us|s\.whatsapp\.net)$/i.exec(normalized);
  return match?.[1] ?? null;
}

export function identityAddressFromPhone(rawPhoneNumber: unknown): string | null {
  const phoneNumber = String(rawPhoneNumber ?? '').replace(/\D/g, '');
  return phoneNumber ? `${phoneNumber}@c.us` : null;
}

export function normalizedIdentityAddress(wid: string | null | undefined): string | null {
  const normalized = normalizeDeviceWid(wid ?? '');
  if (!normalized) return null;
  const phoneNumber = identityPhoneNumber(normalized);
  return phoneNumber ? `${phoneNumber}@c.us` : normalized;
}

export function configuredAccountMatchesAddress(
  account: { wid: string | null; phoneNumber: string | null },
  actualWid: string
): ConfiguredAccountAddressMatch {
  const normalizedWid = normalizedIdentityAddress(actualWid) ?? actualWid.trim();
  const actualPhone = identityPhoneNumber(normalizedWid);
  if (account.wid) {
    const expected = normalizedIdentityAddress(account.wid) ?? account.wid;
    if (expected !== normalizedWid) {
      return { ok: false, expected, actual: normalizedWid };
    }
  }
  if (account.phoneNumber && actualPhone !== account.phoneNumber) {
    return {
      ok: false,
      expected: identityAddressFromPhone(account.phoneNumber) ?? account.phoneNumber,
      actual: normalizedWid
    };
  }
  return { ok: true, normalizedWid, phoneNumber: actualPhone };
}

function isPrivateWid(wid: string): boolean {
  return isPhoneWid(wid) || isLidWid(wid);
}

function isPhoneWid(wid: string): boolean {
  return wid.endsWith('@c.us') || wid.endsWith('@s.whatsapp.net');
}

function isLidWid(wid: string): boolean {
  return wid.endsWith('@lid');
}

function isGroupWid(wid: string): boolean {
  return wid.endsWith('@g.us');
}

function identityLookupAvailable(db: PrismaClient): boolean {
  const models = db as unknown as {
    waIdentity?: { findFirst?: unknown };
    waIdentityAlias?: { findFirst?: unknown };
  };
  return typeof models.waIdentity?.findFirst === 'function'
    && typeof models.waIdentityAlias?.findFirst === 'function';
}

function identityPersistenceAvailable(db: PrismaClient): boolean {
  const models = db as unknown as {
    waIdentity?: { create?: unknown; update?: unknown };
    waIdentityAlias?: { upsert?: unknown };
  };
  return typeof models.waIdentity?.create === 'function'
    && typeof models.waIdentity?.update === 'function'
    && typeof models.waIdentityAlias?.upsert === 'function';
}
