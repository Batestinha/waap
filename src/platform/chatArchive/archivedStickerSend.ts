/** Host-only decision for "Send me this sticker" and "Send me this sticker pack".
 * The browser never supplies a destination. */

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

export interface ArchivedStickerPackFile {
  mediaId: string;
  sha256: string;
  mimeType: string;
  emoji?: string;
}

export interface ArchivedStickerPackFacts {
  scopeId: string;
  archiveChatId: string;
  identityIds: readonly string[];
  stanzaId: string;
  name: string;
  publisher?: string;
  stickers: readonly ArchivedStickerPackFile[];
}

export interface ArchivedStickerPackPluginInput {
  scopeId: string;
  identityId: string;
  deliveryChatId: string;
  chatId: string;
  groupId: string;
  groupWid: string;
  managementMode: string;
  stanzaId: string;
  name: string;
  publisher?: string;
  stickers: readonly ArchivedStickerPackFile[];
  intent: 'offer' | 'send';
}

export type ArchivedStickerActionId = 'send-sticker' | 'send-sticker-pack';

export type ArchivedStickerDecision = {
  result: 'offered' | 'sent' | 'already-sent' | 'refused';
  reason?: string;
  action?: ArchivedStickerActionId;
};

/** The exact retained media from the member-facing archive's authorized message. */
export interface AuthorizedArchivedStickerMedia {
  archiveBindingId: string;
  scopeId: string;
  archiveChatId: string;
  mediaIds: ReadonlySet<string>;
}

export interface ArchivedStickerHost {
  withAuthorizedMedia?<T>(media: AuthorizedArchivedStickerMedia, decide: () => Promise<T>): Promise<T>;
  coveredGroup(scopeId: string, archiveChatId: string): Promise<{ groupId: string; groupWid: string; managementMode: string } | undefined>;
  currentMembers(scopeId: string): Promise<readonly string[]>;
  deliveryChatId(identityId: string): Promise<string | undefined>;
  plugin(input: ArchivedStickerPluginInput): Promise<ArchivedStickerDecision>;
  pluginPack?(input: ArchivedStickerPackPluginInput): Promise<ArchivedStickerDecision>;
}

export interface ArchivedStickerMessage {
  messageType: string;
  waMsgId: string;
  payloadJson?: unknown;
  media?: ReadonlyArray<{
    id: string;
    filename?: string | null | undefined;
    mimeType?: string | null | undefined;
    sha256?: string | null | undefined;
    hasBinary: boolean;
    expiresAt?: Date | null | undefined;
  }> | undefined;
}

const WEBP = 'image/webp';
/** WhatsApp native packs hold at most 60 stickers. */
const PACK_LIMIT = 60;
const OFFER_TTL_MS = 30_000;
const OFFER_CACHE_MAX = 200;
/** A send keeps looking only while another scope might still be allowed to deliver. */
const CONTINUE_SEND = new Set([
  'not-covered', 'observe-only', 'not-a-member', 'no-delivery-chat', 'disabled', 'membership-unavailable', 'not-offered', 'pack-unavailable'
]);

const offerCache = new Map<string, { at: number; decision: ArchivedStickerDecision }>();

export function clearArchivedStickerOfferCache(): void {
  offerCache.clear();
}

export function archivedStickerActionLabel(locale: 'en' | 'pt-PT' | undefined): string {
  return locale === 'pt-PT' ? 'Envia-me este autocolante' : 'Send me this sticker';
}

export function archivedStickerPackActionLabel(locale: 'en' | 'pt-PT' | undefined): string {
  return locale === 'pt-PT' ? 'Envia-me este pacote de autocolantes' : 'Send me this sticker pack';
}

export function archivedStickerPackSelectedLabel(locale: 'en' | 'pt-PT' | undefined): string {
  return locale === 'pt-PT' ? 'Envia-me os autocolantes selecionados' : 'Send me the selected stickers';
}

export function archivedStickerPackViewLabel(locale: 'en' | 'pt-PT' | undefined): string {
  return locale === 'pt-PT' ? 'Ver pacote de autocolantes' : 'View sticker pack';
}

export function archivedStickerPackCountLabel(locale: 'en' | 'pt-PT' | undefined, count: number): string {
  if (locale === 'pt-PT') return count === 1 ? '1 autocolante' : `${count} autocolantes`;
  return count === 1 ? '1 sticker' : `${count} stickers`;
}

export function archivedStickerPackCreatedByLabel(locale: 'en' | 'pt-PT' | undefined, publisher: string): string {
  return locale === 'pt-PT' ? `Criado por ${publisher}` : `Created by ${publisher}`;
}

export function archivedStickerPackCloseLabel(locale: 'en' | 'pt-PT' | undefined): string {
  return locale === 'pt-PT' ? 'Fechar' : 'Close';
}

function keptWebp(media: NonNullable<ArchivedStickerMessage['media']>[number], now: Date): boolean {
  return media.hasBinary
    && (!media.expiresAt || media.expiresAt > now)
    && media.mimeType?.split(';')[0]?.trim().toLowerCase() === WEBP
    && /^[a-f0-9]{64}$/.test(media.sha256 ?? '');
}

/** One retained WebP sticker. Documents, albums, and octet-stream files are not sniffed into this. */
export function retainedWebpSticker(message: ArchivedStickerMessage, now: Date): ArchivedStickerMedia | undefined {
  if (message.messageType !== 'sticker') return undefined;
  const kept = (message.media ?? []).filter((media) => keptWebp(media, now));
  if (kept.length !== 1) return undefined;
  const media = kept[0]!;
  return { mediaId: media.id, stanzaId: message.waMsgId, sha256: media.sha256!, mimeType: WEBP };
}

interface PackPayloadSticker { fileName: string; emoji?: string; lottie?: boolean }
interface PackPayload {
  name?: string;
  publisher?: string;
  thumbnail?: string;
  stickers: PackPayloadSticker[];
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readPackPayload(payload: unknown): PackPayload | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as { kind?: unknown; stickerPack?: unknown };
  if (record.kind !== 'sticker_pack' || !record.stickerPack || typeof record.stickerPack !== 'object') return undefined;
  const pack = record.stickerPack as { name?: unknown; publisher?: unknown; thumbnailFileName?: unknown; stickers?: unknown };
  const stickers = Array.isArray(pack.stickers) ? pack.stickers.flatMap((entry): PackPayloadSticker[] => {
    if (!entry || typeof entry !== 'object') return [];
    const sticker = entry as { fileName?: unknown; emoji?: unknown; lottie?: unknown };
    const fileName = textOf(sticker.fileName);
    if (!fileName) return [];
    const emoji = textOf(sticker.emoji);
    return [{ fileName, ...(emoji ? { emoji } : {}), ...(sticker.lottie === true ? { lottie: true } : {}) }];
  }) : [];
  const name = textOf(pack.name);
  const publisher = textOf(pack.publisher);
  const thumbnail = textOf(pack.thumbnailFileName);
  return { ...(name ? { name } : {}), ...(publisher ? { publisher } : {}), ...(thumbnail ? { thumbnail } : {}), stickers };
}

export interface ArchivedStickerPack {
  name: string;
  publisher?: string;
  stanzaId: string;
  stickers: ArchivedStickerPackFile[];
}

/** A native pack whose every non-Lottie sticker is still a retained WebP. An empty archive row is not sendable. */
export function retainedWebpStickerPack(message: ArchivedStickerMessage, now: Date): ArchivedStickerPack | undefined {
  if (message.messageType !== 'sticker_pack') return undefined;
  const payload = readPackPayload(message.payloadJson);
  const media = (message.media ?? []).filter((item) => keptWebp(item, now));
  const byName = new Map<string, (typeof media)[number]>();
  for (const item of media) {
    if (item.filename && !byName.has(item.filename)) byName.set(item.filename, item);
  }
  const described = payload?.stickers ?? [];
  const chosen: ArchivedStickerPackFile[] = [];
  if (described.length) {
    for (const sticker of described) {
      if (sticker.lottie) continue;
      const file = byName.get(sticker.fileName);
      if (!file || file.filename === payload?.thumbnail) return undefined;
      chosen.push({
        mediaId: file.id, sha256: file.sha256!, mimeType: WEBP, ...(sticker.emoji ? { emoji: sticker.emoji } : {})
      });
    }
  } else {
    for (const item of media) {
      if (item.filename && item.filename === payload?.thumbnail) continue;
      chosen.push({ mediaId: item.id, sha256: item.sha256!, mimeType: WEBP });
    }
  }
  if (!chosen.length || chosen.length > PACK_LIMIT) return undefined;
  const name = (payload?.name ?? '').slice(0, 128) || 'Stickers';
  return { name, ...(payload?.publisher ? { publisher: payload.publisher.slice(0, 128) } : {}), stanzaId: message.waMsgId, stickers: chosen };
}

/** Selected files in pack order. An id that is not a sendable sticker refuses the selection. */
function pickPackStickers(pack: ArchivedStickerPack, mediaIds: readonly string[]): ArchivedStickerPackFile[] | undefined {
  const wanted = new Set<string>();
  for (const id of mediaIds) {
    if (!wanted.has(id)) wanted.add(id);
  }
  if (wanted.size < 1 || wanted.size > PACK_LIMIT) return undefined;
  const chosen: ArchivedStickerPackFile[] = [];
  const seen = new Set<string>();
  for (const sticker of pack.stickers) {
    if (!wanted.has(sticker.mediaId) || seen.has(sticker.mediaId)) continue;
    seen.add(sticker.mediaId);
    chosen.push(sticker);
  }
  return chosen.length === wanted.size ? chosen : undefined;
}

type MemberGate = { result: 'refused'; reason: string } | {
  group: { groupId: string; groupWid: string; managementMode: string };
  identityId: string;
  deliveryChatId: string;
};

function isRefusal(gate: MemberGate): gate is { result: 'refused'; reason: string } {
  return 'result' in gate;
}

/** Group coverage and current membership are independent reads. */
async function authorizeMember(host: ArchivedStickerHost, facts: {
  scopeId: string; archiveChatId: string; identityIds: readonly string[];
}): Promise<MemberGate> {
  const [group, members] = await Promise.all([
    host.coveredGroup(facts.scopeId, facts.archiveChatId),
    host.currentMembers(facts.scopeId)
  ]);
  if (!group || group.groupWid !== facts.archiveChatId) return { result: 'refused', reason: 'not-covered' };
  const memberSet = new Set(members);
  const identityId = [...facts.identityIds].filter((id) => memberSet.has(id)).sort()[0];
  if (!identityId) return { result: 'refused', reason: 'not-a-member' };
  const deliveryChatId = await host.deliveryChatId(identityId);
  if (!deliveryChatId) return { result: 'refused', reason: 'no-delivery-chat' };
  return { group, identityId, deliveryChatId };
}

/** Picks one current member and asks the plugin. A non-member never reaches the plugin. */
export async function runArchivedSticker(
  host: ArchivedStickerHost,
  facts: ArchivedStickerFacts,
  intent: 'offer' | 'send'
): Promise<ArchivedStickerDecision> {
  const gate = await authorizeMember(host, facts);
  if (isRefusal(gate)) return gate;
  return host.plugin({
    scopeId: facts.scopeId,
    identityId: gate.identityId,
    deliveryChatId: gate.deliveryChatId,
    chatId: facts.archiveChatId,
    groupId: gate.group.groupId,
    groupWid: gate.group.groupWid,
    mediaId: facts.mediaId,
    stanzaId: facts.stanzaId,
    sha256: facts.sha256,
    mimeType: facts.mimeType,
    managementMode: gate.group.managementMode,
    intent
  });
}

export async function runArchivedStickerPack(
  host: ArchivedStickerHost,
  facts: ArchivedStickerPackFacts,
  intent: 'offer' | 'send'
): Promise<ArchivedStickerDecision> {
  const gate = await authorizeMember(host, facts);
  if (isRefusal(gate)) return gate;
  if (!host.pluginPack) return { result: 'refused', reason: 'pack-unavailable' };
  return host.pluginPack({
    scopeId: facts.scopeId,
    identityId: gate.identityId,
    deliveryChatId: gate.deliveryChatId,
    chatId: facts.archiveChatId,
    groupId: gate.group.groupId,
    groupWid: gate.group.groupWid,
    managementMode: gate.group.managementMode,
    stanzaId: facts.stanzaId,
    name: facts.name,
    ...(facts.publisher ? { publisher: facts.publisher } : {}),
    stickers: facts.stickers,
    intent
  });
}

function cachedOffer(key: string): ArchivedStickerDecision | undefined {
  const hit = offerCache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > OFFER_TTL_MS) {
    offerCache.delete(key);
    return undefined;
  }
  return hit.decision;
}

function rememberOffer(key: string, decision: ArchivedStickerDecision): ArchivedStickerDecision {
  if (decision.result !== 'offered') return decision;
  if (offerCache.size >= OFFER_CACHE_MAX) {
    const oldest = offerCache.keys().next().value;
    if (oldest) offerCache.delete(oldest);
  }
  offerCache.set(key, { at: Date.now(), decision });
  return decision;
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
    /** Pack send only. Offers ignore it and still cover the whole pack. */
    mediaIds?: readonly string[] | undefined;
  }
): Promise<ArchivedStickerDecision> {
  const sticker = input.message ? retainedWebpSticker(input.message, input.now) : undefined;
  const pack = !sticker && input.message ? retainedWebpStickerPack(input.message, input.now) : undefined;
  if (!sticker && !pack) {
    return { result: 'refused', reason: input.message?.messageType === 'sticker_pack' ? 'not-a-pack' : 'not-a-sticker' };
  }
  const action: ArchivedStickerActionId = sticker ? 'send-sticker' : 'send-sticker-pack';
  let packFiles = pack?.stickers;
  let singleFromPack: ArchivedStickerMedia | undefined;
  if (pack && input.intent === 'send' && input.mediaIds && input.mediaIds.length > 0) {
    const picked = pickPackStickers(pack, input.mediaIds);
    if (!picked) return { result: 'refused', reason: 'not-a-pack', action };
    if (picked.length === 1) {
      const file = picked[0]!;
      singleFromPack = { mediaId: file.mediaId, stanzaId: pack.stanzaId, sha256: file.sha256, mimeType: file.mimeType };
    } else {
      packFiles = picked;
    }
  }
  const scopeIds = [...new Set(input.scopeIds)].sort();
  const contentKey = sticker
    ? sticker.sha256
    : singleFromPack
      ? singleFromPack.sha256
      : packFiles!.map((item) => item.sha256).join('\n');
  const cacheKey = [
    action, scopeIds.join('\n'), [...input.identityIds].sort().join('\n'),
    sticker?.stanzaId ?? pack!.stanzaId, contentKey
  ].join('\u0000');
  if (input.intent === 'offer') {
    const cached = cachedOffer(cacheKey);
    if (cached) return cached;
  } else offerCache.delete(cacheKey);
  let decision: ArchivedStickerDecision = { result: 'refused', reason: 'not-offered', action };
  for (const scopeId of scopeIds) {
    const facts = { scopeId, archiveChatId: input.archiveChatId, identityIds: input.identityIds };
    const result = sticker
      ? await runArchivedSticker(host, { ...sticker, ...facts }, input.intent)
      : singleFromPack
        ? await runArchivedSticker(host, { ...singleFromPack, ...facts }, input.intent)
        : await runArchivedStickerPack(host, { ...pack!, stickers: packFiles!, ...facts }, input.intent);
    decision = { ...result, action };
    if (input.intent === 'offer' && decision.result === 'offered') break;
    if (input.intent === 'send' && (decision.result === 'sent' || decision.result === 'already-sent')) break;
    if (input.intent === 'send' && decision.result === 'offered') {
      decision = { result: 'refused', reason: 'not-sent', action };
      break;
    }
    if (input.intent === 'send' && !CONTINUE_SEND.has(decision.reason ?? '')) break;
  }
  return input.intent === 'offer' ? rememberOffer(cacheKey, decision) : decision;
}
