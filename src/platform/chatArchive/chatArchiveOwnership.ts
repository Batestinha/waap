import type { Prisma, PrismaClient } from '@prisma/client';
import { crewRoleOf, readCrews } from '../governance/crews/crewRegistry';
import { normalizeDeviceWid, readRuntimeAccountIdentityMatcher } from '../identity/identityAddressService';
import { parseSerializedWhatsAppMessageId, serializeWhatsAppMessageKey, whatsAppMessageIdLookup } from '../transport/messageIds';
import type { ChatArchiveSearchResult } from './chatArchiveService';

type OwnershipDb = Pick<PrismaClient, 'botSetting' | 'runtimeBinding' | 'waMessage'>;

function observedAddress(value: string | null | undefined): string {
  return normalizeDeviceWid(value ?? '').toLowerCase();
}

function messageStanza(waMsgId: string, chatId: string): string {
  const parsed = parseSerializedWhatsAppMessageId(waMsgId);
  return parsed && parsed.remoteChatId === chatId ? parsed.stanzaId : waMsgId;
}

function authorAddresses(message: ChatArchiveSearchResult): string[] {
  const author = message.authorIdentity;
  const key = parseSerializedWhatsAppMessageId(message.waMsgId);
  return [
    message.authorWid, key?.remoteChatId === message.chatId ? key.participantWid : undefined,
    author?.canonicalWid, author?.referenceWid,
    ...(author?.wids ?? []), ...(author?.lids ?? []),
  ].map(observedAddress).filter(Boolean);
}

/** Classify the authorized page before projecting away account and author identifiers. */
export async function archiveOwnedMessages(
  db: OwnershipDb,
  archiveBindings: readonly string[],
  messages: readonly ChatArchiveSearchResult[],
): Promise<ReadonlySet<string>> {
  if (messages.length === 0) return new Set();
  const registry = await readCrews(db);
  const ownBindings = new Set(archiveBindings);
  for (const binding of archiveBindings) {
    const crew = crewRoleOf(registry, binding)?.crew;
    if (crew) {
      ownBindings.add(crew.employerBindingId);
      for (const worker of crew.workers) ownBindings.add(worker.bindingId);
    }
  }
  const bindings = [...ownBindings];
  const matchesAccount = await readRuntimeAccountIdentityMatcher(db, bindings);
  const owned = new Set<string>();
  const unresolved = [];
  for (const message of messages) {
    const author = authorAddresses(message);
    if (matchesAccount(message.authorIdentity?.identityId, author)) {
      owned.add(message.searchDocumentId);
    } else {
      unresolved.push({ message, author, stanza: messageStanza(message.waMsgId, message.chatId) });
    }
  }
  if (!unresolved.length) return owned;

  // The reader's copy may say fromMe=false for a crew mate's message.
  // Look for its stanza in that chat as recorded by any crew sender.
  const recordedIds = new Set(unresolved.filter(({ message }) => message.fromMe).map(({ message }) => message.waMessageId));
  const stanzaKey = (chatId: string, stanza: string) => JSON.stringify([chatId, stanza]);
  const requestedStanzas = new Set<string>();
  const lookups: Prisma.WaMessageWhereInput[] = [];
  if (recordedIds.size) lookups.push({ id: { in: [...recordedIds] } });
  for (const { message, stanza } of unresolved) {
    const { chatId, timestamp } = message;
    const key = stanzaKey(chatId, stanza);
    if (requestedStanzas.has(key)) continue;
    requestedStanzas.add(key);
    const sent = serializeWhatsAppMessageKey({ fromMe: true, remoteChatId: chatId, stanzaId: stanza });
    const { ids, groupStanzaPrefix } = whatsAppMessageIdLookup(sent);
    lookups.push({ chatId, waMsgId: { in: [stanza, ...ids] } });
    if (groupStanzaPrefix) {
      // The serialized sender copy can carry a different participant suffix.
      // Bound the prefix lookup by the archive's indexed chat/time range.
      lookups.push({ chatId, waMsgId: { startsWith: groupStanzaPrefix },
        timestamp: { gte: new Date(timestamp.getTime() - 60_000), lte: new Date(timestamp.getTime() + 60_000) } });
    }
  }
  const rows = await db.waMessage.findMany({
    where: { runtimeBindingId: { in: bindings }, fromMe: true, OR: lookups },
    select: { id: true, chatId: true, waMsgId: true, authorWid: true },
  });
  const confirmedIds = new Set<string>();
  const confirmedStanzas = new Set<string>();
  const confirmedLids = new Set<string>();
  for (const row of rows) {
    const key = stanzaKey(row.chatId, messageStanza(row.waMsgId, row.chatId));
    if (!requestedStanzas.has(key) && !recordedIds.has(row.id)) continue;
    confirmedIds.add(row.id);
    confirmedStanzas.add(key);
    const wid = observedAddress(row.authorWid);
    if (wid.endsWith('@lid')) confirmedLids.add(wid);
  }
  for (const { message, author, stanza } of unresolved) {
    if (!confirmedIds.has(message.waMessageId) && !confirmedStanzas.has(stanzaKey(message.chatId, stanza))) continue;
    owned.add(message.searchDocumentId);
    // The reader can have the LID even when the sender stored a phone-number JID.
    for (const wid of author) if (wid.endsWith('@lid')) confirmedLids.add(wid);
  }
  for (const { message, author } of unresolved) {
    if (author.some(wid => confirmedLids.has(wid))) owned.add(message.searchDocumentId);
  }
  return owned;
}
