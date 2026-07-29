export interface WhatsAppMessageKeyParts {
  fromMe: boolean;
  remoteChatId: string;
  stanzaId: string;
  participantWid?: string | undefined;
}

export type WhatsAppParticipantAliasResolver = (participantWid: string) => readonly string[] | Promise<readonly string[]>;

export interface NormalizeWhatsAppMessageIdInput {
  id?: unknown;
  fromMe?: boolean | undefined;
  remoteChatId?: string | undefined;
  participantWid?: string | undefined;
  fallback?: string | undefined;
}

export function normalizeWhatsAppMessageId(input: NormalizeWhatsAppMessageIdInput): string | undefined {
  const existing = serializedMessageId(input.id);
  if (isSerializedWhatsAppMessageId(existing)) {
    return existing;
  }

  const idRecord = recordValue(input.id);
  const stanzaId = stringValue(idRecord?.id) ?? stringValue(recordValue(idRecord?.id)?.id) ?? existing;
  if (!stanzaId) {
    return input.fallback;
  }

  const remoteChatId = jidString(idRecord?.remote) ?? jidString(recordValue(idRecord?.id)?.remote) ?? input.remoteChatId;
  const rawFromMe = idRecord?.fromMe ?? recordValue(idRecord?.id)?.fromMe ?? input.fromMe;
  const fromMe = typeof rawFromMe === 'boolean' ? rawFromMe : false;
  const participantWid = jidString(idRecord?.participant) ??
    jidString(recordValue(idRecord?.id)?.participant) ??
    input.participantWid;
  return serializeWhatsAppMessageKey({
    fromMe,
    remoteChatId: remoteChatId ?? '',
    stanzaId,
    ...(participantWid ? { participantWid } : {})
  }) ?? input.fallback;
}

export function serializeWhatsAppMessageKey(input: WhatsAppMessageKeyParts): string | undefined {
  const remoteChatId = input.remoteChatId.trim();
  const stanzaId = input.stanzaId.trim();
  if (!remoteChatId || !stanzaId) {
    return undefined;
  }
  const direction = input.fromMe ? 'true' : 'false';
  const participantWid = input.remoteChatId.endsWith('@g.us')
    ? canonicalParticipantWid(input.participantWid)
    : undefined;
  return participantWid
    ? `${direction}_${remoteChatId}_${stanzaId}_${participantWid}`
    : `${direction}_${remoteChatId}_${stanzaId}`;
}

export function isSerializedWhatsAppMessageId(value: string | undefined): value is string {
  return Boolean(value && /^(?:true|false)_[^_]+_[^_]+(?:_.+)?$/.test(value));
}

export function parseSerializedWhatsAppMessageId(value: string | undefined): WhatsAppMessageKeyParts | undefined {
  const trimmed = value?.trim();
  if (!isSerializedWhatsAppMessageId(trimmed)) {
    return undefined;
  }
  const parts = trimmed.split('_');
  if (parts.length < 3) {
    return undefined;
  }
  const [fromMeRaw, remoteChatId, stanzaId, ...participantParts] = parts;
  if ((fromMeRaw !== 'true' && fromMeRaw !== 'false') || !remoteChatId || !stanzaId) {
    return undefined;
  }
  const participantWid = participantParts.join('_').trim();
  return {
    fromMe: fromMeRaw === 'true',
    remoteChatId,
    stanzaId,
    ...(participantWid ? { participantWid } : {})
  };
}

export function whatsAppMessageIdAliases(value: string | undefined): string[] {
  return whatsAppGroupMessageActionCandidateIds(value);
}

export interface WhatsAppMessageIdLookup {
  ids: string[];
  groupStanzaPrefix?: string | undefined;
}

export function whatsAppMessageIdLookup(value: string | undefined): WhatsAppMessageIdLookup {
  const trimmed = value?.trim();
  if (!trimmed) {
    return { ids: [] };
  }
  const parsed = parseSerializedWhatsAppMessageId(trimmed);
  if (!parsed) {
    return { ids: [trimmed] };
  }
  return {
    ids: whatsAppGroupMessageActionCandidateIds(trimmed),
    ...(parsed.remoteChatId.endsWith('@g.us')
      ? { groupStanzaPrefix: `${parsed.fromMe ? 'true' : 'false'}_${parsed.remoteChatId}_${parsed.stanzaId}_` }
      : {})
  };
}

export function matchesWhatsAppMessageIdLookup(candidate: string | undefined, lookup: WhatsAppMessageIdLookup): boolean {
  const trimmed = candidate?.trim();
  if (!trimmed) {
    return false;
  }
  return lookup.ids.includes(trimmed) ||
    Boolean(lookup.groupStanzaPrefix && trimmed.startsWith(lookup.groupStanzaPrefix));
}

export async function resolveWhatsAppGroupMessageActionCandidateIds(
  value: string | undefined,
  resolveParticipantAliases?: WhatsAppParticipantAliasResolver | undefined
): Promise<string[]> {
  const trimmed = value?.trim();
  if (!trimmed) {
    return [];
  }
  const parsed = parseSerializedWhatsAppMessageId(trimmed);
  if (!parsed) {
    return [trimmed];
  }
  if (!resolveParticipantAliases || !parsed.remoteChatId.endsWith('@g.us') || !parsed.participantWid) {
    return whatsAppGroupMessageActionCandidateIds(trimmed);
  }
  let participantAliases: readonly string[] = [];
  try {
    participantAliases = await resolveParticipantAliases(canonicalParticipantWid(parsed.participantWid) ?? parsed.participantWid);
  } catch {
    participantAliases = [];
  }
  return whatsAppGroupMessageActionCandidateIds(trimmed, participantAliases);
}

export function whatsAppGroupMessageActionCandidateIds(
  value: string | undefined,
  participantAliases: readonly string[] = []
): string[] {
  const trimmed = value?.trim();
  if (!trimmed) {
    return [];
  }
  const parsed = parseSerializedWhatsAppMessageId(trimmed);
  if (!parsed) {
    return [trimmed];
  }
  const aliases = new Set<string>([trimmed]);
  const participantWids = parsed.remoteChatId.endsWith('@g.us') && parsed.participantWid
    ? groupMessageActionParticipantCandidates(parsed.participantWid, participantAliases)
    : [parsed.participantWid];
  for (const participantWid of participantWids) {
    const exact = serializeWhatsAppMessageKey({
      ...parsed,
      ...(participantWid ? { participantWid } : {})
    });
    if (exact) {
      aliases.add(exact);
    }
  }
  if (parsed.remoteChatId.endsWith('@g.us') && parsed.participantWid) {
    const withoutParticipant = serializeWhatsAppMessageKey({
      fromMe: parsed.fromMe,
      remoteChatId: parsed.remoteChatId,
      stanzaId: parsed.stanzaId
    });
    if (withoutParticipant) {
      aliases.add(withoutParticipant);
    }
  }
  return [...aliases];
}

function canonicalParticipantWid(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/^([^@:]+):\d+@(.+)$/, '$1@$2');
}

function groupMessageActionParticipantCandidates(
  originalParticipantWid: string,
  participantAliases: readonly string[]
): string[] {
  const original = canonicalParticipantWid(originalParticipantWid) ?? originalParticipantWid.trim();
  const expanded = [
    original,
    ...participantAliases.flatMap((alias) => participantWidVariants(alias))
  ].filter((wid) => wid.length > 0);
  const lids = expanded.filter(isLidWid);
  const phoneWids = expanded.filter(isPhoneWid);
  const others = expanded.filter((wid) => !isLidWid(wid) && !isPhoneWid(wid));
  return uniqueStrings([
    original,
    ...lids,
    ...phoneWids,
    ...others
  ]);
}

function participantWidVariants(value: string): string[] {
  const canonical = canonicalParticipantWid(value) ?? value.trim();
  if (!canonical) {
    return [];
  }
  if (/^\d+@s\.whatsapp\.net$/i.test(canonical)) {
    return [canonical.replace(/@s\.whatsapp\.net$/i, '@c.us')];
  }
  return [canonical];
}

function isLidWid(value: string): boolean {
  return value.endsWith('@lid');
}

function isPhoneWid(value: string): boolean {
  return value.endsWith('@c.us');
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

export function equivalentWhatsAppMessageIds(left: string | undefined, right: string | undefined): boolean {
  const leftTrimmed = left?.trim();
  const rightTrimmed = right?.trim();
  if (!leftTrimmed || !rightTrimmed) {
    return false;
  }
  if (leftTrimmed === rightTrimmed) {
    return true;
  }
  const leftParsed = parseSerializedWhatsAppMessageId(leftTrimmed);
  const rightParsed = parseSerializedWhatsAppMessageId(rightTrimmed);
  if (!leftParsed || !rightParsed) {
    return false;
  }
  return leftParsed.fromMe === rightParsed.fromMe &&
    leftParsed.remoteChatId === rightParsed.remoteChatId &&
    leftParsed.stanzaId === rightParsed.stanzaId &&
    (
      leftParsed.participantWid === rightParsed.participantWid ||
      (leftParsed.remoteChatId.endsWith('@g.us') && rightParsed.remoteChatId.endsWith('@g.us'))
    );
}

export function serializedMessageId(value: unknown): string | undefined {
  const direct = stringValue(value);
  if (direct) {
    return direct;
  }
  const record = recordValue(value);
  if (!record) {
    return undefined;
  }
  const serialized = stringValue(record._serialized);
  if (serialized) {
    return serialized;
  }
  const nestedSerialized = stringValue(recordValue(record.id)?._serialized);
  if (nestedSerialized) {
    return nestedSerialized;
  }
  return stringValue(record.id);
}

export function jidString(value: unknown): string | undefined {
  const direct = stringValue(value);
  if (direct) {
    return direct;
  }

  const record = recordValue(value);
  if (!record) {
    return undefined;
  }

  const serialized = stringValue(record._serialized);
  if (serialized) {
    return serialized;
  }

  const nested = jidString(record.id);
  if (nested) {
    return nested;
  }

  const id = stringValue(record.id);
  if (id?.includes('@')) {
    return id;
  }

  const user = stringValue(record.user) ?? id;
  const server = stringValue(record.server);
  return user && server ? `${user}@${server}` : undefined;
}

export function firstJid(values: unknown[]): string | undefined {
  for (const value of values) {
    const wid = jidString(value);
    if (wid) {
      return wid;
    }
  }
  return undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
