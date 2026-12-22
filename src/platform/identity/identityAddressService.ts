import { isMaskedPhoneLabel } from './maskedPhoneLabel';
import type { Logger } from 'pino';
import type { PrismaClient, WaIdentity } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { TransportProviderRuntimeId } from '../transport/transportTypes';
import {
  IdentityAddressConflictError,
  IdentityRepository,
  type IdentityAddressInput,
  type IdentityWithAliases
} from './identityRepository';
import {
  buildGroupParticipantIdentityEvidence,
  groupParticipantIdentityEvidenceSchema,
  GroupParticipantIdentityCorrelationError,
  type GroupParticipantIdentityEvidence,
  type GroupParticipantIdentityObservation
} from './groupParticipantIdentityEvidence';

export interface IdentityAddressSource {
  getContactAliases(wid: string): Promise<string[]>;
}

export * from '../../../packages/plugin-sdk/src/identity';
import { identityAddressResolutionSchema, stableIdentityAddressResolutionSchema, type IdentityAddressResolution, type StableIdentityAddressResolution, type PersistedStableIdentityMatch } from '../../../packages/plugin-sdk/src/identity';

export type ConfiguredAccountAddressMatch =
  | { ok: true; identityId: string; accountWid: string; phoneNumber: string | null }
  | { ok: false; expected: string; actual: string };

export async function savedPrivateChatIds(db: Pick<PrismaClient, 'waIdentity'>, identityId: string): Promise<string[]> {
  const identity = await db.waIdentity.findUnique({
    where: { id: identityId.trim() }, select: { wid: true, aliases: { select: { wid: true } } }
  });
  return identity ? normalizedAliases([identity.wid, ...identity.aliases.map(alias => alias.wid)]).filter(isPrivateWid) : [];
}

/** Resolve directory labels and their saved addresses together, without contacting WhatsApp. */
export async function identityDirectory(db: Pick<PrismaClient, 'waIdentity'>, identityIds: string[], addresses: string[]) {
  const identities = identityIds.length || addresses.length ? await db.waIdentity.findMany({ where: { OR: [
    { id: { in: identityIds } }, { wid: { in: addresses } }, { aliases: { some: { wid: { in: addresses } } } }
  ] }, select: { id: true, wid: true, displayName: true, aliases: { select: { wid: true } } } }) : [];
  const canonical = new Map(identities.flatMap(identity => [identity.wid, ...(identity.aliases ?? []).map(row => row.wid)].map(wid => [wid, identity.id] as const)));
  return {
    canonical,
    identities: identities.map(({ aliases, ...identity }) => ({
      ...identity, otherAddresses: (aliases ?? []).map(row => row.wid).filter(wid => wid !== identity.wid)
    }))
  };
}

export function identityAtAddress(wid: string) {
  return { OR: [{ wid }, { aliases: { some: { wid } } }] };
}

/** Match observed senders to the accounts behind the supplied runtime bindings using persisted evidence. */
export async function readRuntimeAccountIdentityMatcher(
  db: Pick<PrismaClient, 'runtimeBinding'>,
  bindingIds: readonly string[]
): Promise<(identityId: string | undefined, observedWids: readonly string[]) => boolean> {
  const { identityIds, knownWids } = await readRuntimeAccountIdentityEvidence(db, bindingIds);
  return (identityId, observedWids) => (identityId !== undefined && identityIds.has(identityId))
    || observedWids.some(wid => knownWids.has(normalizeDeviceWid(wid).toLowerCase()));
}

export async function readRuntimeAccountIdentityEvidence(
  db: Pick<PrismaClient, 'runtimeBinding'>,
  bindingIds: readonly string[]
) {
  const bindings = await db.runtimeBinding.findMany({
    where: { id: { in: [...bindingIds] } },
    select: {
      whatsAppSession: { select: { wid: true } },
      account: { select: { wid: true, identityId: true, identity: { select: {
        wid: true, aliases: { select: { wid: true } },
      } } } },
    },
  });
  const identityIds = new Set(bindings.flatMap(({ account }) => account.identityId ? [account.identityId] : []));
  const knownWids = new Set(normalizedAliases(bindings.flatMap(({ account, whatsAppSession }) => [
    account.wid, whatsAppSession.wid, account.identity?.wid, ...(account.identity?.aliases.map(alias => alias.wid) ?? []),
  ]).map(wid => wid?.toLowerCase())));
  return { identityIds, knownWids };
}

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
    const normalizedWid = normalizeDeviceWid(wid);
    return this.identities.findIdentityWithAliases(normalizedAliases([wid, normalizedWid]));
  }

  async ensureIdentity(
    wid: string,
    displayName?: string
  ): Promise<WaIdentity> {
    const normalizedWid = normalizeDeviceWid(wid);
    if (isSyntheticPrincipalWid(normalizedWid)) {
      return this.identities.ensureIdentity(
        normalizedWid,
        displayName,
        [aliasInput(normalizedWid, 'identity_address_service')]
      );
    }
    if (!isPrivateWid(normalizedWid)) {
      throw new Error(`Authoritative identity is unavailable for WhatsApp address ${normalizedWid || wid}.`);
    }
    let observedAliases: string[];
    try {
      observedAliases = await this.discoverAliases(normalizedWid);
    } catch (error) {
      const existing = await this.findIdentityWithAliases([normalizedWid]);
      if (!existing) {
        throw error;
      }
      observedAliases = [existing.wid, ...existing.aliases.map((alias) => alias.wid)];
    }
    const aliases = normalizedAliases([normalizedWid, ...observedAliases]);
    const canonicalWid = canonicalIdentityWid(aliases, normalizedWid);
    return this.identities.ensureIdentity(
      canonicalWid,
      displayName,
      aliases.map((alias) => aliasInput(alias, 'identity_address_service'))
    );
  }

  async resolve(
    wid: string,
    providerId: TransportProviderRuntimeId = this.defaultProviderId
  ): Promise<IdentityAddressResolution> {
    return this.resolveInternal(wid, providerId, false);
  }

  private async resolveInternal(
    wid: string,
    providerId: TransportProviderRuntimeId,
    sensitive: boolean
  ): Promise<IdentityAddressResolution> {
    const originalWid = normalizeDeviceWid(wid);
    if (!originalWid || isGroupWid(originalWid)) {
      return unresolvedAddress(originalWid);
    }
    if (!isPrivateWid(originalWid)) {
      const syntheticIdentity = await this.findIdentityWithAliases([originalWid]);
      return syntheticIdentity
        ? resolvedStableAddress(
            originalWid,
            [syntheticIdentity.wid, ...syntheticIdentity.aliases.map((alias) => alias.wid)],
            syntheticIdentity.id,
            providerId,
            syntheticIdentity.displayName
          )
        : unresolvedAddress(originalWid);
    }

    const exactIdentity = await this.findIdentityWithAliases([originalWid]);
    let observedAliases: string[];
    try {
      observedAliases = await this.discoverAliases(originalWid, sensitive);
    } catch (error) {
      if (!exactIdentity) {
        throw error;
      }
      observedAliases = [
        originalWid,
        exactIdentity.wid,
        ...exactIdentity.aliases.map((alias) => alias.wid)
      ];
    }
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
    const phoneNumber = identityPhoneNumber(phoneWid);
    const lidWid = lidWids[0];
    const displayName = cleanIdentityDisplayName(persistedIdentity?.displayName ?? identity?.displayName);

    return {
      ...(displayName ? { displayName } : {}),
      originalWid,
      deliveryChatId,
      canonicalWid,
      mentionWid,
      addressBookWid,
      ...(phoneWid ? { phoneWid: projectPhoneWid(phoneWid, 'web') } : {}),
      ...(phoneNumber ? { phoneNumber } : {}),
      ...(lidWid ? { lidWid } : {}),
      phoneWids,
      lidWids,
      aliases: allAliases,
      dedupeKey: persistedIdentity?.id ? `identity:${persistedIdentity.id}` : `wid:${canonicalWid}`,
      ...(persistedIdentity?.id ? { identityId: persistedIdentity.id } : {})
    };
  }

  async resolveStableIdentity(
    wid: string,
    providerId: TransportProviderRuntimeId = this.defaultProviderId
  ): Promise<StableIdentityAddressResolution> {
    const resolution = await this.resolve(wid, providerId);
    if (!resolution.identityId) {
      throw new Error(`Authoritative identity is unavailable for WhatsApp address ${resolution.originalWid || wid}.`);
    }
    return resolution as StableIdentityAddressResolution;
  }

  /**
   * Resolve a user-supplied private identity reference without requiring
   * callers to manufacture a WhatsApp address from a phone number.
   */
  async resolveStableIdentityReference(
    reference: string,
    providerId: TransportProviderRuntimeId = this.defaultProviderId
  ): Promise<StableIdentityAddressResolution> {
    const trimmed = reference.trim();
    const wid = trimmed.includes('@') ? trimmed : identityAddressFromPhone(trimmed);
    if (!wid) {
      throw new Error('A valid WhatsApp identity reference is required.');
    }
    return this.resolveStableIdentity(wid, providerId);
  }

  /**
   * Resolve a credential-delivery reference without logging or propagating the
   * supplied phone/WID, including through a provider error or Error.cause.
   */
  async resolveSensitiveStableIdentityReference(
    reference: string,
    providerId: TransportProviderRuntimeId = this.defaultProviderId
  ): Promise<StableIdentityAddressResolution> {
    try {
      const trimmed = reference.trim();
      const wid = trimmed.includes('@') ? trimmed : identityAddressFromPhone(trimmed);
      if (!wid) {
        throw new Error('invalid sensitive identity reference');
      }
      const resolution = await this.resolveInternal(wid, providerId, true);
      if (!resolution.identityId) {
        throw new Error('unresolved sensitive identity reference');
      }
      return resolution as StableIdentityAddressResolution;
    } catch {
      throw new Error('Sensitive WhatsApp identity resolution failed.');
    }
  }

  /**
   * Return the service-ranked addresses that may be used to look up passive
   * contact metadata such as a saved display name. Callers must not merge raw
   * alias collections themselves.
   */
  contactLookupAddresses(address: IdentityAddressResolution): string[] {
    if (!address.identityId) {
      return [];
    }
    return normalizedAliases([
      address.addressBookWid,
      address.canonicalWid,
      address.originalWid,
      ...address.phoneWids,
      ...address.lidWids,
      ...address.aliases
    ]).filter(isPrivateWid);
  }

  async matchConfiguredAccount(
    account: { identityId?: string | null | undefined; wid: string | null; phoneNumber: string | null },
    actualWid: string
  ): Promise<ConfiguredAccountAddressMatch> {
    const normalizedWid = normalizeDeviceWid(actualWid);
    const actual = await this.resolveStableIdentity(normalizedWid);
    if (account.identityId && account.identityId !== actual.identityId) {
      const expected = await this.resolveStableIdentityById(account.identityId);
      return {
        ok: false,
        expected: expected.canonicalWid,
        actual: actual.canonicalWid
      };
    }
    const configuredPhoneWid = identityAddressFromPhone(account.phoneNumber);
    const configuredPhoneNumber = identityPhoneNumber(configuredPhoneWid);
    if (configuredPhoneNumber && configuredPhoneNumber !== actual.phoneNumber) {
      return {
        ok: false,
        expected: configuredPhoneWid ?? configuredPhoneNumber,
        actual: actual.canonicalWid
      };
    }
    const configuredWids = normalizedAliases([account.wid]);
    if (
      configuredWids.length > 0 &&
      !configuredWids.some((expectedWid) => actual.aliases.includes(expectedWid))
    ) {
      return {
        ok: false,
        expected: normalizeDeviceWid(account.wid ?? '') || account.wid || 'unknown',
        actual: actual.canonicalWid
      };
    }
    return {
      ok: true,
      identityId: actual.identityId,
      accountWid: actual.addressBookWid,
      phoneNumber: actual.phoneNumber ?? account.phoneNumber
    };
  }

  /**
   * Resolve current delivery/display addresses from an already-authoritative
   * identity. The identity id remains the principal throughout this path.
   */
  async resolveStableIdentityById(
    identityId: string,
    providerId: TransportProviderRuntimeId = this.defaultProviderId
  ): Promise<StableIdentityAddressResolution> {
    const cleanIdentityId = identityId.trim();
    if (!cleanIdentityId) {
      throw new Error(`Authoritative identity ${cleanIdentityId || identityId} is unavailable.`);
    }
    const identity = await this.identities.findById(cleanIdentityId);
    if (!identity) {
      throw new Error(`Authoritative identity ${cleanIdentityId} is unavailable.`);
    }
    return resolvedStableAddress(
      identity.wid,
      [identity.wid, ...identity.aliases.map((alias) => alias.wid)],
      cleanIdentityId,
      providerId,
      identity.displayName
    );
  }

  /** Verify the requesting member without resolving every other participant in the usual case. */
  async isParticipantInRoster(identityId: string, wids: string[]): Promise<boolean> {
    if (!wids.length) return false;
    const actor = await this.resolveStableIdentityById(identityId);
    const aliases = new Set(actor.aliases);
    const known = wids.find(wid => aliases.has(normalizeDeviceWid(wid)));
    // Confirm the observed address through the same live identity resolver as a full roster read.
    if (known && (await this.resolveStableIdentity(known)).identityId === identityId) return true;
    // A newly linked device or phone address may have no persisted association yet.
    const remaining = await Promise.all(wids.filter(wid => wid !== known).map(wid => this.resolveStableIdentity(wid)));
    return remaining.some(member => member.identityId === identityId);
  }

  /**
   * Every private address saved for the person behind `wid` (their phone number and @lid jids), from persisted
   * identities only: no locks, no WhatsApp. Undefined when no single person has it (none, or a conflict), so the
   * caller counts the address on its own. Used by the message pace (persistedPrivateChatAliases).
   */
  async savedPrivateAddresses(wid: string): Promise<string[] | undefined> {
    const identities = await this.identities.findAllByWids(normalizedAliases([wid.trim()]));
    if (identities.length !== 1) return undefined;
    return normalizedAliases([identities[0]!.wid, ...identities[0]!.aliases.map(alias => alias.wid)]).filter(isPrivateWid);
  }

  /** Stored addresses for passive chat reads, preserving the original chat on a miss. */
  async savedConversation(chatId: string) {
    const identity = (await this.resolvePersistedStableIdentities([chatId]))[0]?.resolution;
    return {
      addresses: [...new Set([chatId, ...(identity?.aliases ?? [])])],
      deliveryChatId: identity?.deliveryChatId ?? chatId,
      displayName: identity?.displayName
    };
  }

  /** Private archive addresses proven by persisted identity evidence only. */
  async privateArchiveChatIds(identityId: string): Promise<string[]> {
    return savedPrivateChatIds(this.db, identityId);
  }

  /**
   * Whether every joined address is in a group roster, directly or through an
   * already-persisted alias of the same person (a roster may list a newcomer by
   * LID or by phone address). Reads stored identities only: no WhatsApp lookup,
   * no identity writes. An address with conflicting identities counts as absent.
   */
  async rosterContainsPersistedIdentities(
    joinedWids: readonly string[],
    rosterWids: readonly string[],
    providerId: TransportProviderRuntimeId = this.defaultProviderId
  ): Promise<boolean> {
    const listed = new Set(rosterWids);
    const missing = [...new Set(joinedWids)].filter((wid) => !listed.has(wid));
    if (!missing.length) return true;
    const matches = await this.resolvePersistedStableIdentities(missing, providerId, { skipConflicts: true });
    return matches.length === missing.length && matches.every(({ resolution }) => resolution.aliases.some((wid) => listed.has(wid)));
  }

  /**
   * Resolve many already-persisted addresses without probing WhatsApp or
   * mutating identity state. This is the bounded read path for optional UI
   * enrichment such as known-contact selectors.
   */
  async resolvePersistedStableIdentities(
    wids: string[],
    providerId: TransportProviderRuntimeId = this.defaultProviderId,
    options: { db?: Pick<PrismaClient, 'waIdentity'>; skipConflicts?: boolean } = {}
  ): Promise<PersistedStableIdentityMatch[]> {
    const requestedWids = [...new Set(wids.map((wid) => wid.trim()).filter(Boolean))];
    const identities = await this.identities.findAllByWids(normalizedAliases(requestedWids), options.db);
    const identitiesByWid = new Map<string, IdentityWithAliases[]>();
    for (const identity of identities) {
      for (const wid of normalizedAliases([
        identity.wid,
        ...identity.aliases.map((alias) => alias.wid)
      ])) {
        const candidates = identitiesByWid.get(wid) ?? [];
        if (!candidates.some((candidate) => candidate.id === identity.id)) {
          candidates.push(identity);
        }
        identitiesByWid.set(wid, candidates);
      }
    }
    return requestedWids.flatMap((wid): PersistedStableIdentityMatch[] => {
      const correlationWids = normalizedAliases([wid]);
      const candidateById = new Map<string, IdentityWithAliases>();
      for (const correlationWid of correlationWids) {
        for (const identity of identitiesByWid.get(correlationWid) ?? []) {
          candidateById.set(identity.id, identity);
        }
      }
      const candidates = [...candidateById.values()];
      if (candidates.length > 1) {
        if (options.skipConflicts) return [];
        throw new IdentityAddressConflictError(
          correlationWids,
          candidates.map((identity) => identity.id)
        );
      }
      const identity = candidates[0];
      if (!identity) {
        return [];
      }
      return [{
        wid,
        resolution: resolvedStableAddress(
          wid,
          [identity.wid, ...identity.aliases.map((alias) => alias.wid)],
          identity.id,
          providerId,
          identity.displayName
        )
      }];
    });
  }

  /**
   * Resolve one immutable provider/correlation snapshot for a stable identity.
   * Community operations must carry this evidence instead of re-projecting WIDs.
   */
  async resolveGroupParticipantEvidenceByIdentityId(
    identityId: string
  ): Promise<GroupParticipantIdentityEvidence> {
    const persisted = await this.resolveStableIdentityById(identityId, 'whatsmeow');
    const refreshed = isPrivateWid(persisted.canonicalWid)
      ? await this.resolveStableIdentity(persisted.canonicalWid, 'whatsmeow')
      : persisted;
    if (refreshed.identityId !== persisted.identityId) {
      throw new Error(
        `Authoritative identity ${identityId} resolved to conflicting identity ${refreshed.identityId}.`
      );
    }
    const phoneWids = [...new Set(refreshed.phoneWids
      .map((wid) => projectPhoneWid(wid, 'whatsmeow')))]
      .sort((left, right) => left.localeCompare(right));
    if (phoneWids.length !== 1) {
      throw new Error(
        `Authoritative participant identity ${identityId} requires exactly one current phone address.`
      );
    }
    const lidWids = [...new Set(refreshed.lidWids.map(normalizeDeviceWid))]
      .filter(isLidWid)
      .sort((left, right) => left.localeCompare(right));
    // WhatsApp stores a participant under their current LID when known, else under the phone number.
    const storageJid = isLidWid(refreshed.deliveryChatId)
      ? normalizeDeviceWid(refreshed.deliveryChatId)
      : phoneWids[0]!;
    return buildGroupParticipantIdentityEvidence({
      identityId: refreshed.identityId,
      canonicalWid: refreshed.canonicalWid,
      targets: {
        phoneNumberJid: phoneWids[0]!,
        storageJid
      },
      correlationWids: [...phoneWids, ...lidWids]
    });
  }

  correlateGroupParticipantEvidence(
    evidenceValues: readonly GroupParticipantIdentityEvidence[],
    observation: GroupParticipantIdentityObservation
  ): GroupParticipantIdentityEvidence {
    if (evidenceValues.length === 0) {
      throw new GroupParticipantIdentityCorrelationError(
        'unknown_alias',
        'No authoritative participant identity evidence was supplied.'
      );
    }
    const evidence = evidenceValues.map((value) => {
      groupParticipantIdentityEvidenceSchema.parse(value);
      return value;
    });
    const duplicateIdentityId = firstDuplicate(evidence.map((value) => value.identityId));
    if (duplicateIdentityId) {
      throw new GroupParticipantIdentityCorrelationError(
        'duplicate_identity',
        `Authoritative participant identity evidence contains duplicate identity ${duplicateIdentityId}.`
      );
    }

    const observedWids = normalizedProtocolCorrelationWids([
      observation.jid,
      observation.lid,
      observation.phoneNumber
    ]);
    if (observedWids.length === 0) {
      throw new GroupParticipantIdentityCorrelationError(
        'unknown_alias',
        'Provider participant observation did not contain a correlatable PN or LID address.'
      );
    }
    const matchesByObservedWid = observedWids.map((observedWid) => ({
      observedWid,
      matches: evidence.filter((candidate) => candidate.correlationWids.includes(observedWid))
    }));
    if (matchesByObservedWid.every(({ matches }) => matches.length === 0)) {
      throw new GroupParticipantIdentityCorrelationError(
        'unknown_alias',
        `Provider participant aliases ${observedWids.join(', ')} are absent from authoritative identity evidence.`
      );
    }
    const unknownAlias = matchesByObservedWid.find(({ matches }) => matches.length === 0)?.observedWid;
    if (unknownAlias) {
      throw new GroupParticipantIdentityCorrelationError(
        'contradictory_aliases',
        `Provider participant alias ${unknownAlias} contradicts the other authoritative aliases in the same observation.`
      );
    }

    let matched: GroupParticipantIdentityEvidence | undefined;
    for (const { observedWid, matches } of matchesByObservedWid) {
      if (matches.length !== 1) {
        throw new GroupParticipantIdentityCorrelationError(
          'ambiguous_alias',
          `Provider participant alias ${observedWid} matches multiple authoritative identities.`
        );
      }
      if (matched && matched.identityId !== matches[0]!.identityId) {
        throw new GroupParticipantIdentityCorrelationError(
          'contradictory_aliases',
          `Provider participant aliases ${observedWids.join(', ')} resolve to different authoritative identities.`
        );
      }
      matched = matches[0];
    }
    return matched!;
  }

  /** Resolve the current provider delivery address for an observed private WID. */
  async resolveDeliveryAddress(wid: string, providerId: TransportProviderRuntimeId): Promise<string> {
    if (!isPrivateWid(wid)) {
      return wid;
    }
    return (await this.resolve(wid, providerId)).deliveryChatId;
  }

  /**
   * Resolve the address carried by group participant IQs: the delivery address, which whatsmeow takes as the
   * preferred address.
   */
  async resolveGroupParticipantAddress(
    wid: string,
    providerId: TransportProviderRuntimeId
  ): Promise<string> {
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

  private async discoverAliases(wid: string, sensitive = false): Promise<string[]> {
    if (!this.source) {
      throw new Error(`Authoritative WhatsApp provider evidence is unavailable for ${wid}.`);
    }
    try {
      return normalizedAliases([wid, ...await this.source.getContactAliases(wid)]);
    } catch (error) {
      if (sensitive) {
        this.logger?.debug(
          { sensitiveIdentityResolution: true },
          'Unable to refresh a sensitive WhatsApp identity address'
        );
        throw new Error('Unable to refresh a sensitive WhatsApp identity address.');
      }
      this.logger?.debug({ error, wid }, 'Unable to refresh authoritative WhatsApp identity addresses');
      throw new Error(`Unable to refresh authoritative WhatsApp identity addresses for ${wid}.`, { cause: error });
    }
  }

  private async persistDiscoveredAliases(
    identity: IdentityWithAliases | null,
    aliases: string[]
  ): Promise<IdentityWithAliases | null> {
    const privateAliases = aliases.filter(isPrivateWid);
    if (privateAliases.length === 0) return identity;
    if (identity) {
      await this.identities.rememberAliases(identity.id, privateAliases.map((wid) => aliasInput(wid)));
      return await this.findIdentityWithAliases(privateAliases) ?? identity;
    }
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
    return await this.identities.findIdentityWithAliases(cleanWids);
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
    ...(phoneWids[0] ? { phoneNumber: identityPhoneNumber(phoneWids[0]) ?? undefined } : {}),
    ...(lidWids[0] ? { lidWid: lidWids[0] } : {}),
    phoneWids,
    lidWids,
    aliases: wid ? [wid] : [],
    dedupeKey: `wid:${wid}`
  };
}

function resolvedStableAddress(
  originalWid: string,
  observedAliases: string[],
  identityId: string,
  providerId: TransportProviderRuntimeId,
  displayName?: string | null | undefined
): StableIdentityAddressResolution {
  const normalizedOriginalWid = normalizeDeviceWid(originalWid);
  const aliases = normalizedAliases([normalizedOriginalWid, ...observedAliases]);
  const canonicalWid = canonicalIdentityWid(aliases, normalizedOriginalWid);
  const deliveryChatId = providerDeliveryWid(aliases, normalizedOriginalWid, providerId);
  const mentionWid = providerMentionWid(aliases, deliveryChatId, providerId);
  const addressBookWid = addressBookIdentityWid(aliases, canonicalWid);
  const phoneWids = [...new Set(aliases.filter(isPhoneWid).map((alias) => projectPhoneWid(alias, 'web')))];
  const lidWids = aliases.filter(isLidWid);
  const phoneWid = phoneWids[0];
  const phoneNumber = identityPhoneNumber(phoneWid);
  const lidWid = lidWids[0];
  const cleanDisplayName = cleanIdentityDisplayName(displayName);
  return {
    ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
    originalWid: normalizedOriginalWid,
    deliveryChatId,
    canonicalWid,
    mentionWid,
    addressBookWid,
    ...(phoneWid ? { phoneWid } : {}),
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(lidWid ? { lidWid } : {}),
    phoneWids,
    lidWids,
    aliases,
    dedupeKey: `identity:${identityId}`,
    identityId
  };
}

function cleanIdentityDisplayName(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  // A stored masked phone label (from before masks were refused) is no name either.
  return trimmed && !isMaskedPhoneLabel(trimmed) ? trimmed : undefined;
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

function normalizedProtocolCorrelationWids(
  values: readonly (string | null | undefined)[]
): string[] {
  return [...new Set(values
    .map((value) => normalizeDeviceWid(value ?? ''))
    .map((wid) => isPhoneWid(wid) ? projectPhoneWid(wid, 'whatsmeow') : wid)
    .filter((wid) => /^\d{7,15}@s\.whatsapp\.net$/.test(wid) || /^\d{1,30}@lid$/.test(wid)))]
    .sort((left, right) => left.localeCompare(right));
}

function firstDuplicate(values: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return undefined;
}

export function normalizeDeviceWid(wid: string): string {
  return wid.trim().replace(/^([^:@]+):\d+@(lid|c\.us|s\.whatsapp\.net)$/i, '$1@$2');
}

function identityPhoneNumber(wid: string | null | undefined): string | null {
  const normalized = normalizeDeviceWid(wid ?? '');
  const match = /^(\d+)@(?:c\.us|s\.whatsapp\.net)$/i.exec(normalized);
  return match?.[1] ?? null;
}

function identityAddressFromPhone(rawPhoneNumber: unknown): string | null {
  const phoneNumber = String(rawPhoneNumber ?? '').replace(/\D/g, '');
  return /^\d{7,15}$/.test(phoneNumber) ? `${phoneNumber}@c.us` : null;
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

function isSyntheticPrincipalWid(wid: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{1,127}@system$/i.test(wid);
}
