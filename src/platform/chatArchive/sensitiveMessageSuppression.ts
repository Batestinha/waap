import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { NormalizedMessage } from '../transport/transportTypes';

type SuppressionDatabase = Pick<PrismaClient, 'sensitiveMessageSuppression'> & Partial<Pick<PrismaClient, 'topomareMfaWhatsappReceipt' | '$queryRaw'>>;
type LegacyOtpReceipt = { purpose: string; challengeHmac: string };
const OTP_PREFIXES: Readonly<Record<string, string>> = {
  TOPOMARE_LOGIN_OTP: 'topomare-login-otp',
  TOPOMARE_PASSWORD_RECOVERY_OTP: 'topomare-password-recovery-otp',
  TOPOMARE_REGISTRATION_OTP: 'topomare-registration-otp'
};

/** Keep the optional reply relation outside the per-ID disjunction. Prisma
 * otherwise emits one join per suppressed ID, making every archive page pay
 * for dozens of identical reply-table scans and expensive query planning.
 * The predicate still excludes both the sensitive message and its replies. */
export function sensitiveArchiveMessageExclusion(providerIds: Iterable<string>): Prisma.WaMessageWhereInput {
  const ids = [...new Set(providerIds)];
  if (!ids.length) return {};
  return { NOT: { OR: [
    ...ids.map(id => ({ waMsgId: { contains: id } })),
    { reply: { is: { OR: ids.map(id => ({ targetWaMsgId: { contains: id } })) } } }
  ] } };
}

/** Archived rows that carry a suppressed provider id, or quote one. A WhatsApp
 * message id is serialized as `<fromMe>_<chat>_<providerId>[_<participant>]`
 * (see providerId below); bot outbox rows use their own opaque ids. Matching
 * the provider segment exactly lets Postgres hash-join the suppressed ids
 * instead of evaluating one `LIKE '%id%'` per suppression for every archived
 * message, which made every archive listing pay seconds for nothing. Each
 * chunk stays well under the 32767-parameter limit. */
export async function suppressedArchiveMessageIds(db: SuppressionDatabase, runtimeBindingId: string, providerIds: Iterable<string>): Promise<string[]> {
  const ids = [...new Set(providerIds)];
  if (!ids.length) return [];
  if (!db.$queryRaw) throw new Error('Suppressed archive message lookup requires raw SQL access.');
  const found = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += 2000) {
    const suppressed = Prisma.sql`SELECT unnest(ARRAY[${Prisma.join(ids.slice(offset, offset + 2000))}]::text[]) AS id`;
    const rows = await db.$queryRaw<Array<{ id: string }>>`WITH s AS (${suppressed})
      SELECT m.id FROM "WaMessage" m JOIN s ON s.id = split_part(m."waMsgId", '_', 3) WHERE m."runtimeBindingId" = ${runtimeBindingId}
      UNION SELECT m.id FROM "WaMessage" m JOIN s ON s.id = m."waMsgId" WHERE m."runtimeBindingId" = ${runtimeBindingId}
      UNION SELECT r."waMessageId" FROM "WaMessageReply" r JOIN "WaMessage" m ON m.id = r."waMessageId" JOIN s ON s.id = split_part(r."targetWaMsgId", '_', 3) WHERE m."runtimeBindingId" = ${runtimeBindingId}
      UNION SELECT r."waMessageId" FROM "WaMessageReply" r JOIN "WaMessage" m ON m.id = r."waMessageId" JOIN s ON s.id = r."targetWaMsgId" WHERE m."runtimeBindingId" = ${runtimeBindingId}`;
    for (const row of rows) found.add(row.id);
  }
  return [...found];
}

/** Exclude already resolved archived rows by primary key. */
export function archivedMessageIdExclusion(messageIds: Iterable<string>): Prisma.WaMessageWhereInput {
  const ids = [...new Set(messageIds)];
  return ids.length ? { id: { notIn: ids } } : {};
}

function privateChatId(chatId: string): string | undefined {
  const normalized = chatId.trim().replace(/@c\.us$/u, '@s.whatsapp.net');
  return /^[0-9]+@(?:s\.whatsapp\.net|lid)$/u.test(normalized) ? normalized : undefined;
}

function legacyIds(receipt: LegacyOtpReceipt, chatId: string): string[] {
  const prefix = OTP_PREFIXES[receipt.purpose];
  if (!prefix || !/^[a-f0-9]{64}$/u.test(receipt.challengeHmac)) return [];
  const key = `${prefix}:v2:${receipt.challengeHmac}`;
  return [sensitiveProviderMessageId(chatId, key), sensitiveProviderMessageId(chatId, `${key}:explanation`)];
}

async function legacyReceipts(db: SuppressionDatabase, whatsAppAccountId: string): Promise<LegacyOtpReceipt[]> {
  if (!db.topomareMfaWhatsappReceipt) throw new Error('Legacy sensitive message provenance is unavailable.');
  // Include ambiguous and failed sends: provider acceptance may precede a lost response.
  return db.topomareMfaWhatsappReceipt.findMany({ where: { whatsAppAccountId }, select: { purpose: true, challengeHmac: true } });
}

/** Existing receipt keys identify past OTP sends without inspecting message text. */
export async function backfillLegacySensitiveMessages(input: {
  db: SuppressionDatabase; runtimeBindingId: string; whatsAppAccountId: string;
  candidateChatIds: readonly string[]; observedMessageIds: readonly string[];
}): Promise<{ receiptCount: number; candidateChatCount: number; registeredProviderIds: number; unresolvedReceiptCount: number }> {
  const receipts = await legacyReceipts(input.db, input.whatsAppAccountId);
  const serializedChats = input.observedMessageIds.map(id => /^(?:true|false)_([^_]+)_/u.exec(id)?.[1] ?? '');
  const chats = [...new Set([...input.candidateChatIds, ...serializedChats].map(privateChatId).filter((chat): chat is string => Boolean(chat)))];
  const observed = new Set(input.observedMessageIds.map(providerId));
  let registeredProviderIds = 0;
  let unresolvedReceiptCount = 0;
  let pending: Array<{ runtimeBindingId: string; providerMessageId: string; purpose: string }> = [];
  const flush = async () => {
    if (!pending.length) return;
    registeredProviderIds += (await input.db.sensitiveMessageSuppression.createMany({ data: pending, skipDuplicates: true })).count;
    pending = [];
  };
  for (const receipt of receipts) {
    let observedReceipt = false;
    for (const chat of chats) {
      const ids = legacyIds(receipt, chat);
      if (!ids.some(id => observed.has(id))) continue;
      observedReceipt = true;
      // The exact observed ID proves this destination. Register its code and
      // explanation together without persisting a receipt×address Cartesian set.
      for (const providerMessageId of ids) {
        pending.push({ runtimeBindingId: input.runtimeBindingId, providerMessageId, purpose: receipt.purpose });
        if (pending.length >= 500) await flush();
      }
    }
    if (!observedReceipt) unresolvedReceiptCount++;
  }
  await flush();
  return { receiptCount: receipts.length, candidateChatCount: chats.length, registeredProviderIds, unresolvedReceiptCount };
}

/** Keep aligned with whatsmeow idempotentSendRequestExtra. Contains no secret text. */
export function sensitiveProviderMessageId(chatId: string, idempotencyKey: string): string {
  const chat = chatId.trim().replace(/@c\.us$/u, '@s.whatsapp.net');
  if (!chat || !idempotencyKey.trim()) throw new Error('Sensitive sends require a chat and idempotency key.');
  return `3EB0${createHash('sha256').update(`${chat}\0${idempotencyKey.trim()}`).digest('hex').slice(0, 18).toUpperCase()}`;
}

export function isSuppressedArchiveMessageId(messageId: string, suppressedProviderIds: ReadonlySet<string>): boolean {
  return suppressedProviderIds.has(providerId(messageId));
}

function providerId(messageId: string): string {
  return /^(?:true|false)_[^_]+_([^_]+)(?:_.*)?$/u.exec(messageId)?.[1] ?? messageId;
}

export class SensitiveMessageSuppressionService {
  private legacy: Promise<LegacyOtpReceipt[]> | undefined;
  private exclusion: Promise<Prisma.WaMessageWhereInput> | undefined;
  constructor(
    private readonly db: SuppressionDatabase,
    private readonly runtimeBindingId: string,
    private readonly whatsAppAccountId?: string
  ) {
    if (!runtimeBindingId.trim()) throw new Error('Sensitive provenance requires a runtime identity.');
  }

  async register(input: { chatId: string; idempotencyKey: string; purpose: string }): Promise<void> {
    const key = { runtimeBindingId: this.runtimeBindingId, providerMessageId: sensitiveProviderMessageId(input.chatId, input.idempotencyKey) };
    await this.db.sensitiveMessageSuppression.upsert({
      where: { runtimeBindingId_providerMessageId: key },
      create: { ...key, purpose: input.purpose }, update: {}
    });
  }

  async isSuppressed(messageId: string, fallbackChatId?: string): Promise<boolean> {
    if (await this.db.sensitiveMessageSuppression.findUnique({
      where: { runtimeBindingId_providerMessageId: { runtimeBindingId: this.runtimeBindingId, providerMessageId: providerId(messageId) } },
      select: { id: true }
    })) return true;
    if (!this.whatsAppAccountId) return false;
    const serializedChat = /^(?:true|false)_([^_]+)_/u.exec(messageId)?.[1];
    const chat = privateChatId(serializedChat ?? fallbackChatId ?? '');
    if (!chat) return false;
    this.legacy ??= legacyReceipts(this.db, this.whatsAppAccountId).catch(error => { this.legacy = undefined; throw error; });
    const id = providerId(messageId);
    for (const receipt of await this.legacy) {
      if (!legacyIds(receipt, chat).includes(id)) continue;
      const key = { runtimeBindingId: this.runtimeBindingId, providerMessageId: id };
      await this.db.sensitiveMessageSuppression.upsert({ where: { runtimeBindingId_providerMessageId: key }, create: { ...key, purpose: receipt.purpose }, update: {} });
      return true;
    }
    return false;
  }

  async suppressedProviderIds(messageIds?: string[]): Promise<Set<string>> {
    const rows = await this.db.sensitiveMessageSuppression.findMany({
      where: { runtimeBindingId: this.runtimeBindingId,
        ...(messageIds ? { providerMessageId: { in: [...new Set(messageIds.map(providerId))] } } : {}) }, select: { providerMessageId: true }
    });
    return new Set(rows.map(row => row.providerMessageId));
  }

  /** WaMessage predicate hiding suppressed messages and their quotes from archive reads.
   * Concurrent callers of one read share a single resolution; nothing is kept
   * between reads so a message archived later is excluded on the next read. */
  async archiveExclusion(): Promise<Prisma.WaMessageWhereInput> {
    if (this.exclusion) return this.exclusion;
    const pending = this.resolveArchiveExclusion().finally(() => { if (this.exclusion === pending) this.exclusion = undefined; });
    this.exclusion = pending;
    return pending;
  }

  private async resolveArchiveExclusion(): Promise<Prisma.WaMessageWhereInput> {
    const suppressed = await this.suppressedProviderIds();
    if (!suppressed.size) return {};
    // Stores without raw SQL (unit fakes) keep the pattern predicate.
    if (!this.db.$queryRaw) return sensitiveArchiveMessageExclusion(suppressed);
    const ids = await suppressedArchiveMessageIds(this.db, this.runtimeBindingId, suppressed);
    // A very large resolved set would bloat every query; the pattern predicate is slower but bounded.
    return ids.length > 5000 ? sensitiveArchiveMessageExclusion(suppressed) : archivedMessageIdExclusion(ids);
  }

  async sanitize(message: NormalizedMessage): Promise<NormalizedMessage | null> {
    // Drop the complete quote-bearing message: raw payloads may duplicate quoted
    // text outside replyTo, so merely removing that field cannot protect a code.
    if (await this.isSuppressed(message.id, message.chatId)) return null;
    if (message.replyTo?.messageId && await this.isSuppressed(message.replyTo.messageId, message.chatId)) return null;
    return message;
  }
}
