import { learningVoiceWhere, voiceIsCurrent, voiceSource } from './namedVoices';
import type { PersonalityKey } from './personality';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { isSuppressedArchiveMessageId, SensitiveMessageSuppressionService } from '../chatArchive/sensitiveMessageSuppression';
import { logger } from '../logging/logger';
import { conversationPractices, conversationStickerPractice, isNewVoicePractice } from './personalityConversation';
import { humourArchivePage, changedHumourPage, humourEvents, recordHumourEvents } from './palhacoteCoreArchive';
import { readSemanticHumourPolicy, semanticHumourSince, type SemanticHumourPolicy } from './palhacoteCoreSemanticConfig';
import { enqueueHumourCandidates } from './palhacoteCoreSemanticStore';
import type { AssistantSemanticHumourWorker, SemanticHumourTarget } from './palhacoteCoreSemanticWorker';
import { practiceSummary, personalityEvidenceKeys, refreshPersonalitySummary } from './personalityStore';
import { personalityArchiveTextTypes, personalityHumanAuthors, personalitySources, selectedPersonalitySources } from './personalitySources';

const prefix = 'assistant.personality.conversation.';
const day = 86_400_000;
const pageSize = 120;
const semanticBackfillPages = 16;
const cursorSchema = z.object({ time: z.string().datetime(), id: z.string() });
const learningSchema = z.object({
  scopeId: z.string().min(1),
  profileId: z.string().min(1),
  since: z.string().datetime(),
  cursors: z.record(z.string(), cursorSchema),
  humourRevision: z.literal(2).optional(),
  humourCursors: z.record(z.string(), cursorSchema).optional(),
  taughtReview: z.object({ after: z.string(), due: z.string().datetime() }).optional(),
  humourUpdates: cursorSchema.extend({ pending: z.object({ group: z.string(), targets: z.array(z.string()),
    reply: z.string().nullable(), reaction: z.string().nullable() }).optional() }).optional(),
  voiceReplayThrough: z.record(z.string(), cursorSchema).optional(),
  semanticBackfill: z.object({ key: z.string(), pages: z.number().int().nonnegative(),
    cursors: z.record(z.string(), cursorSchema.nullable()) }).optional(),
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
  return { scopeId, profileId, since: new Date(now.getTime() - (history ? 365 * day : 0)).toISOString(), cursors: {}, voiceReplayThrough: {}, humourRevision: 2, humourUpdates: { time: now.toISOString(), id: '' }, scanned: 0 };
}

async function archivedConversationPage(tx: Prisma.TransactionClient, binding: string, group: string, since: Date, cursor: Cursor | undefined, now: Date, replay?: Cursor) {
  const location = { runtimeBindingId: binding, chatId: group };
  const position = cursor && new Date(cursor.time);
  const page = await tx.waMessageSearchDocument.findMany({
    where: { ...location, paginationTimestamp: { gte: position ?? since, lte: now },
      ...(position && cursor ? { OR: [{ paginationTimestamp: { gt: position } }, { paginationTimestamp: position, id: { gt: cursor.id } }] } : {}) },
    orderBy: [{ paginationTimestamp: 'asc' }, { id: 'asc' }], take: pageSize, select: { id: true, paginationTimestamp: true }
  });
  const last = page.at(-1);
  if (!last) return;
  const through = replay && new Date(replay.time).getTime();
  const previousIds = new Set(page.filter(row => replay && through !== undefined && (row.paginationTimestamp.getTime() < through
    || (row.paginationTimestamp.getTime() === through && row.id <= replay.id))).map(row => row.id));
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
  type Source = { author: string; timestamp: Date; sourceChatId: string; sourceMessageId: string; replay: boolean; quoted: boolean };
  const sources = new Map<string, Source>();
  const observations: Array<Source & { practice: string }> = [];
  for (const row of visible) {
    const author = row.authorWid && humans.get(row.authorWid);
    if (!author) continue;
    const source = { author, timestamp: row.timestamp, sourceChatId: group, sourceMessageId: row.message.waMsgId,
      replay: previousIds.has(row.id), quoted: Boolean(row.message.reply) };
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
    for (const practice of conversationPractices(bodyText, source.quoted)) observations.push({ ...source, practice });
  }
  return { scanned: page.length - previousIds.size, cursor: { time: last.paginationTimestamp.toISOString(), id: last.id }, observations };
}

async function recordConversationPage(tx: Prisma.TransactionClient, profileId: string,
  observations: NonNullable<Awaited<ReturnType<typeof archivedConversationPage>>>['observations'], key: PersonalityKey) {
  const source = voiceSource(key);
  const votes = observations.map(({ author, timestamp, practice, sourceChatId, sourceMessageId, replay }) => {
    const isoDay = timestamp.toISOString().slice(0, 10);
    // A member contributes at most once per practice and UTC day across the whole scope.
    return { profileId, ...personalityEvidenceKeys(profileId, '', author, false, practice + ':' + isoDay),
      ...source, practice, weight: 2, occurredAt: new Date(isoDay), sourceChatId, sourceMessageId, replay };
  });
  const byKey = new Map<string, typeof votes[number]>();
  for (const vote of votes) {
    const previous = byKey.get(vote.sourceKey);
    if (!previous || (previous.replay && !vote.replay)) byKey.set(vote.sourceKey, vote);
  }
  const distinct = [...byKey.values()];
  // Previously reviewed records can supply missing source references. Never resurrect
  // pruned votes or count an old page twice while learning the new expression types.
  const legacy = distinct.filter(v => v.replay && !isNewVoicePractice(v.practice));
  if (legacy.length) {
    await tx.$executeRaw`UPDATE "AssistantScopeEvidence" e SET "sourceChatId" = v.chat, "sourceMessageId" = v.message
      FROM (VALUES ${Prisma.join(legacy.map(v => Prisma.sql`(${v.sourceKey}, ${v.sourceChatId}, ${v.sourceMessageId})`))}) AS v(key,chat,message)
      WHERE e."profileId" = ${profileId} AND e."sourceKey" = v.key AND e."sourceMessageId" IS NULL
      AND e."sourceBotIdentityId" = ${source.sourceBotIdentityId} AND e."sourceScopeId" = ${source.sourceScopeId}`;
  }
  const data = distinct.filter(v => !v.replay || isNewVoicePractice(v.practice)).map(({ replay, ...vote }) => vote);
  if (!data.length) return [];
  const { count } = await tx.assistantScopeEvidence.createMany({ data, skipDuplicates: true });
  if (!count) return [];
  const practices = [...new Set(data.map(vote => vote.practice))];
  const members = [...new Set(data.map(vote => vote.memberKey))];
  await tx.$executeRaw`WITH ranked AS (
    SELECT "sourceKey", row_number() OVER (PARTITION BY practice, "memberKey" ORDER BY "occurredAt" DESC) AS position
    FROM "AssistantScopeEvidence" WHERE "profileId" = ${profileId} AND "sourceBotIdentityId" = ${source.sourceBotIdentityId}
    AND "sourceScopeId" = ${source.sourceScopeId} AND practice IN (${Prisma.join(practices)})
    AND "memberKey" IN (${Prisma.join(members)})
  ) DELETE FROM "AssistantScopeEvidence" e USING ranked c
    WHERE e."profileId" = ${profileId} AND e."sourceKey" = c."sourceKey" AND c.position > 4`;
  return practices;
}

export class AssistantArchiveLearner {
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private inFlight?: Promise<void> | undefined;
  private running = false;
  private nextScope = 0;
  private readonly nextSource = new Map<string, number>();

  constructor(private readonly db: PrismaClient, private readonly binding: string, private readonly accountId: string,
    private readonly ownIdentity: () => string | undefined, private readonly semantic?: Pick<AssistantSemanticHumourWorker, 'kick' | 'stop'>,
    private readonly enabled?: (scopeId: string) => Promise<boolean>) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(5000);
  }

  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    await Promise.all([this.inFlight, this.semantic?.stop()]);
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
    let semanticWork: { target: SemanticHumourTarget; policy: SemanticHumourPolicy } | undefined;
    const progress = await this.db.$transaction(async tx => {
      const row = await tx.runtimeSetting.findUnique({ where: { id: setting.id }, select: { valueJson: true, updatedAt: true, key: true } });
      const learning = readConversationSetting(row?.valueJson);
      if (!row || !learning || row.key !== conversationSetting(this.accountId, learning.scopeId, identity).key) return false;
      if (this.enabled && !await this.enabled(learning.scopeId)) return false;
      const key = { botIdentityId: identity, scopeId: learning.scopeId };
      const profile = await tx.assistantScopePersonality.findFirst({
        where: learningVoiceWhere(learning.profileId, key, this.accountId, this.binding),
        select: { id: true, generation: true }
      });
      if (!profile) return false;
      const groups = await personalitySources(tx, learning.scopeId, this.binding);
      const groupIds = await selectedPersonalitySources(tx, key, this.accountId, groups);
      const replay = { ...(learning.voiceReplayThrough ?? learning.cursors) };
      const seen = learning.voiceReplayThrough ? learning.cursors : {};
      const since = new Date(learning.since);
      const policy = this.semantic && await readSemanticHumourPolicy(tx, this.accountId, learning.scopeId, identity);
      const semantic = policy && policy.config.mode !== 'deterministic' ? policy : undefined;
      if (semantic) semanticWork = { target: { profileId: profile.id, scopeId: learning.scopeId, botIdentityId: identity, archiveSince: since }, policy: semantic };
      const humourSeen = learning.humourRevision === 2 ? learning.humourCursors ?? {} : {};
      const updates = learning.humourUpdates ?? { time: now.toISOString(), id: '' };
      const changed = await changedHumourPage(tx, this.binding, groupIds, learning.scopeId, since, updates, now, Boolean(semantic));
      // Expiry, hard deletion or a newly suppressed source need not emit a chat event.
      // Reopen only stored operator marks, in bounded pages even when the chat is quiet.
      const reviewDue = !learning.taughtReview || Date.parse(learning.taughtReview.due) <= +now;
      const reviewed = reviewDue && groupIds.length ? await tx.assistantScopeEvidence.findMany({
        where: { profileId: profile.id, ...voiceSource(key), semanticCandidateId: null, practice: { startsWith: 'humour|operator|' },
          sourceChatId: { in: groupIds }, sourceKey: { gt: learning.taughtReview?.after ?? '' } },
        orderBy: { sourceKey: 'asc' }, take: 13, select: { sourceChatId: true, sourceMessageId: true, sourceKey: true }
      }) : [];
      const reviewRows = reviewed.slice(0,12);
      const reviewMark = reviewDue && (reviewed.length || learning.taughtReview?.after) ? {
        after: reviewed.length > 12 ? reviewRows.at(-1)!.sourceKey : '',
        due: new Date(+now + (reviewed.length > 12 ? 5000 : 15 * 60_000)).toISOString()
      } : undefined;
      const semanticSince = semantic && semanticHumourSince(semantic, since);
      const historyUntil = semantic?.config.historyDays ? new Date(semantic.enabledAt) : undefined;
      const backfillKey = historyUntil && semantic ? semantic.enabledAt + '/' + semantic.config.historyDays : undefined;
      const backfill: Learning['semanticBackfill'] = backfillKey
        ? learning.semanticBackfill?.key === backfillKey ? learning.semanticBackfill : { key: backfillKey, pages: 0, cursors: {} }
        : undefined;
      const start = (this.nextSource.get(row.key) ?? 0) % groupIds.length;
      const end = Math.min(groupIds.length, 12);
      for (let step = 0; step < end; step++) {
        const index = (start + step) % groupIds.length;
        const group = groupIds[index]!;
        this.nextSource.set(row.key, (index + 1) % groupIds.length);
        const page = await archivedConversationPage(tx, this.binding, group, since, seen[group], now, replay[group]);
        const humour = await humourArchivePage(tx, { runtimeBindingId: this.binding, chatId: group }, learning.scopeId, since, humourSeen[group], now, Boolean(semantic));
        const history = backfill && backfill.pages < semanticBackfillPages && historyUntil && semanticSince &&
          semanticSince < historyUntil && backfill.cursors[group] !== null ? { cursor: backfill.cursors[group], from: semanticSince, to: historyUntil }
          : undefined;
        const historyPage = history ? await humourArchivePage(tx, { runtimeBindingId: this.binding, chatId: group },
          learning.scopeId, history.from, history.cursor ?? undefined, history.to, true) : undefined;
        if (!page && !humour && !changed && !history && !reviewMark) continue;
        const [locked] = await tx.$queryRaw<{ summary: Prisma.JsonValue }[]>`SELECT summary FROM "AssistantScopePersonality"
          WHERE id = ${profile.id} AND generation = ${profile.generation} AND mode <> 'PAUSED' FOR UPDATE`;
        if (!locked || this.ownIdentity() !== identity || !await voiceIsCurrent(tx, key, profile.id)) return false;
        if (page && (page.scanned > 0 || replay[group]?.time === page.cursor.time && replay[group]?.id === page.cursor.id)) delete replay[group];
        const cursors = Object.fromEntries(Object.entries(seen).filter(([id]) => groupIds.includes(id)));
        const voiceReplayThrough = Object.fromEntries(Object.entries(replay).filter(([id]) => groupIds.includes(id)));
        if (page) cursors[group] = page.cursor;
        const humourCursors = Object.fromEntries(Object.entries(humourSeen).filter(([id]) => groupIds.includes(id)));
        if (humour) humourCursors[group] = humour.cursor;
        const valueJson = { ...learning, ...(reviewMark && { taughtReview: reviewMark }), scanned: learning.scanned + (page?.scanned ?? 0), cursors, voiceReplayThrough,
          humourRevision: 2, humourCursors, humourUpdates: changed?.cursor ?? updates,
          ...(history && backfill && { semanticBackfill: { ...backfill, pages: backfill.pages + 1,
            cursors: { ...backfill.cursors, [group]: historyPage?.cursor ?? null } } }) };
        const moved = await tx.runtimeSetting.updateMany({ where: { id: setting.id, updatedAt: row.updatedAt }, data: { valueJson } });
        if (!moved.count) return false;
        const affected = page?.observations.length ? await recordConversationPage(tx, profile.id, page.observations, key) : [];
        for (const chatId of new Set(reviewRows.flatMap(row => row.sourceChatId ?? []))) {
          const ids = [...new Set(reviewRows.filter(row => row.sourceChatId === chatId).flatMap(row => row.sourceMessageId ?? []))];
          const events = await humourEvents(tx, { runtimeBindingId: this.binding, chatId }, learning.scopeId, ids, since, now);
          affected.push(...await recordHumourEvents(tx, profile.id, chatId, events, ids, key));
        }
        if (humour) affected.push(...await recordHumourEvents(tx, profile.id, group, humour.events, [], key));
        if (changed) affected.push(...await recordHumourEvents(tx, profile.id, changed.group, changed.events, changed.ids, key));
        if (semantic && semanticSince) {
          const window = semanticSince;
          if (historyPage) await enqueueHumourCandidates(tx, profile.id, group, historyPage.events, [], window, now, semantic.config.maxCandidates, key);
          if (humour) await enqueueHumourCandidates(tx, profile.id, group, humour.events, [], window, now, semantic.config.maxCandidates, key);
          if (changed) await enqueueHumourCandidates(tx, profile.id, changed.group, changed.events,
            [...new Set([...changed.ids, ...changed.targets])], window, now, semantic.config.maxCandidates, key);
        }
        if (affected.length) await refreshPersonalitySummary(tx, profile.id, practiceSummary(locked.summary), [...new Set(affected)]);
        return true;
      }
      return false;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 8000 });
    if (semanticWork) this.semantic?.kick(semanticWork.target, semanticWork.policy);
    return progress;
  }
}
