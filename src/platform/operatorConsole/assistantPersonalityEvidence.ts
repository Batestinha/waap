import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { voiceSource } from '../nlAssistant/namedVoices';
import type { PersonalityKey } from '../nlAssistant/personality';
import { isSuppressedArchiveMessageId, SensitiveMessageSuppressionService } from '../chatArchive/sensitiveMessageSuppression';
import { humourEvents, semanticHumourExchange } from '../nlAssistant/palhacoteCoreArchive';
import { cachedHumourResult } from '../nlAssistant/palhacoteCoreSemantic';
import { personalityArchiveTextTypes } from '../nlAssistant/personalitySources';
import { outgoingAliases, personalityExcerpt } from './assistantPersonalityHistory';
import type { ConsolePersonalityState, PersonalityEvidenceEntry, PersonalityEvidencePage } from './types';

const cursor = z.string().max(100).transform((value, ctx) => {
  const [date, key, ...extra] = value.split('~');
  if (!z.string().datetime().safeParse(date).success || !key || !/^[a-f0-9]{64}$/u.test(key) || extra.length) {
    ctx.addIssue({ code: 'custom', message: 'Invalid evidence cursor.' });
    return z.NEVER;
  }
  return { occurredAt: new Date(date!), sourceKey: key };
});
export const evidenceQuery = z.object({
  profileId: z.string().min(1).max(160), practice: z.string().min(1).max(160),
  view: z.enum(['preview', 'all']).default('preview'), after: cursor.optional(), groupId: z.string().min(1).max(200).optional()
});

interface Reference { sourceChatId: string | null; sourceMessageId: string | null; seedBatchId: string | null }
async function linkedHumour(tx: Prisma.TransactionClient, binding: string, scopeId: string,
  locations: Array<{ chatId: string; waMsgId: string }>, since: Date) {
  const groups = new Map<string, Set<string>>();
  for (const { chatId, waMsgId } of locations) {
    const ids = groups.get(chatId) ?? new Set<string>();
    ids.add(waMsgId);
    groups.set(chatId, ids);
  }
  const now = new Date();
  const result = [];
  for (const [chatId, ids] of groups) {
    const events = await humourEvents(tx, { runtimeBindingId: binding, chatId }, scopeId, [...ids], since, now);
    result.push(...events.map(event => ({ chatId, event })));
  }
  return result;
}

export async function humourLabels(tx: Prisma.TransactionClient, binding: string, key: PersonalityKey, profileId: string,
  practices: string[], groups: string[], since: Date) {
  const locations = [];
  for (const practice of practices) {
    const examples = await tx.assistantScopeEvidence.findMany({ where: { profileId, ...voiceSource(key), practice, sourceChatId: { in: groups }, weight: { gt: 0 } },
      orderBy: { occurredAt: 'desc' }, take: 3, select: { sourceChatId: true, sourceMessageId: true } });
    locations.push(...examples.flatMap(r => r.sourceChatId && r.sourceMessageId ? [{ chatId: r.sourceChatId, waMsgId: r.sourceMessageId }] : []));
  }
  const labels = new Map<string, string>();
  for (const { event } of await linkedHumour(tx, binding, key.scopeId, locations, since)) {
    for (const vote of event.votes) if (vote.label && practices.includes(vote.practice)) labels.set(vote.practice, vote.label);
  }
  return labels;
}

async function visibleSources(tx: Prisma.TransactionClient, binding: string, refs: Reference[], state: ConsolePersonalityState, practice: string) {
  const groups = new Map(state.groups.map(group => [group.id, group.label]));
  const selected = new Set(state.historyGroupIds);
  const humour = practice.startsWith('humour|');
  const archivedPattern = humour || practice.startsWith('conversation|') || practice.startsWith('expression|');
  const locations = refs.flatMap(ref => ref.sourceMessageId && ref.sourceChatId && groups.has(ref.sourceChatId) &&
    (!(archivedPattern || ref.seedBatchId) || selected.has(ref.sourceChatId))
    ? [{ chatId: ref.sourceChatId, waMsgId: ref.sourceMessageId }] : []);
  const sources = new Map<string, Pick<PersonalityEvidenceEntry, 'group' | 'kind' | 'excerpt' | 'relatedExcerpt' | 'setupExcerpt' | 'sharedLaughter'>>();
  if (!locations.length) return sources;
  const now = new Date();
  if (humour) {
    const results = await linkedHumour(tx, binding, state.scope.id, locations, new Date(state.conversationLearning?.since ?? 0));
    for (const { event, chatId } of results) {
      if (!event.votes.some(vote => vote.practice === practice)) continue;
      const excerpt = personalityExcerpt(event.excerpt, practice);
      const relatedExcerpt = event.targetText && personalityExcerpt(event.targetText, practice);
      const setupExcerpt = (practice.startsWith('humour|timing|') || practice.startsWith('humour|operator|')) && event.setupText && personalityExcerpt(event.setupText, practice);
      sources.set(JSON.stringify([chatId, event.sourceId]), { group: groups.get(chatId)!, kind: event.reaction ? 'reaction' : 'message',
        ...(excerpt && { excerpt }), ...(relatedExcerpt && { relatedExcerpt }), ...(setupExcerpt && { setupExcerpt }), ...(event.sharedLaughter && { sharedLaughter: true }) });
    }
    return sources;
  }
  const visibleDocument = { runtimeBindingId: binding, chatId: { in: locations.map(row => row.chatId) },
    chat: { context: 'GROUP' as const }, redactedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
  const rows = await tx.waMessage.findMany({
    where: { runtimeBindingId: binding, OR: locations, fromMe: false, archiveDisposition: { in: ['user_content', 'semantic_system'] },
      objectStateEvents: { none: { eventKind: 'MESSAGE_EDIT' } },
      AND: [{ OR: [{ searchDocument: { ...visibleDocument, fromMe: false } }, { messageType: 'reaction', searchDocument: null }] }] },
    select: { chatId: true, waMsgId: true, messageType: true, archiveDisposition: true,
      searchDocument: { select: { id: true, chatId: true, messageType: true, bodyLength: true } },
      reply: { select: { targetWaMsgId: true } }, reaction: { select: { targetWaMsgId: true, emoji: true, removed: true } } }
  });
  // Semantic reactions often have no search document. Only show their emoji
  // while their original outgoing group message can still be inspected.
  const targets = rows.flatMap(row => row.reaction && !row.searchDocument
    ? [{ chatId: row.chatId, waMsgId: { in: outgoingAliases(row.reaction.targetWaMsgId, row.chatId) } }] : []);
  const visibleTargets = targets.length ? await tx.waMessage.findMany({
    where: { runtimeBindingId: binding, fromMe: true, OR: targets, archiveDisposition: 'user_content',
      objectStateEvents: { none: { eventKind: 'MESSAGE_EDIT' } }, searchDocument: { ...visibleDocument, fromMe: true } },
    select: { chatId: true, waMsgId: true, reply: { select: { targetWaMsgId: true } }, searchDocument: { select: { chatId: true } } }
  }) : [];
  const suppressed = await new SensitiveMessageSuppressionService(tx, binding).suppressedProviderIds(
    [...rows.flatMap(row => [row.waMsgId, ...(row.reply ? [row.reply.targetWaMsgId] : []), ...(row.reaction ? [row.reaction.targetWaMsgId] : [])]),
      ...visibleTargets.flatMap(row => [row.waMsgId, ...(row.reply ? [row.reply.targetWaMsgId] : [])])]);
  const reactionTargets = new Set(visibleTargets.filter(row => row.searchDocument?.chatId === row.chatId &&
    ![row.waMsgId, row.reply?.targetWaMsgId].some(id => id && isSuppressedArchiveMessageId(id, suppressed)))
    .flatMap(row => outgoingAliases(row.waMsgId, row.chatId).map(id => JSON.stringify([row.chatId, id]))));
  const text = new Map<string, { key: string; group: string }>();
  for (const row of rows) {
    const doc = row.searchDocument;
    if ((doc && doc.chatId !== row.chatId) || [row.waMsgId, row.reply?.targetWaMsgId, row.reaction?.targetWaMsgId]
      .some(id => id && isSuppressedArchiveMessageId(id, suppressed))) continue;
    const key = JSON.stringify([row.chatId, row.waMsgId]), group = groups.get(row.chatId)!;
    if (row.messageType === 'reaction' && row.reaction && !row.reaction.removed && ['👍','👎','❤','❤️'].includes(row.reaction.emoji)) {
      if (!doc && !reactionTargets.has(JSON.stringify([row.chatId, row.reaction.targetWaMsgId]))) continue;
      sources.set(key, { group, kind: 'reaction', excerpt: row.reaction.emoji });
    } else if (doc && row.archiveDisposition === 'user_content') {
      if (row.messageType === 'sticker' && doc.messageType === 'sticker') {
        sources.set(key, { group, kind: row.reply ? 'sticker_reply' : 'sticker' });
      } else if (personalityArchiveTextTypes.includes(doc.messageType) && doc.bodyLength > 0 && doc.bodyLength <= 4096) {
        text.set(doc.id, { key, group });
      }
    }
  }
  if (text.size) {
    const bodies = await tx.waMessageSearchDocument.findMany({ where: { id: { in: [...text.keys()] } }, select: { id: true, bodyText: true } });
    for (const body of bodies) {
      const excerpt = personalityExcerpt(body.bodyText, practice);
      const ref = text.get(body.id)!;
      if (excerpt) sources.set(ref.key, { group: ref.group, kind: 'message', excerpt });
    }
  }
  return sources;
}

export async function personalityEvidencePage(tx: Prisma.TransactionClient, binding: string, state: ConsolePersonalityState,
  input: z.infer<typeof evidenceQuery>): Promise<PersonalityEvidencePage> {
  const { profileId, practice, after, view } = input;
  if (!state.bot.identityId || state.expected?.id !== profileId || !state.practices.some(habit => habit.key === practice)) {
    throw Object.assign(new Error('This habit has changed. Refresh the personality panel.'), { statusCode: 409 });
  }
  if (input.groupId && !state.groups.some(group => group.id === input.groupId)) {
    throw Object.assign(new Error('Choose a source group covered by this Bot Profile.'), { statusCode: 400 });
  }
  const source = voiceSource({ botIdentityId: state.bot.identityId, scopeId: state.scope.id });
  const where = { profileId, ...source, practice: practice.toLowerCase(), weight: { not: 0 }, ...(input.groupId && { sourceChatId: input.groupId }) };
  const limit = view === 'all' ? 20 : 3;
  const rows = await tx.assistantScopeEvidence.findMany({
    where: { ...where, ...(after && { OR: [{ occurredAt: { lt: after.occurredAt } },
      { occurredAt: after.occurredAt, sourceKey: { gt: after.sourceKey } }] }) },
    select: { occurredAt: true, weight: true, sourceKey: true, sourceMessageId: true, sourceChatId: true, seedBatchId: true, semanticCandidateId: true },
    orderBy: [{ occurredAt: 'desc' }, { sourceKey: 'asc' }], take: limit + 1
  });
  const page = rows.slice(0, limit);
  const sources = await visibleSources(tx, binding, page.filter(row => !row.semanticCandidateId), state, practice);
  const candidateIds = page.flatMap(row => row.semanticCandidateId ? [row.semanticCandidateId] : []);
  if (candidateIds.length) {
    const candidates = await tx.assistantHumourCandidate.findMany({
      where: { profileId, ...source, id: { in: candidateIds }, chatId: { in: state.historyGroupIds } },
      select: { id: true, chatId: true, targetId: true, result: true }
    });
    for (const candidate of candidates) {
      const group = state.groups.find(group => group.id === candidate.chatId);
      const result = cachedHumourResult.safeParse(candidate.result);
      if (!group || !state.conversationLearning || !result.success || result.data.verdict !== 'humour') continue;
      const exchange = await semanticHumourExchange(tx, { chatId: candidate.chatId, runtimeBindingId: binding },
        candidate.targetId, new Date(0), new Date());
      if (!exchange || !result.data.practices.some(key => (exchange.operatorTaught ? 'humour|operator|' + key.split('|')[2] : key) === practice)) continue;
      const excerpt = personalityExcerpt(exchange.remark, practice);
      sources.set(JSON.stringify([candidate.chatId, candidate.targetId]), { kind: 'message', group: group.label, ...(!exchange.operatorTaught && { sharedLaughter: true }),
        ...(excerpt && { excerpt }) });
    }
  }
  const entries = page.map((row): PersonalityEvidenceEntry => ({
    ...(row.semanticCandidateId && { provenance: 'semantic' as const }),
    ...(practice.startsWith('humour|operator|') && { operatorTaught: true }),
    date: row.occurredAt.toISOString(), direction: row.weight > 0 ? 'supports' : 'discourages',
    ...(sources.get(JSON.stringify([row.sourceChatId, row.sourceMessageId])) ?? { kind: 'record' })
  }));
  const last = page.at(-1);
  return { entries, total: await tx.assistantScopeEvidence.count({ where }),
    next: rows.length > limit && last ? last.occurredAt.toISOString() + '~' + last.sourceKey : null };
}
