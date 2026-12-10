import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { parseSerializedWhatsAppMessageId, whatsAppMessageIdAliases } from '../transport/messageIds';
import { isSuppressedArchiveMessageId, SensitiveMessageSuppressionService } from '../chatArchive/sensitiveMessageSuppression';
import { personalityArchiveTextTypes, personalityHumanAuthors } from './personalitySources';
import { eligibleSemanticHumourText, explicitHumourObjection, humourSignals, isHumourBoundary, isLaughingReply, laughterEmoji, taughtHumourPractices } from './palhacoteCore';
import { voiceSource } from './namedVoices';
import type { PersonalityKey } from './personality';

type Tx = Prisma.TransactionClient;
type Location = { runtimeBindingId: string; chatId: string };
type Cursor = { time: string; id: string };
function hash(parts: string[]) { return createHash('sha256').update(JSON.stringify(parts)).digest('hex'); }

function aliases(id: string, group: string, author?: string | null, direction?: boolean): string[] {
  const parsed = parseSerializedWhatsAppMessageId(id);
  if (parsed && (parsed.remoteChatId !== group || (direction !== undefined && parsed.fromMe !== direction))) return [];
  const stanza = parsed?.stanzaId ?? id;
  const directions = parsed ? [parsed.fromMe] : direction !== undefined ? [direction] : [false, true];
  return [...new Set([id, stanza, ...whatsAppMessageIdAliases(id), ...directions.flatMap(fromMe => {
    const prefix = String(fromMe) + '_' + group + '_' + stanza;
    return author ? [prefix, prefix + '_' + author] : [prefix];
  })])];
}

async function visibleTexts(tx: Tx, location: Location, ids: string[], since: Date, now: Date) {
  const rows = ids.length ? await tx.waMessageSearchDocument.findMany({
    where: { ...location, chat: { context: 'GROUP' }, timestamp: { gte: since, lte: now },
      messageType: { in: personalityArchiveTextTypes }, bodyLength: { gt: 0, lte: 4096 }, redactedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      message: { ...location, waMsgId: { in: ids }, archiveDisposition: 'user_content',
        messageType: { in: personalityArchiveTextTypes }, objectStateEvents: { none: { eventKind: 'MESSAGE_EDIT' } } } },
    select: { id: true, fromMe: true, timestamp: true, authorWid: true,
      message: { select: { waMsgId: true, fromMe: true, fromPrimaryPhone: true, operatorReactionId: true, reply: { select: { targetWaMsgId: true, targetAuthorWid: true } } } } }
  }) : [];
  const suppression = new SensitiveMessageSuppressionService(tx, location.runtimeBindingId);
  const hidden = await suppression.suppressedProviderIds(rows.flatMap(r => [r.message.waMsgId, ...(r.message.reply ? [r.message.reply.targetWaMsgId] : [])]));
  const visible = rows.filter(r => r.fromMe === r.message.fromMe && !isSuppressedArchiveMessageId(r.message.waMsgId, hidden) &&
    !(r.message.reply && isSuppressedArchiveMessageId(r.message.reply.targetWaMsgId, hidden)));
  const bodies = visible.length ? await tx.waMessageSearchDocument.findMany({
    where: { ...location, id: { in: visible.map(r => r.id) } }, select: { id: true, bodyText: true }
  }) : [];
  const byId = new Map(bodies.map(d => [d.id, d.bodyText]));
  return visible.flatMap(r => {
    const text = byId.get(r.id);
    return text ? [{ id: r.message.waMsgId, fromPrimaryPhone: r.message.fromPrimaryPhone, operatorReactionId: r.message.operatorReactionId, fromMe: r.fromMe, authorWid: r.authorWid, at: r.timestamp, reply: r.message.reply, text }] : [];
  });
}
type Document = Awaited<ReturnType<typeof visibleTexts>>[number];
function byAlias(docs: Document[], group: string) {
  const map = new Map<string, Document | null>();
  for (const doc of docs) for (const alias of aliases(doc.id, group, doc.authorWid, doc.fromMe)) {
    map.set(alias, map.has(alias) && map.get(alias)?.id !== doc.id ? null : doc);
  }
  return (id: string) => map.get(id) ?? undefined;
}
interface DirectLaugh { sourceId: string; targetId: string; wid: string; text?: string }

// Both lookups start with the indexed target ID. A bounded sample from a large thread
// can establish corroboration without loading every participant or copying its history.
async function audienceResponses(tx: Tx, location: Location, targets: Document[], since: Date, now: Date) {
  const reactions: DirectLaugh[] = [];
  const replyIds = new Set<string>();
  for (const target of targets) {
    const keys = aliases(target.id, location.chatId, target.authorWid, target.fromMe);
    const visible = { ...location, fromMe: false, timestamp: { gte: target.at, lte: now },
      objectStateEvents: { none: { eventKind: 'MESSAGE_EDIT' as const } } };
    const samples = await tx.waMessageReaction.findMany({ where: {
      runtimeBindingId: location.runtimeBindingId, targetWaMsgId: { in: keys }, removed: false,
      emoji: { in: ['😂', '🤣', '😂️', '🤣️'] }, reactedAt: { gte: target.at, lte: now },
      message: { ...visible, messageType: 'reaction', archiveDisposition: { in: ['semantic_system', 'user_content'] },
        OR: [{ searchDocument: null }, { searchDocument: { ...location, fromMe: false, redactedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } }] }
    }, take: 16, orderBy: { id: 'asc' }, select: { reactorWid: true, message: { select: { waMsgId: true } } } });
    for (const sample of samples) reactions.push({ sourceId: sample.message.waMsgId, targetId: target.id, wid: sample.reactorWid });
    const replies = await tx.waMessageReply.findMany({ where: { targetWaMsgId: { in: keys }, message: { ...visible,
      archiveDisposition: 'user_content', searchDocument: { ...location, bodyLength: { gt: 0, lte: 100 },
        OR: ['😂','🤣','aha','hah','lol','kkk','rsrs','rir','piada','joke','boa','pun'].map(cue => ({ bodyText: { contains: cue, mode: 'insensitive' as const } })) } } },
      take: 24, orderBy: { id: 'asc' }, select: { message: { select: { waMsgId: true } } } });
    for (const r of replies) replyIds.add(r.message.waMsgId);
  }
  const resolve = byAlias(targets, location.chatId);
  const replies = await visibleTexts(tx, location, [...replyIds], since, now);
  for (const reply of replies) {
    const target = reply.reply && resolve(reply.reply.targetWaMsgId);
    if (target && !reply.fromMe && reply.authorWid && reply.at >= target.at && isLaughingReply(reply.text)) {
      reactions.push({ sourceId: reply.id, targetId: target.id, wid: reply.authorWid, text: reply.text });
    }
  }
  return reactions;
}

// Resolve both halves independently. The operator can send on one device and mark on another.
async function manualJokeMarker(tx: Tx, location: Location, target: Document, now: Date) {
  if (!target.fromMe || !eligibleSemanticHumourText(target.text)) return;
  const keys = aliases(target.id, location.chatId, target.authorWid, true);
  if (!target.fromPrimaryPhone) {
    const receipt = await tx.outboxMessage.findFirst({ where: { ...location, status: 'SENT', operatorPrincipalId: { not: null },
      providerMessageId: { in: keys }, AND: [
        { payloadJson: { path: ['kind'], equals: 'operator-message' } },
        { payloadJson: { path: ['content','kind'], equals: 'text' } }
      ] }, select: { id: true } });
    if (!receipt) return;
  }
  // Query the latest self reaction including removals and replacements. Filtering by
  // emoji or device in this query would resurrect a superseded demonstration.
  const current = await tx.waMessageReaction.findFirst({
    where: { runtimeBindingId: location.runtimeBindingId, targetWaMsgId: { in: keys }, reactedAt: { gte: target.at, lte: now },
      message: { ...location, fromMe: true } }, orderBy: [{ reactedAt: 'desc' }, { removed: 'desc' }, { id: 'desc' }],
    select: { emoji: true, removed: true, reactedAt: true, message: { select: { waMsgId: true, fromPrimaryPhone: true,
      messageType: true, archiveDisposition: true, searchDocument: { select: { redactedAt: true, expiresAt: true } },
      objectStateEvents: { where: { eventKind: 'MESSAGE_EDIT' }, take: 1, select: { id: true } } } } }
  });
  if (!current || current.removed || !laughterEmoji.test(current.emoji)) return;
  const msg = current.message;
  if (msg.messageType !== 'reaction' || !['semantic_system', 'user_content'].includes(msg.archiveDisposition) ||
      msg.objectStateEvents.length || msg.searchDocument?.redactedAt || (msg.searchDocument?.expiresAt && msg.searchDocument.expiresAt <= now)) return;
  if (!msg.fromPrimaryPhone && (!target.operatorReactionId ||
      !aliases(target.operatorReactionId, location.chatId, undefined, true).includes(parseSerializedWhatsAppMessageId(msg.waMsgId)?.stanzaId ?? msg.waMsgId))) return;
  const hidden = await new SensitiveMessageSuppressionService(tx, location.runtimeBindingId).suppressedProviderIds([msg.waMsgId]);
  if (!isSuppressedArchiveMessageId(msg.waMsgId, hidden)) return { id: msg.waMsgId, emoji: current.emoji, at: current.reactedAt };
}

function positiveHumour(signals: ReturnType<typeof humourSignals>) {
  return signals.some(signal => !isHumourBoundary(signal.practice));
}

/** Reconstruct immediately before dispatch and again when committing evidence. */
export async function semanticHumourExchange(tx: Tx, location: Location, targetId: string, since: Date, now: Date) {
  if (!location.chatId.endsWith('@g.us')) return;
  const [target] = await visibleTexts(tx, location, [targetId], since, now);
  if (!target || !eligibleSemanticHumourText(target.text)) return;
  if (target.fromMe) {
    const marker = await manualJokeMarker(tx, location, target, now);
    if (!marker) return;
    const setup = target.reply && byAlias(await visibleTexts(tx, location,
      aliases(target.reply.targetWaMsgId, location.chatId, target.reply.targetAuthorWid), since, now), location.chatId)(target.reply.targetWaMsgId);
    if (target.reply && (!setup || setup.at > target.at || !eligibleSemanticHumourText(setup.text))) return;
    return { remark: target.text, setup: setup?.text, member: 'operator:' + location.runtimeBindingId, at: target.at,
      operatorTaught: true, sourceIds: [target.id, marker.id, ...(setup ? [setup.id] : [])] };
  }
  if (!target.authorWid || positiveHumour(humourSignals(target.text))) return;
  const setup = target.reply && byAlias(await visibleTexts(tx, location,
    aliases(target.reply.targetWaMsgId, location.chatId, target.reply.targetAuthorWid), since, now), location.chatId)(target.reply.targetWaMsgId);
  if (target.reply && (!setup || setup.fromMe || !setup.authorWid || setup.at > target.at || !eligibleSemanticHumourText(setup.text))) return;

  const responses = await audienceResponses(tx, location, [target], since, now);
  if (responses.length < 2) return;

  // A thread too large to check is ineligible. The lookup starts at the indexed target ID.
  const replies = await tx.waMessageReply.findMany({
    where: { targetWaMsgId: { in: aliases(target.id, location.chatId, target.authorWid, false) },
      message: { ...location, fromMe: false, timestamp: { gte: target.at, lte: now } } },
    take: 49, orderBy: { id: 'asc' }, select: { message: { select: { waMsgId: true } } }
  });
  if (replies.length > 48) return;
  const replyTexts = await visibleTexts(tx, location, replies.map(({ message }) => message.waMsgId), since, now);
  if (replyTexts.some(reply => explicitHumourObjection(reply.text))) return;

  const people = await personalityHumanAuthors(tx, [...new Set([target.authorWid, ...(setup?.authorWid ? [setup.authorWid] : []),
    ...responses.map(response => response.wid), ...replyTexts.flatMap(reply => reply.authorWid ?? [])])]);
  const author = people.get(target.authorWid);
  if (!author || (setup?.authorWid && !people.has(setup.authorWid))) return;
  const suppression = new SensitiveMessageSuppressionService(tx, location.runtimeBindingId);
  const hidden = await suppression.suppressedProviderIds(responses.map(response => response.sourceId));
  const isAudienceMember = (wid: string | null) => {
    const member = wid && people.get(wid);
    return Boolean(member && member !== author);
  };
  const audience = responses.filter(response => isAudienceMember(response.wid) && !isSuppressedArchiveMessageId(response.sourceId, hidden));
  if (new Set(audience.map(response => people.get(response.wid))).size < 2 ||
      audience.some(response => response.text === undefined && positiveHumour(humourSignals('😂', target.text, setup?.text, true, true))) ||
      replyTexts.some(reply => isAudienceMember(reply.authorWid) &&
        positiveHumour(humourSignals(reply.text, target.text, setup?.text, false, true)))) return;
  return {
    remark: target.text, setup: setup?.text, member: author, at: target.at, operatorTaught: false,
    sourceIds: [...new Set([target.id, ...(setup ? [setup.id] : []), ...audience.map(response => response.sourceId)])]
  };
}

export interface HumourObservation { practice: string; member: string; at: Date; label?: string }
export interface HumourEvent {
  family: string; sourceId: string; excerpt: string; targetText?: string; setupText?: string; sharedLaughter?: boolean; semanticTarget?: { id: string; at: Date }; reaction: boolean; votes: HumourObservation[];
}

// Reopening an operator card checks both ends of the exchange with these same archive rules.
export async function humourEvents(tx: Tx, location: Location, scopeId: string, ids: string[], since: Date, now: Date, semantic = false) {
  if (!ids.length || !location.chatId.endsWith('@g.us')) return [];
  const group = await tx.waChat.findUnique({ where: { runtimeBindingId_chatId: location }, select: { context: true } });
  if (group?.context !== 'GROUP') return [];
  const rows = await tx.waMessage.findMany({
    where: { ...location, waMsgId: { in: ids }, OR: [{ fromMe: false }, { fromMe: true, messageType: 'reaction' }], timestamp: { gte: since, lte: now },
      archiveDisposition: { in: ['user_content','semantic_system'] }, objectStateEvents: { none: { eventKind: 'MESSAGE_EDIT' } } },
    select: { waMsgId: true, fromMe: true, timestamp: true, messageType: true,
      reaction: { select: { runtimeBindingId: true, emoji: true, removed: true, targetWaMsgId: true, reactorWid: true, reactedAt: true } },
      searchDocument: { select: { redactedAt: true, expiresAt: true, runtimeBindingId: true, chatId: true } } }
  });
  const sources = await visibleTexts(tx, location, rows.filter(r => r.messageType !== 'reaction').map(r => r.waMsgId), since, now);
  const sourceDocs = new Map(sources.map(d => [d.id, d]));
  const targetIds = [...sources.flatMap(d => d.reply ? aliases(d.reply.targetWaMsgId, location.chatId, d.reply.targetAuthorWid) : []),
    ...rows.flatMap(r => r.reaction ? aliases(r.reaction.targetWaMsgId, location.chatId) : [])];
  const targets = await visibleTexts(tx, location, [...new Set(targetIds)], since, now);
  const targetFor = byAlias(targets, location.chatId);
  const setupIds = targets.flatMap(d => d.reply ? aliases(d.reply.targetWaMsgId, location.chatId, d.reply.targetAuthorWid) : []);
  const setups = await visibleTexts(tx, location, [...new Set(setupIds)], since, now);
  const setupFor = byAlias(setups, location.chatId);
  const bots = targets.filter(d => d.fromMe).flatMap(d => aliases(d.id, location.chatId));
  const receipts = bots.length ? await tx.assistantThreadMessage.findMany({ where: { ...location, scopeId, fromMe: true, role: 'assistant',
    expiresAt: { gt: now }, source: { in: ['assistant.workflow', 'plugin_action_send'] }, providerMessageId: { in: bots } },
    select: { providerMessageId: true } }) : [];
  const verified = new Set(receipts.flatMap(d => aliases(d.providerMessageId, location.chatId)));
  const feedbackTargets = [...sources.flatMap(d => d.reply && isLaughingReply(d.text) ? [d.reply.targetWaMsgId] : []),
    ...rows.flatMap(r => !r.fromMe && r.reaction && !r.reaction.removed && laughterEmoji.test(r.reaction.emoji) ? [r.reaction.targetWaMsgId] : [])];
  const candidates = new Set(feedbackTargets.map(targetFor));
  const responses = await audienceResponses(tx, location, targets.filter(t => candidates.has(t)), since, now);
  const wids = [...sources, ...targets, ...setups].flatMap(d => d.authorWid ?? []).concat(rows.flatMap(r => r.reaction?.reactorWid ?? []), responses.map(r => r.wid));
  const humans = await personalityHumanAuthors(tx, [...new Set(wids)]);
  const hidden = await new SensitiveMessageSuppressionService(tx, location.runtimeBindingId).suppressedProviderIds(
    [...rows.flatMap(r => r.reaction ? [r.waMsgId, r.reaction.targetWaMsgId] : []), ...responses.map(r => r.sourceId)]);
  const audiences = new Map<string, Set<string>>();
  for (const response of responses) {
    const member = humans.get(response.wid);
    const target = targetFor(response.targetId);
    if (!member || !target || (target.authorWid && humans.get(target.authorWid) === member) || isSuppressedArchiveMessageId(response.sourceId, hidden)) continue;
    const audience = audiences.get(target.id) ?? new Set<string>();
    audience.add(member);
    audiences.set(target.id, audience);
  }
  const events: HumourEvent[] = [];
  for (const row of rows) {
    const doc = sourceDocs.get(row.waMsgId), rx = row.reaction, sd = row.searchDocument;
    if (rx && (row.messageType !== 'reaction' || rx.runtimeBindingId !== location.runtimeBindingId)) continue;
    if (row.fromMe) {
      if (!rx) continue;
      const origin = parseSerializedWhatsAppMessageId(rx.targetWaMsgId)?.stanzaId ?? rx.targetWaMsgId;
      const family = hash([location.chatId, 'operator-demonstration', origin]).slice(0,32);
      const event: HumourEvent = { family, sourceId: row.waMsgId, excerpt: rx.emoji, reaction: true, votes: [] };
      const target = targetFor(rx.targetWaMsgId);
      const marker = target && await manualJokeMarker(tx, location, target, now);
      // A stale alias can be in this page alone. Always replace its family with the current mark.
      if (target && marker) {
        const setup = target.reply && setupFor(target.reply.targetWaMsgId);
        if (!target.reply || (setup && setup.at <= target.at && eligibleSemanticHumourText(setup.text))) {
          event.sourceId = marker.id;
          event.excerpt = marker.emoji;
          event.targetText = target.text;
          if (setup) event.setupText = setup.text;
          event.votes = taughtHumourPractices(target.text, setup?.text).map(practice => ({
            practice, member: 'operator:' + location.runtimeBindingId, at: target.at
          }));
          if (semantic && event.votes.length) event.semanticTarget = { id: target.id, at: target.at };
        }
      }
      events.push(event);
      continue;
    }
    const actor = humans.get(rx?.reactorWid ?? doc?.authorWid ?? '');
    if (!actor || (!rx && !doc)) continue;
    const targetId = rx?.targetWaMsgId ?? doc?.reply?.targetWaMsgId;
    const target = targetId ? targetFor(targetId) : undefined;
    const origin = rx ? parseSerializedWhatsAppMessageId(rx.targetWaMsgId)?.stanzaId ?? rx.targetWaMsgId : row.waMsgId;
    const family = hash([location.chatId, rx ? 'reaction' : 'message', actor, origin]).slice(0,32);
    const at = rx?.reactedAt ?? row.timestamp, excerpt = rx?.emoji ?? doc?.text ?? '';
    const event: HumourEvent = { family, sourceId: row.waMsgId, excerpt, reaction: !!rx, votes: [] };
    // Even an empty or replaced reaction can invalidate votes attached to this event family.
    if (rx) events.push(event);
    if (rx && (rx.removed || !laughterEmoji.test(rx.emoji) || at < since || at > now ||
      (sd && (sd.redactedAt || (sd.expiresAt && sd.expiresAt <= now) || sd.chatId !== location.chatId || sd.runtimeBindingId !== location.runtimeBindingId)) ||
      [row.waMsgId, rx.targetWaMsgId].some(id => isSuppressedArchiveMessageId(id, hidden)))) continue;
    const speaker = target?.authorWid ? humans.get(target.authorWid) : undefined;
    if (targetId && (!target || target.at > at || (target.fromMe ? !verified.has(target.id) : !speaker || speaker === actor))) continue;
    const setup = target?.reply ? setupFor(target.reply.targetWaMsgId) : undefined;
    const setupText = setup && !setup.fromMe && setup.authorWid && humans.has(setup.authorWid) && setup.at <= target!.at ? setup.text : undefined;
    if (target) event.targetText = target.text;
    if (setupText) event.setupText = setupText;
    const sharedLaughter = !!target && (audiences.get(target.id)?.size ?? 0) >= 2;
    if (sharedLaughter) event.sharedLaughter = true;
    for (const signal of humourSignals(excerpt, target?.text, setupText, !!rx, sharedLaughter)) {
      if (signal.by === 'speaker' && target?.fromMe && signal.practice.startsWith('humour|reference|')) continue;
      const speakerUse = signal.by === 'speaker' && target && !target.fromMe;
      event.votes.push({ practice: signal.practice, member: speakerUse ? speaker! : actor,
        at: speakerUse ? target.at : at, ...(signal.label && { label: signal.label }) });
    }
    if (semantic && target && !target.fromMe && sharedLaughter && !event.votes.length &&
        (rx || isLaughingReply(excerpt)) && eligibleSemanticHumourText(target.text)) {
      event.semanticTarget = { id: target.id, at: target.at };
    }
    if (!rx && (event.votes.length || event.semanticTarget)) events.push(event);
  }
  return events;
}

export async function humourArchivePage(tx: Tx, location: Location, scopeId: string, since: Date, cursor: Cursor | undefined, now: Date, semantic = false) {
  const position = cursor && new Date(cursor.time);
  const rows = await tx.waMessage.findMany({
    where: { ...location, AND: [{ OR: [{ fromMe: false }, { messageType: 'reaction' }] }], messageType: { in: [...personalityArchiveTextTypes,'reaction'] },
      timestamp: { gte: position ?? since, lte: now },
      ...(position && cursor ? { OR: [{ timestamp: { gt: position } }, { timestamp: position, id: { gt: cursor.id } }] } : {}) },
    orderBy: [{ timestamp: 'asc' }, { id: 'asc' }], take: 120, select: { id: true, waMsgId: true, timestamp: true }
  });
  const last = rows.at(-1);
  if (last) return { cursor: { time: last.timestamp.toISOString(), id: last.id },
    events: await humourEvents(tx, location, scopeId, rows.map(r => r.waMsgId), since, now, semantic) };
}

export async function recordHumourEvents(tx: Tx, profileId: string, group: string, events: HumourEvent[], changedIds: string[], key: PersonalityKey) {
  if (!events.length && !changedIds.length) return [];
  const source = voiceSource(key);
  const desired = new Map<string, Prisma.AssistantScopeEvidenceCreateManyInput>();
  for (const event of events) for (const v of event.votes) {
    const sourceKey = event.family + hash([v.practice]).slice(0,32);
    desired.set(sourceKey, { profileId, sourceKey, memberKey: hash([profileId,v.member]), practice: v.practice, weight: 2,
      occurredAt: v.at, ...source, sourceChatId: group, sourceMessageId: event.sourceId });
  }
  const existing = await tx.assistantScopeEvidence.findMany({ where: { profileId, ...source, semanticCandidateId: null,
    OR: [...events.map(e => ({ sourceKey: { gte: e.family+'0'.repeat(32), lte: e.family+'f'.repeat(32) } })),
      ...(changedIds.length ? [{ sourceChatId: group, sourceMessageId: { in: changedIds }, practice: { startsWith: 'humour|' } }] : [])] },
    select: { sourceKey: true, practice: true, sourceMessageId: true, memberKey: true, occurredAt: true } });
  const obsolete = existing.filter(e => {
    const v = desired.get(e.sourceKey);
    if (v && e.sourceMessageId === v.sourceMessageId && e.memberKey === v.memberKey && +e.occurredAt === +v.occurredAt) {
      desired.delete(e.sourceKey);
      return false;
    }
    return true;
  });
  if (obsolete.length) await tx.assistantScopeEvidence.deleteMany({ where: { profileId, ...source, sourceKey: { in: obsolete.map(e => e.sourceKey) } } });
  const data = [...desired.values()];
  if (data.length) await tx.assistantScopeEvidence.createMany({ data, skipDuplicates: true });
  const changed = [...new Set([...data, ...obsolete].map(v => v.practice))];
  if (data.length) await tx.$executeRaw`WITH ranked AS (
    SELECT "sourceKey", dense_rank() OVER (PARTITION BY practice, "memberKey" ORDER BY "occurredAt"::date DESC) AS day
    FROM "AssistantScopeEvidence" WHERE "profileId"=${profileId} AND "sourceBotIdentityId"=${source.sourceBotIdentityId} AND "sourceScopeId"=${source.sourceScopeId}
    AND practice IN (${Prisma.join(changed)}) AND "memberKey" IN (${Prisma.join([...new Set(data.map(v => v.memberKey))])})
  ) DELETE FROM "AssistantScopeEvidence" e USING ranked r WHERE e."profileId"=${profileId} AND e."sourceKey"=r."sourceKey" AND r.day>4`;
  return changed;
}

/** Replayed old messages and replacement reactions can arrive behind the chronological cursor.
 * Archive writes also advance processedAt, which has a binding-wide index. */
type UpdateCursor = Cursor & { pending?: { group: string; targets: string[]; reply: string | null; reaction: string | null } | undefined };

export async function changedHumourPage(tx: Tx, binding: string, groups: string[], scopeId: string, since: Date, cursor: UpdateCursor, now: Date, semantic = false) {
  if (!groups.length) return;
  const pending = cursor.pending && groups.includes(cursor.pending.group) ? cursor.pending : undefined;
  let group: string, targets: string[], ids: string[] = [], position: Cursor = { time: cursor.time, id: cursor.id };
  if (pending) {
    ({ group, targets } = pending);
  } else {
    const time = new Date(cursor.time);
    const rows = await tx.waMessage.findMany({ where: { runtimeBindingId: binding, chatId: { in: groups },
      processedAt: { gte: time, lte: now }, timestamp: { gte: since, lte: now },
      OR: [{ processedAt: { gt: time } }, { processedAt: time, id: { gt: cursor.id } }] },
      orderBy: [{ processedAt: 'asc' }, { id: 'asc' }], take: 40,
      select: { id: true, waMsgId: true, chatId: true, authorWid: true, fromMe: true, processedAt: true,
        reaction: { select: { targetWaMsgId: true } }, reply: { select: { targetWaMsgId: true } } } });
    if (!rows[0]) return;
    group = rows[0].chatId;
    const boundary = rows.findIndex(r => r.chatId !== group);
    const batch = boundary < 0 ? rows : rows.slice(0, boundary);
    const last = batch.at(-1)!;
    targets = [...new Set(batch.flatMap(r => [...aliases(r.waMsgId, group, r.authorWid, r.fromMe),
      ...(r.reaction ? aliases(r.reaction.targetWaMsgId, group) : []), ...(r.reply ? aliases(r.reply.targetWaMsgId, group) : [])]))];
    ids = batch.map(r => r.waMsgId);
    position = { time: last.processedAt!.toISOString(), id: last.id };
  }
  const location = { runtimeBindingId: binding, chatId: group };
  // An edit or late-arriving target can affect many replies. Continue large threads across ticks.
  const select = { id: true, message: { select: { waMsgId: true } } } as const;
  const match = { targetWaMsgId: { in: targets }, message: location };
  const replies = pending?.reply === null ? [] : await tx.waMessageReply.findMany({
    where: { ...match, ...(pending?.reply && { id: { gt: pending.reply } }) }, orderBy: { id: 'asc' }, take: 121, select });
  const reactions = pending?.reaction === null ? [] : await tx.waMessageReaction.findMany({
    where: { ...match, runtimeBindingId: binding, ...(pending?.reaction && { id: { gt: pending.reaction } }) }, orderBy: { id: 'asc' }, take: 121, select });
  ids = [...new Set([...ids, ...replies.slice(0,120).map(r => r.message.waMsgId), ...reactions.slice(0,120).map(r => r.message.waMsgId)])];
  const reply = replies.length > 120 ? replies[119]!.id : null;
  const reaction = reactions.length > 120 ? reactions[119]!.id : null;
  const next: UpdateCursor = { ...position, ...(reply || reaction ? { pending: { group, targets, reply, reaction } } : {}) };
  return { group, ids, targets, cursor: next, events: await humourEvents(tx, location, scopeId, ids, since, now, semantic) };
}
