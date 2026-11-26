import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { isSuppressedArchiveMessageId, SensitiveMessageSuppressionService } from '../chatArchive/sensitiveMessageSuppression';
import { logger } from '../logging/logger';
import { conversationPractices, conversationStickerPractice } from './personalityConversation';
import { practiceSummary, personalityEvidenceKeys, refreshPersonalitySummary } from './personalityStore';
import { personalityArchiveTextTypes, personalityHumanAuthors, personalitySources, selectedPersonalitySources } from './personalitySources';

const prefix = 'assistant.personality.conversation.';
const day = 86_400_000;
const pageSize = 120;
const cursorSchema = z.object({ time: z.string().datetime(), id: z.string() });
const learningSchema = z.object({
  scopeId: z.string().min(1),
  profileId: z.string().min(1),
  since: z.string().datetime(),
  cursors: z.record(z.string(), cursorSchema),
  scanned: z.number().int().nonnegative()
});
type Learning = z.infer<typeof learningSchema>;
type Cursor = z.infer<typeof cursorSchema>;

export function conversationSetting(accountId: string, scopeId: string, identityId: string) {
  return { whatsAppAccountId: accountId, key: prefix + identityId + '.' + scopeId };
}

export function readConversationSetting(value: unknown): Learning | undefined {
  const parsed = learningSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function newConversationLearning(scopeId: string, profileId: string, now: Date, history: boolean): Learning {
  return { scopeId, profileId, since: new Date(now.getTime() - (history ? 365 * day : 0)).toISOString(), cursors: {}, scanned: 0 };
}

async function archivedConversationPage(tx: Prisma.TransactionClient, binding: string, group: string, since: Date, cursor: Cursor | undefined, now: Date) {
  const location = { runtimeBindingId: binding, chatId: group };
  const position = cursor && new Date(cursor.time);
  const page = await tx.waMessageSearchDocument.findMany({
    where: { ...location, paginationTimestamp: { gte: position ?? since, lte: now },
      ...(position && cursor ? { OR: [{ paginationTimestamp: { gt: position } }, { paginationTimestamp: position, id: { gt: cursor.id } }] } : {}) },
    orderBy: [{ paginationTimestamp: 'asc' }, { id: 'asc' }], take: pageSize, select: { id: true, paginationTimestamp: true }
  });
  const last = page.at(-1);
  if (!last) return;
  const rows = await tx.waMessageSearchDocument.findMany({
    where: { ...location, id: { in: page.map(row => row.id) }, timestamp: { gte: since, lte: now },
      chat: { context: 'GROUP' }, authorWid: { not: null }, fromMe: false, redactedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      AND: [{ OR: [{ messageType: 'sticker', message: { messageType: 'sticker' } },
        { messageType: { in: personalityArchiveTextTypes }, bodyLength: { gt: 0, lte: 4096 } }] }],
      message: { ...location, fromMe: false,
        archiveDisposition: 'user_content', objectStateEvents: { none: { eventKind: 'MESSAGE_EDIT' } } } },
    select: { id: true, authorWid: true, timestamp: true, messageType: true,
      message: { select: { waMsgId: true, reply: { select: { targetWaMsgId: true } } } } }
  });
  const references = rows.flatMap(({ message }) => [message.waMsgId, ...(message.reply ? [message.reply.targetWaMsgId] : [])]);
  const suppressed = await new SensitiveMessageSuppressionService(tx, binding).suppressedProviderIds(references);
  const visible = rows.filter(({ message }) => !isSuppressedArchiveMessageId(message.waMsgId, suppressed) &&
    !(message.reply && isSuppressedArchiveMessageId(message.reply.targetWaMsgId, suppressed)));
  const humans = await personalityHumanAuthors(tx, [...new Set(visible.flatMap(row => row.authorWid ?? []))]);
  const sources = new Map<string, { author: string; timestamp: Date }>();
  const observations: { author: string; timestamp: Date; practice: string }[] = [];
  for (const row of visible) {
    const author = row.authorWid && humans.get(row.authorWid);
    if (!author) continue;
    const source = { author, timestamp: row.timestamp };
    if (row.messageType === 'sticker') {
      observations.push({ ...source, practice: conversationStickerPractice(Boolean(row.message.reply)) });
    } else {
      sources.set(row.id, source);
    }
  }
  const bodies = await tx.waMessageSearchDocument.findMany({ where: { id: { in: [...sources.keys()] } },
    select: { id: true, bodyText: true } });
  for (const { id, bodyText } of bodies) {
    const source = sources.get(id);
    if (!source) continue;
    for (const practice of conversationPractices(bodyText)) observations.push({ ...source, practice });
  }
  return { scanned: page.length, cursor: { time: last.paginationTimestamp.toISOString(), id: last.id }, observations };
}

async function recordConversationPage(tx: Prisma.TransactionClient, profileId: string, summary: Prisma.JsonValue,
  observations: NonNullable<Awaited<ReturnType<typeof archivedConversationPage>>>['observations']) {
  const votes = observations.map(({ author, timestamp, practice }) => {
    const isoDay = timestamp.toISOString().slice(0, 10);
    // A member contributes at most once per practice and UTC day across the whole scope.
    return { profileId, ...personalityEvidenceKeys(profileId, '', author, false, practice + ':' + isoDay),
      practice, weight: 2, occurredAt: new Date(isoDay) };
  });
  const { count } = await tx.assistantScopeEvidence.createMany({ data: votes, skipDuplicates: true });
  if (!count) return;
  const practices = [...new Set(votes.map(vote => vote.practice))];
  const members = [...new Set(votes.map(vote => vote.memberKey))];
  await tx.$executeRaw`WITH ranked AS (
    SELECT "sourceKey", row_number() OVER (PARTITION BY practice, "memberKey" ORDER BY "occurredAt" DESC) AS position
    FROM "AssistantScopeEvidence" WHERE "profileId" = ${profileId} AND practice IN (${Prisma.join(practices)})
    AND "memberKey" IN (${Prisma.join(members)})
  ) DELETE FROM "AssistantScopeEvidence" e USING ranked c
    WHERE e."profileId" = ${profileId} AND e."sourceKey" = c."sourceKey" AND c.position > 4`;
  await refreshPersonalitySummary(tx, profileId, practiceSummary(summary), practices);
}

export class AssistantArchiveLearner {
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private inFlight?: Promise<void> | undefined;
  private running = false;
  private nextScope = 0;
  private readonly nextSource = new Map<string, number>();

  constructor(private readonly db: PrismaClient, private readonly binding: string, private readonly accountId: string,
    private readonly ownIdentity: () => string | undefined) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(5000);
  }

  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    await this.inFlight;
  }

  private schedule(delay: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.advance().then(progress => this.schedule(progress ? 5000 : 60000)).catch(error => {
        logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Assistant archive learning will retry');
        this.schedule(60000);
      });
    }, delay);
    this.timer.unref();
  }

  async advance(now = new Date()): Promise<boolean> {
    const identity = this.ownIdentity();
    if (!identity) return false;
    const settings = await this.db.runtimeSetting.findMany({
      where: { whatsAppAccountId: this.accountId, key: { startsWith: prefix + identity + '.' } },
      orderBy: { key: 'asc' }, select: { id: true }
    });
    const setting = settings[this.nextScope % settings.length];
    if (!setting) return false;
    this.nextScope = (this.nextScope + 1) % settings.length;
    return this.db.$transaction(async tx => {
      const row = await tx.runtimeSetting.findUnique({ where: { id: setting.id }, select: { valueJson: true, updatedAt: true, key: true } });
      const learning = readConversationSetting(row?.valueJson);
      if (!row || !learning || row.key !== conversationSetting(this.accountId, learning.scopeId, identity).key) return false;
      const profile = await tx.assistantScopePersonality.findFirst({
        where: { id: learning.profileId, botIdentityId: identity, scopeId: learning.scopeId, mode: { not: 'PAUSED' },
          scope: { whatsAppAccountId: this.accountId, account: { identityId: identity, runtimeBinding: { id: this.binding } } } },
        select: { id: true, generation: true }
      });
      if (!profile) return false;
      const groups = await personalitySources(tx, learning.scopeId, this.binding);
      const groupIds = await selectedPersonalitySources(tx, { scopeId: learning.scopeId, botIdentityId: identity }, this.accountId, groups);
      const start = (this.nextSource.get(row.key) ?? 0) % groupIds.length;
      const end = Math.min(groupIds.length, 12);
      for (let step = 0; step < end; step++) {
        const index = (start + step) % groupIds.length;
        const group = groupIds[index]!;
        this.nextSource.set(row.key, (index + 1) % groupIds.length);
        const page = await archivedConversationPage(tx, this.binding, group, new Date(learning.since), learning.cursors[group], now);
        if (!page) continue;
        const [locked] = await tx.$queryRaw<{ summary: Prisma.JsonValue }[]>`SELECT summary FROM "AssistantScopePersonality"
          WHERE id = ${profile.id} AND generation = ${profile.generation} AND mode <> 'PAUSED' FOR UPDATE`;
        if (!locked || this.ownIdentity() !== identity) return false;
        const cursors = Object.fromEntries(Object.entries(learning.cursors).filter(([id]) => groupIds.includes(id)));
        const valueJson = { ...learning, scanned: learning.scanned + page.scanned, cursors: { ...cursors, [group]: page.cursor } };
        const moved = await tx.runtimeSetting.updateMany({ where: { id: setting.id, updatedAt: row.updatedAt }, data: { valueJson } });
        if (!moved.count) return false;
        if (page.observations.length) await recordConversationPage(tx, profile.id, locked.summary, page.observations);
        return true;
      }
      return false;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 8000 });
  }
}
