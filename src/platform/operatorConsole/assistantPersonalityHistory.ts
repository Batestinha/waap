import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { assistantMessages } from '../../plugins/official/nl-assistant/messages';
import { isSuppressedArchiveMessageId, SensitiveMessageSuppressionService } from '../chatArchive/sensitiveMessageSuppression';
import { IdentityAddressService } from '../identity/identityAddressService';
import { deterministicPersonalityTurn, isMove, localTerm, reflectionEvidence } from '../nlAssistant/personality';
import { personalityEvidenceKeys, personalityStanza } from '../nlAssistant/personalityStore';
import { parseSerializedWhatsAppMessageId, whatsAppMessageIdAliases } from '../transport/messageIds';
import { PERSONALITY_HISTORY_GROUP_LIMIT, type ConsolePersonalityState, type PersonalityHistoryCursor,
  type PersonalitySeedExample, type PersonalitySeedPreview } from './types';

const day = 86400_000;
const exampleLimit = PERSONALITY_HISTORY_GROUP_LIMIT;
const unique = (values: string[]) => new Set(values).size === values.length;
export const historyGroupIds = z.array(z.string().min(1).max(200)).max(PERSONALITY_HISTORY_GROUP_LIMIT).refine(unique, 'Choose each group once.');
export const historyFilter = z.object({
  groupIds: historyGroupIds.refine(ids => ids.length > 0, 'Choose at least one group.'),
  from: z.string().date(), through: z.string().date(),
  cursor: z.array(z.object({ groupId: z.string().min(1).max(200), timestamp: z.string().datetime(), id: z.string().min(1).max(200) }).strict())
    .min(1).max(PERSONALITY_HISTORY_GROUP_LIMIT).optional()
}).strict().refine(({ cursor, groupIds }) => !cursor || (unique(cursor.map(c => c.groupId)) && cursor.every(c => groupIds.includes(c.groupId))),
  'The history cursor belongs to different groups.').refine(({ from, through }) => from <= through && Date.parse(through) - Date.parse(from) < 366 * day &&
  through <= new Date().toISOString().slice(0, 10), 'Choose up to 366 days ending today or earlier.');
export const exampleIds = z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(exampleLimit).refine(unique);
export function practiceLabel(value: string): string | undefined {
  const term = localTerm(value);
  return isMove(value) ? assistantMessages['official.nl-assistant.personality.move.' + value]
    : term && `“${term.term}” for “${term.meaning}”`;
}

interface SeedVote {
  actor: string; groupWid: string; stanza: string; reaction: boolean;
  practice: string; weight: number; occurredAt: Date; example: PersonalitySeedExample;
}

const textTypes = ['chat', 'text', 'conversation', 'extended_text', 'extended_text_message', 'extendedtextmessage'];
const directRequest = /\b(please|prefer|avoid|stop|skip|don't|do not|can you|could you|we like|give (?:us|me)|start with|podes|prefiro|preferimos|evita|dispensa|por favor|começa|queremos|gostamos|não uses|dá (?:um|uma))\b/iu;
const objection = /\b(avoid|stop|skip|don't|do not|evita|dispensa|não uses)\b/iu;
function excerpt(text: string): string {
  return text.replace(/(?:https?:\/\/\S+|\S+@\S+|@\S+|\+?\d[\d() -]{6,}\d)/gu, '…').replace(/\s+/gu, ' ').trim().slice(0, 220);
}

function archiveSignal(feedback: string, reply: string, reaction: boolean) {
  // Standalone group messages qualify only if they explicitly define both labels.
  const input = { feedback, reply, reaction };
  const definition = feedback.trim().match(/^(?:(?:here|aqui)[, ]+)?["“«]([^"”»]+)["”»]\s+(?:means|is our name for|significa|quer dizer|é o nosso nome para)\s+["“«]([^"”»]+)["”»][.!]?$/iu);
  if (definition && !reaction) return reflectionEvidence(JSON.stringify({ practice: { term: definition[1], meaning: definition[2] },
    signal: 'correction', cue: feedback.trim().slice(0, 160) }), input);
  const result = reflectionEvidence(deterministicPersonalityTurn({ mode: 'reflect', ...input }), input);
  if (!result) return;
  if (localTerm(result.practice) || reaction) return result;
  if (reply && directRequest.test(feedback)) return { ...result, weight: objection.test(feedback) ? -3 : result.weight };
}

function outgoingAliases(id: string, group: string): string[] {
  const parsed = parseSerializedWhatsAppMessageId(id);
  if (parsed && (!parsed.fromMe || parsed.remoteChatId !== group)) return [];
  const stanza = parsed?.stanzaId ?? id;
  return [...new Set([...whatsAppMessageIdAliases(id), stanza, 'true_' + group + '_' + stanza])];
}

// Resolve existing principals read-only. Ambiguous aliases, unknown senders and other bot accounts cannot supply votes.
async function humanAuthors(tx: Prisma.TransactionClient, wids: string[]) {
  const matches = await new IdentityAddressService().resolvePersistedStableIdentities(wids, 'whatsmeow', { db: tx, skipConflicts: true });
  const accounts = await tx.whatsAppAccount.findMany({ where: { identityId: { in: matches.map(match => match.resolution.identityId) } },
    select: { identityId: true } });
  const bots = new Set(accounts.map(account => account.identityId));
  return new Map(matches.filter(match => !bots.has(match.resolution.identityId)).map(match => [match.wid, match.resolution.identityId]));
}

async function groupVotes(tx: Prisma.TransactionClient, binding: string, scope: ConsolePersonalityState,
  group: ConsolePersonalityState['groups'][number], since: Date, until: Date, now: Date, limit: number, maxVotes: number, before?: PersonalityHistoryCursor) {
  const location = { runtimeBindingId: binding, chatId: group.id };
  const interval = { gte: since, lt: until };
  const page = await tx.waMessage.findMany({ where: { ...location, timestamp: interval, ...(before ? { OR: [
    { timestamp: { lt: new Date(before.timestamp) } }, { timestamp: new Date(before.timestamp), id: { lt: before.id } }
  ] } : {}) },
    orderBy: [{ timestamp: 'desc' }, { id: 'desc' }], take: limit + 1,
    select: { id: true, waMsgId: true, fromMe: true, authorWid: true, timestamp: true, archiveDisposition: true, messageType: true,
      reply: { select: { targetWaMsgId: true } }, reaction: { select: { targetWaMsgId: true, reactorWid: true, emoji: true, removed: true, reactedAt: true } } }
  });
  const sample = page.slice(0, limit);
  if (!sample.length) return { votes: [], scanned: 0, next: undefined };
  const sources = sample.filter(row => !row.fromMe);
  const ids = new Set<string>();
  for (const row of sources) {
    const target = row.reaction?.targetWaMsgId ?? row.reply?.targetWaMsgId;
    ids.add(row.waMsgId);
    if (target) for (const id of outgoingAliases(target, group.id)) ids.add(id);
  }
  for (const row of sample) {
    if (row.fromMe && outgoingAliases(row.waMsgId, group.id).some(alias => ids.has(alias))) ids.add(row.waMsgId);
  }
  const documents = await tx.waMessageSearchDocument.findMany({
    where: { ...location, timestamp: interval, chat: { context: 'GROUP' }, redactedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }], bodyLength: { gt: 0, lte: 4096 }, messageType: { in: textTypes },
      message: { ...location, waMsgId: { in: [...ids] }, archiveDisposition: 'user_content',
        objectStateEvents: { none: { eventKind: 'MESSAGE_EDIT' } } } },
    select: { id: true, fromMe: true, message: { select: { waMsgId: true, fromMe: true, reply: { select: { targetWaMsgId: true } } } } }
  });
  const references = [...ids, ...documents.flatMap(doc => doc.message.reply?.targetWaMsgId ?? [])];
  const suppressed = await new SensitiveMessageSuppressionService(tx, binding).suppressedProviderIds(references);
  const visible = documents.filter(doc => !isSuppressedArchiveMessageId(doc.message.waMsgId, suppressed) &&
    !(doc.message.reply && isSuppressedArchiveMessageId(doc.message.reply.targetWaMsgId, suppressed)));
  const bodies = await tx.waMessageSearchDocument.findMany({ where: { ...location, id: { in: visible.map(doc => doc.id) } },
    select: { id: true, bodyText: true } });
  const contents = new Map(bodies.map(row => [row.id, row.bodyText]));
  const texts = new Map<string, string>();
  const outgoing = new Map<string, string>();
  for (const doc of visible) {
    const id = doc.message.waMsgId, text = contents.get(doc.id);
    if (!text || /^\s*[!/]/u.test(text)) continue;
    if (doc.fromMe && doc.message.fromMe) {
      for (const alias of outgoingAliases(id, group.id)) outgoing.set(alias, text);
    } else if (!doc.fromMe && !doc.message.fromMe) texts.set(id, text);
  }
  const receipts = await tx.assistantThreadMessage.findMany({
    where: { ...location, scopeId: scope.scope.id, role: 'assistant', fromMe: true, expiresAt: { gt: now },
      source: { in: ['assistant.workflow', 'plugin_action_send'] }, providerMessageId: { in: [...outgoing.keys()] } },
    select: { providerMessageId: true }
  });
  const verified = new Set(receipts.flatMap(row => outgoingAliases(row.providerMessageId, group.id)));
  const wids = [...new Set(sources.flatMap(row => row.reaction?.reactorWid ?? row.authorWid ?? []))];
  const actors = await humanAuthors(tx, wids);
  const votes: SeedVote[] = [];
  let scanned = sample.length;
  for (const row of sources) {
    const reaction = row.reaction;
    const actor = actors.get(reaction?.reactorWid ?? row.authorWid ?? '');
    if (!actor || isSuppressedArchiveMessageId(row.waMsgId, suppressed)) continue;
    const target = reaction?.targetWaMsgId ?? row.reply?.targetWaMsgId;
    const aliases = target ? outgoingAliases(target, group.id) : [];
    const reply = aliases.map(id => outgoing.get(id)).find(Boolean) ?? '';
    const confirmed = aliases.some(id => verified.has(id));
    if (target && (!reply || isSuppressedArchiveMessageId(target, suppressed))) continue;
    if (reaction && (!confirmed || reaction.removed || !['👍','👎','❤️','❤'].includes(reaction.emoji)
      || !['user_content','semantic_system'].includes(row.archiveDisposition) || row.messageType !== 'reaction')) continue;
    const feedback = reaction ? reaction.emoji.replace(/^❤$/u, '❤️') : texts.get(row.waMsgId);
    if (!feedback) continue;
    const occurredAt = reaction?.reactedAt ?? row.timestamp;
    if (occurredAt < since || occurredAt >= until || occurredAt > now) continue;
    const signal = archiveSignal(feedback, reply, !!reaction);
    const stanza = personalityStanza(reaction?.targetWaMsgId ?? row.waMsgId, group.id);
    if (!signal || !stanza) continue;
    const label = practiceLabel(signal.practice);
    if (!label) continue;
    const kind = !target ? 'term' : !confirmed ? 'unverified' : reaction ? 'reaction' : 'feedback';
    const id = createHash('sha256').update(JSON.stringify([binding, scope.bot.identityId, scope.scope.id, group.id,
      actor, stanza, kind, occurredAt.toISOString(), signal, feedback, reply])).digest('hex');
    votes.push({ actor, groupWid: group.id, stanza, reaction: !!reaction, ...signal, occurredAt,
      example: { id, label, group: group.label, date: occurredAt.toISOString(), kind,
        direction: signal.weight > 0 ? 'supports' : 'discourages', feedback: excerpt(feedback),
        ...(reply ? { reply: excerpt(reply) } : {}), alreadyCounted: false } });
    if (votes.length === maxVotes) {
      scanned = sample.indexOf(row) + 1;
      break;
    }
  }
  const last = sample[scanned - 1];
  const next = last && scanned < page.length ? { groupId: group.id, timestamp: last.timestamp.toISOString(), id: last.id } : undefined;
  return { votes, scanned, next };
}

export function historyGroupsFor(state: Pick<ConsolePersonalityState, 'groups'>, groupIds: string[]) {
  const groupsById = new Map(state.groups.map(group => [group.id, group]));
  return groupIds.map(id => {
    const group = groupsById.get(id);
    if (!group) throw Object.assign(new Error('Choose enrolled or retired groups in this scope.'), { statusCode: 409 });
    return group;
  });
}

export async function historyPreview(tx: Prisma.TransactionClient, binding: string, state: ConsolePersonalityState, filter: z.infer<typeof historyFilter>) {
  const groups = historyGroupsFor(state, filter.groupIds);
  const now = new Date(), since = new Date(filter.from), until = new Date(Date.parse(filter.through) + day);
  const limit = Math.min(600, Math.floor(2400 / groups.length));
  const maxVotes = Math.floor(exampleLimit / groups.length);
  const preview: PersonalitySeedPreview = { examples: [], scanned: 0, next: [] };
  const all: SeedVote[] = [];
  for (const group of groups) {
    const before = filter.cursor?.find(c => c.groupId === group.id);
    if (filter.cursor && !before) continue;
    const result = await groupVotes(tx, binding, state, group, since, until, now, limit, maxVotes, before);
    preview.scanned += result.scanned;
    if (result.next) preview.next.push(result.next);
    all.push(...result.votes);
  }
  all.sort((a,b) => b.occurredAt.getTime() - a.occurredAt.getTime() || a.example.id.localeCompare(b.example.id));
  const votes = all;
  if (state.expected && votes.length) {
    const profileId = state.expected.id;
    const keys = votes.map(v => personalityEvidenceKeys(profileId, v.groupWid, v.actor, v.reaction, v.stanza).sourceKey);
    const existing = await tx.assistantScopeEvidence.findMany({ where: { profileId, sourceKey: { in: keys } }, select: { sourceKey: true } });
    const found = new Set(existing.map(row => row.sourceKey));
    votes.forEach((v, i) => { v.example.alreadyCounted = found.has(keys[i]!); });
  }
  preview.examples = votes.map(v => v.example);
  return { preview, votes };
}
