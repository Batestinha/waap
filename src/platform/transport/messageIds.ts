export interface WhatsAppMessageKeyParts {
  fromMe: boolean;
  remoteChatId: string;
  stanzaId: string;
  participantWid?: string | undefined;
}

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
  const participantWid = input.remoteChatId.endsWith('@g.us') ? input.participantWid?.trim() : undefined;
  return participantWid
    ? `${direction}_${remoteChatId}_${stanzaId}_${participantWid}`
    : `${direction}_${remoteChatId}_${stanzaId}`;
}

export function isSerializedWhatsAppMessageId(value: string | undefined): value is string {
  return Boolean(value && /^(?:true|false)_[^_]+_[^_]+(?:_.+)?$/.test(value));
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
