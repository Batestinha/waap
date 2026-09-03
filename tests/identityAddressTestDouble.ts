import type {
  IdentityAddressResolution,
  StableIdentityAddressResolution
} from '../src/platform/identity/identityAddressService';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import {
  buildGroupParticipantIdentityEvidence,
  type GroupParticipantIdentityEvidence,
  type GroupParticipantIdentityObservation
} from '../src/platform/identity/groupParticipantIdentityEvidence';
import type { WaIdentity } from '@prisma/client';
import type { MessageActor } from '../src/platform/identity/messageActor';

const participantIdentityAuthority = new IdentityAddressService({} as never);

export class IdentityAddressTestDouble implements Pick<IdentityAddressService,
  | 'contactLookupAddresses'
  | 'ensureIdentity'
  | 'resolve'
  | 'resolvePersistedStableIdentities'
  | 'resolveStableIdentity'
  | 'resolveStableIdentityById'
  | 'resolveStableIdentityReference'
  | 'resolveGroupParticipantEvidenceByIdentityId'
  | 'correlateGroupParticipantEvidence'
> {
  private readonly mappings = new Map<string, StableIdentityAddressResolution>();
  private readonly mappingsByIdentityId = new Map<string, StableIdentityAddressResolution>();

  constructor(entries: Array<{
    wid: string;
    aliases?: string[];
    deliveryChatId?: string;
    displayName?: string;
    identityId?: string;
  }> = []) {
    for (const entry of entries) {
      this.set(entry.wid, entry.aliases, entry.deliveryChatId, entry.displayName, entry.identityId);
    }
  }

  set(
    wid: string,
    aliases: string[] = [wid],
    deliveryChatId = aliases[0] ?? wid,
    displayName?: string,
    identityId?: string
  ): void {
    const resolution = identityAddressResolution(wid, aliases, deliveryChatId, displayName, identityId);
    for (const alias of resolution.aliases) this.mappings.set(alias, resolution);
    this.mappings.set(wid, resolution);
    this.mappingsByIdentityId.set(resolution.identityId, resolution);
  }

  async resolve(wid: string): Promise<IdentityAddressResolution> {
    const normalizedWid = normalizeTestWid(wid);
    const existing = this.mappings.get(wid) ?? this.mappings.get(normalizedWid);
    if (existing) return existing;
    this.set(normalizedWid);
    return this.mappings.get(normalizedWid)!;
  }

  async resolveStableIdentity(wid: string): Promise<StableIdentityAddressResolution> {
    return await this.resolve(wid) as StableIdentityAddressResolution;
  }

  async resolvePersistedStableIdentities(wids: string[]): Promise<Array<{
    wid: string;
    resolution: StableIdentityAddressResolution;
  }>> {
    return wids.flatMap((wid) => {
      const normalizedWid = normalizeTestWid(wid);
      const resolution = this.mappings.get(wid) ?? this.mappings.get(normalizedWid);
      return resolution ? [{ wid, resolution }] : [];
    });
  }

  async resolveStableIdentityReference(reference: string): Promise<StableIdentityAddressResolution> {
    const trimmed = reference.trim();
    const digits = trimmed.replace(/\D/g, '');
    return this.resolveStableIdentity(trimmed.includes('@') ? trimmed : `${digits}@c.us`);
  }

  contactLookupAddresses(address: IdentityAddressResolution): string[] {
    return [...new Set([
      address.addressBookWid,
      address.canonicalWid,
      address.originalWid,
      ...address.phoneWids,
      ...address.lidWids,
      ...address.aliases
    ])];
  }

  async resolveStableIdentityById(identityId: string): Promise<StableIdentityAddressResolution> {
    const resolution = this.mappingsByIdentityId.get(identityId);
    if (!resolution) {
      throw new Error(`Authoritative test identity ${identityId} is unavailable.`);
    }
    return resolution;
  }

  async resolveGroupParticipantEvidenceByIdentityId(
    identityId: string
  ): Promise<GroupParticipantIdentityEvidence> {
    const resolution = await this.resolveStableIdentityById(identityId);
    const numericPhone = resolution.phoneWids
      .map((wid) => wid.split('@')[0] ?? '')
      .find((value) => /^\d{7,15}$/.test(value)) ?? deterministicTestPhone(identityId);
    const phoneWid = `${numericPhone}@s.whatsapp.net`;
    const numericLid = resolution.lidWids.find((wid) => /^\d{1,30}@lid$/.test(wid));
    return buildGroupParticipantIdentityEvidence({
      identityId,
      canonicalWid: `${numericPhone}@c.us`,
      providerTargets: {
        baileys: phoneWid,
        whatsmeow: numericLid ?? phoneWid
      },
      correlationWids: numericLid ? [phoneWid, numericLid] : [phoneWid]
    });
  }

  correlateGroupParticipantEvidence(
    evidence: readonly GroupParticipantIdentityEvidence[],
    observation: GroupParticipantIdentityObservation
  ): GroupParticipantIdentityEvidence {
    return participantIdentityAuthority.correlateGroupParticipantEvidence(evidence, observation);
  }

  async ensureIdentity(wid: string, displayName?: string): Promise<WaIdentity> {
    const resolution = await this.resolveStableIdentity(wid);
    return {
      id: resolution.identityId,
      wid: resolution.canonicalWid,
      displayName: displayName?.trim() || resolution.displayName || null,
      firstSeenAt: new Date('2026-01-01T00:00:00.000Z'),
      lastSeenAt: new Date('2026-01-01T00:00:00.000Z')
    };
  }

  async findByWid(wid: string): Promise<WaIdentity | null> {
    const normalizedWid = normalizeTestWid(wid);
    const resolution = this.mappings.get(wid) ?? this.mappings.get(normalizedWid);
    if (!resolution) {
      return null;
    }
    return {
      id: resolution.identityId ?? `identity:${resolution.canonicalWid}`,
      wid: resolution.canonicalWid,
      displayName: resolution.displayName ?? null,
      firstSeenAt: new Date('2026-01-01T00:00:00.000Z'),
      lastSeenAt: new Date('2026-01-01T00:00:00.000Z')
    };
  }

}

export function identityAddressResolution(
  wid: string,
  aliases: string[] = [wid],
  deliveryChatId = aliases[0] ?? wid,
  displayName?: string,
  identityId?: string
): StableIdentityAddressResolution {
  const normalizedWid = normalizeTestWid(wid);
  const allAliases = [...new Set([normalizedWid, ...aliases.map(normalizeTestWid)].filter(Boolean))];
  const phoneWid = allAliases.find((alias) => alias.endsWith('@c.us') || alias.endsWith('@s.whatsapp.net'));
  const phoneLocalPart = phoneWid?.split('@')[0] ?? '';
  const phoneNumber = /^\d{7,15}$/.test(phoneLocalPart) ? phoneLocalPart : undefined;
  const phoneWids = [...new Set(allAliases
    .filter((alias) => alias.endsWith('@c.us') || alias.endsWith('@s.whatsapp.net'))
    .map((alias) => `${alias.split('@')[0]}@c.us`))];
  const lidWids = allAliases.filter((alias) => alias.endsWith('@lid'));
  const canonicalWid = phoneWid
    ? `${phoneWid.split('@')[0]}@c.us`
    : allAliases.find((alias) => alias.endsWith('@lid')) ?? allAliases[0] ?? normalizedWid;
  return {
    ...(displayName?.trim() ? { displayName: displayName.trim() } : {}),
    originalWid: normalizedWid,
    deliveryChatId: normalizeTestWid(deliveryChatId),
    canonicalWid,
    mentionWid: canonicalWid,
    addressBookWid: canonicalWid,
    ...(phoneWid ? { phoneWid: `${phoneWid.split('@')[0]}@c.us` } : {}),
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(allAliases.find((alias) => alias.endsWith('@lid'))
      ? { lidWid: allAliases.find((alias) => alias.endsWith('@lid')) }
      : {}),
    phoneWids,
    lidWids,
    aliases: allAliases,
    dedupeKey: `identity:${identityId ?? `identity:${canonicalWid}`}`,
    identityId: identityId ?? `identity:${canonicalWid}`
  };
}

export function testMessageActor(
  wid: string,
  aliases: string[] = [wid],
  options: {
    deliveryChatId?: string | undefined;
    displayName?: string | undefined;
    identityId?: string | undefined;
    fromMe?: boolean | undefined;
  } = {}
): MessageActor {
  const identityAddress = identityAddressResolution(
    wid,
    aliases,
    options.deliveryChatId ?? aliases[0] ?? wid,
    options.displayName,
    options.identityId
  );
  return {
    wid: identityAddress.canonicalWid,
    identityAddress,
    fromMe: options.fromMe ?? false
  };
}

function normalizeTestWid(wid: string): string {
  return wid.trim().replace(/^([^:@]+):\d+@(lid|c\.us|s\.whatsapp\.net)$/i, '$1@$2');
}

function deterministicTestPhone(identityId: string): string {
  let hash = 0;
  for (const character of identityId) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return `351${String(hash).padStart(9, '0').slice(-9)}`;
}
