/** Host-only decision for "Send me this sticker". The browser never supplies a destination. */

export interface ArchivedStickerMedia {
  mediaId: string;
  stanzaId: string;
  sha256: string;
  mimeType: string;
}

export interface ArchivedStickerFacts extends ArchivedStickerMedia {
  scopeId: string;
  archiveChatId: string;
  identityIds: readonly string[];
}

export interface ArchivedStickerPluginInput {
  scopeId: string;
  identityId: string;
  deliveryChatId: string;
  chatId: string;
  groupId: string;
  groupWid: string;
  mediaId: string;
  stanzaId: string;
  sha256: string;
  mimeType: string;
  managementMode: string;
  intent: 'offer' | 'send';
}

export type ArchivedStickerDecision = {
  result: 'offered' | 'sent' | 'already-sent' | 'refused';
  reason?: string;
};

export interface ArchivedStickerHost {
  coveredGroup(scopeId: string, archiveChatId: string): Promise<{ groupId: string; groupWid: string; managementMode: string } | undefined>;
  currentMembers(scopeId: string): Promise<readonly string[]>;
  deliveryChatId(identityId: string): Promise<string | undefined>;
  plugin(input: ArchivedStickerPluginInput): Promise<ArchivedStickerDecision>;
}

export interface ArchivedStickerMessage {
  messageType: string;
  waMsgId: string;
  media?: ReadonlyArray<{
    id: string;
    mimeType?: string | null | undefined;
    sha256?: string | null | undefined;
    hasBinary: boolean;
    expiresAt?: Date | null | undefined;
  }> | undefined;
}

const WEBP = 'image/webp';

export function archivedStickerActionLabel(locale: 'en' | 'pt-PT' | undefined): string {
  return locale === 'pt-PT' ? 'Envia-me este autocolante' : 'Send me this sticker';
}

/** One retained WebP sticker. Documents, albums, and octet-stream files are not sniffed into this. */
export function retainedWebpSticker(message: ArchivedStickerMessage, now: Date): ArchivedStickerMedia | undefined {
  if (message.messageType !== 'sticker') return undefined;
  const kept = (message.media ?? []).filter((media) => media.hasBinary
    && (!media.expiresAt || media.expiresAt > now)
    && media.mimeType?.split(';')[0]?.trim().toLowerCase() === WEBP
    && /^[a-f0-9]{64}$/.test(media.sha256 ?? ''));
  if (kept.length !== 1) return undefined;
  const media = kept[0]!;
  return { mediaId: media.id, stanzaId: message.waMsgId, sha256: media.sha256!, mimeType: WEBP };
}

/** Picks one current member and asks the plugin. A non-member never reaches the plugin. */
export async function runArchivedSticker(
  host: ArchivedStickerHost,
  facts: ArchivedStickerFacts,
  intent: 'offer' | 'send'
): Promise<ArchivedStickerDecision> {
  const group = await host.coveredGroup(facts.scopeId, facts.archiveChatId);
  if (!group || group.groupWid !== facts.archiveChatId) return { result: 'refused', reason: 'not-covered' };
  if (group.managementMode !== 'ASSIST' && group.managementMode !== 'MANAGE') {
    return { result: 'refused', reason: 'observe-only' };
  }
  const members = new Set(await host.currentMembers(facts.scopeId));
  const identityId = [...facts.identityIds].filter((id) => members.has(id)).sort()[0];
  if (!identityId) return { result: 'refused', reason: 'not-a-member' };
  const deliveryChatId = await host.deliveryChatId(identityId);
  if (!deliveryChatId) return { result: 'refused', reason: 'no-delivery-chat' };
  return host.plugin({
    scopeId: facts.scopeId,
    identityId,
    deliveryChatId,
    chatId: facts.archiveChatId,
    groupId: group.groupId,
    groupWid: group.groupWid,
    mediaId: facts.mediaId,
    stanzaId: facts.stanzaId,
    sha256: facts.sha256,
    mimeType: facts.mimeType,
    managementMode: group.managementMode,
    intent
  });
}

export async function decideArchivedSticker(
  host: ArchivedStickerHost,
  input: {
    message: ArchivedStickerMessage | null | undefined;
    archiveChatId: string;
    identityIds: readonly string[];
    scopeIds: readonly string[];
    now: Date;
    intent: 'offer' | 'send';
  }
): Promise<ArchivedStickerDecision> {
  const sticker = input.message ? retainedWebpSticker(input.message, input.now) : undefined;
  if (!sticker) return { result: 'refused', reason: 'not-a-sticker' };
  const scopeIds = [...new Set(input.scopeIds)].sort();
  const facts = (scopeId: string): ArchivedStickerFacts => ({
    ...sticker, scopeId, archiveChatId: input.archiveChatId, identityIds: input.identityIds
  });
  const offerAcrossScopes = async (): Promise<{ scopeId?: string; decision: ArchivedStickerDecision }> => {
    let decision: ArchivedStickerDecision = { result: 'refused', reason: 'not-offered' };
    for (const scopeId of scopeIds) {
      decision = await runArchivedSticker(host, facts(scopeId), 'offer');
      if (decision.result === 'offered') return { scopeId, decision };
    }
    return { decision };
  };
  if (input.intent === 'send') {
    const offer = await offerAcrossScopes();
    if (!offer.scopeId) return offer.decision;
    const sent = await runArchivedSticker(host, facts(offer.scopeId), 'send');
    return sent.result === 'offered' ? { result: 'refused', reason: 'not-sent' } : sent;
  }
  return (await offerAcrossScopes()).decision;
}
