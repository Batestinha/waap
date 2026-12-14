import { voiceAssignment, voiceIsCurrent, voiceSource } from './namedVoices';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { PluginEphemeralStore } from '../pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginJobInput } from '../../../packages/plugin-sdk/src/jobs';
import type { NormalizedMessage } from '../transport/transportTypes';
import { scopedHumour } from './palhacoteCore';
import type { AssistantConversationContext } from './context';
import { configuredReplyStyle, type AssistantReplyAudience } from './replyStyle';
import { learnedConversationStyle, learnedScopeVoice } from './personalityConversation';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';
import { usableProfileWhere } from '../governance/units/sharedProfiles';
import { personalityReflectionJob,
  type LearningMode, type PersonalityAddress, type ScopePersonality, type PersonalityTicket,
  type PersonalityKey, type PracticeSummary, type ReflectionInput } from './personality';

const exchangeTtl = 30 * 60;
const tokenSchema = z.object({ id: z.string().min(1), generation: z.number().int().positive(), key: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Token = z.infer<typeof tokenSchema>;
interface PendingFeedback extends ReflectionInput { groupWid: string; sourceMessageId?: string; sourceKey: string; memberKey: string; occurredAt: number; removed: boolean }
type Signal = { practice: string; weight: number };
function digest(...parts: string[]): string { return createHash('sha256').update(JSON.stringify(parts)).digest('hex'); }
export function personalityStanza(id: string, chat: string): string | undefined {
  const parsed = parseSerializedWhatsAppMessageId(id);
  return parsed ? (parsed.remoteChatId === chat ? parsed.stanzaId : undefined) : id.trim() || undefined;
}
/** The Bot Profile an address keys personality rows by. */
function profileOf(address: PersonalityAddress): string {
  return address.profileId ?? address.scopeId;
}
function receiptKey(address: PersonalityAddress, id: string): string {
  return 'personality:reply:' + digest(address.botIdentityId, profileOf(address), address.groupWid, id);
}
export function personalityEvidenceKeys(profileId: string, groupWid: string, actorId: string, reaction: boolean, stanzaId: string) {
  const memberKey = digest(profileId, actorId);
  return { memberKey, sourceKey: digest(profileId, groupWid, reaction ? 'reaction' : 'reply', memberKey, stanzaId) };
}
function feedbackKey(token: Token): string { return 'personality:feedback:' + token.key; }
function newerFeedback(input: Pick<PendingFeedback, 'occurredAt' | 'removed' | 'reaction' | 'feedback'>, existing: { occurredAt: Date; weight: number; seedBatchId: string | null } | null): boolean {
  if (!existing) return true;
  if (!input.reaction) return existing.seedBatchId !== null;
  const delta = input.occurredAt - existing.occurredAt.getTime();
  if (delta !== 0) return delta > 0;
  // Providers can group updates in the same second. Withdrawal wins a tie, followed by objection.
  const sameSeededReaction = existing.seedBatchId !== null && !input.removed && (input.feedback === '👎' ? existing.weight < 0 : existing.weight > 0);
  return sameSeededReaction || existing.weight !== 0 && (input.removed || (input.feedback === '👎' && existing.weight > 0));
}
export function practiceSummary(value: Prisma.JsonValue): PracticeSummary[] {
  return z.array(z.object({ practice: z.string(), people: z.number(), days: z.number(), score: z.number(), span: z.number() })).parse(value);
}

export async function setPersonalityMode(db: Prisma.TransactionClient, key: PersonalityKey, mode: LearningMode | 'FORGET'): Promise<void> {
  const assigned = await voiceAssignment(db, key);
  if (assigned) {
    if (mode === 'FORGET') {
      let legacyVoiceRemoved = false;
      if (assigned.voiceId) {
        const voice = await db.assistantScopePersonality.update({ where: { id: assigned.voiceId },
          data: { generation: { increment: 1 } }, select: { summary: true, botIdentityId: true, scopeId: true } });
        const source = { profileId: assigned.voiceId, ...voiceSource(key) };
        const foreign = { profileId: assigned.voiceId, OR: [
          { sourceBotIdentityId: { not: key.botIdentityId } }, { sourceScopeId: { not: key.scopeId } },
          { sourceBotIdentityId: null }, { sourceScopeId: null }
        ] };
        if (await db.assistantVoiceAssignment.count({ where: { voiceId: assigned.voiceId } }) === 1 &&
          !await db.assistantScopeEvidence.findFirst({ where: foreign, select: { sourceKey: true } }) &&
          !await db.assistantHumourCandidate.findFirst({ where: foreign, select: { id: true } })) {
          await db.assistantScopePersonality.delete({ where: { id: assigned.voiceId } });
          legacyVoiceRemoved = voice.botIdentityId === key.botIdentityId && voice.scopeId === key.scopeId;
        } else {
          const affected = await db.assistantScopeEvidence.findMany({ where: source, select: { practice: true }, distinct: ['practice'] });
          await db.assistantHumourCandidate.deleteMany({ where: source });
          await db.assistantScopeEvidence.deleteMany({ where: source });
          if (affected.length) await refreshPersonalitySummary(db, assigned.voiceId, practiceSummary(voice.summary), affected.map(row => row.practice));
        }
      }
      if (legacyVoiceRemoved) await db.assistantVoiceAssignment.delete({ where: { botIdentityId_scopeId: key } });
      else await db.assistantVoiceAssignment.update({ where: { botIdentityId_scopeId: key }, data: { voiceId: null } });
      await db.assistantPersonalityRoom.deleteMany({ where: key });
    } else if (assigned.voiceId) {
      await db.assistantScopePersonality.updateMany({ where: { id: assigned.voiceId, mode: { not: mode } }, data: { mode, generation: { increment: 1 } } });
    } else if (mode !== 'PAUSED') {
      const profile = await db.botProfile.findUniqueOrThrow({ where: { id: key.scopeId }, select: { name: true } });
      const fresh = await db.assistantScopePersonality.create({ data: { name: profile.name + ' voice', mode } });
      await db.assistantVoiceAssignment.update({ where: { botIdentityId_scopeId: key }, data: { voiceId: fresh.id } });
    }
    return;
  }
  if (mode === 'FORGET') {
    await db.assistantScopePersonality.deleteMany({ where: key });
    await db.assistantPersonalityRoom.deleteMany({ where: key });
  } else if (mode === 'PAUSED') {
    await db.assistantScopePersonality.updateMany({ where: { ...key, mode: { not: mode } }, data: { mode, generation: { increment: 1 } } });
  } else {
    await db.$executeRaw`INSERT INTO "AssistantScopePersonality" (id, "botIdentityId", "scopeId", mode)
      VALUES (${randomUUID()}, ${key.botIdentityId}, ${key.scopeId}, ${mode}::"AssistantScopeLearningMode")
      ON CONFLICT ("botIdentityId", "scopeId") DO UPDATE
      SET mode = EXCLUDED.mode, generation = "AssistantScopePersonality".generation + 1
      WHERE "AssistantScopePersonality".mode <> EXCLUDED.mode`;
  }
}

export class AssistantPersonalityStore {
  constructor(private readonly db: PrismaClient, private readonly ephemeral: PluginEphemeralStore,
    private readonly binding: string, private readonly account: string, private readonly ownIdentity: () => string | undefined) {}

  /** This bot in a group chat of a plugin scope, with the Bot Profile it links there; undefined without one. */
  async address(scopeId: string, groupWid: string, expectedIdentity?: string): Promise<PersonalityAddress | undefined> {
    const botIdentityId = this.ownIdentity();
    if (!botIdentityId || (expectedIdentity && botIdentityId !== expectedIdentity) || !groupWid.endsWith('@g.us')) return undefined;
    const profileId = await this.profileIdFor(scopeId, { chatId: groupWid });
    return profileId ? { botIdentityId, scopeId, profileId, groupWid } : undefined;
  }
  /**
   * 12-14: callers name the plugin scope, which is the unit's id; personalities, voices and evidence are kept per Bot
   * Profile. The profile is the one this bot links in the audience's chats: the scope id itself where it names such a
   * profile (a unit made from a release-A profile shares its id), else one linked in the unit's chats (directly
   * attached first, then by id, so the choice is stable).
   */
  private async profileIdFor(scopeId: string, group: Prisma.GroupRegistryWhereInput): Promise<string | undefined> {
    const usable = usableProfileWhere(this.account);
    const enrolled = { runtimeBindingId: this.binding, enrollmentStatus: 'ENROLLED' as const };
    const own = await this.db.chatProfile.findFirst({ where: { botProfileId: scopeId, botProfile: usable,
      group: { ...group, ...enrolled } }, select: { botProfileId: true } });
    if (own) return own.botProfileId;
    const chats = await this.db.unitChat.findMany({ where: { unitId: scopeId }, select: { chatId: true } });
    if (chats.length === 0) return undefined;
    const link = await this.db.chatProfile.findFirst({
      where: { botProfile: usable, group: { AND: [group, { ...enrolled, chatId: { in: chats.map((chat) => chat.chatId) } }] } },
      orderBy: [{ directlyAttached: 'desc' }, { botProfileId: 'asc' }], select: { botProfileId: true } });
    return link?.botProfileId;
  }
  /** The profiles a personality is kept for: until Bot Profiles v2 this bot's own; with v2 any of the shared library. */
  private async usableProfile(botIdentityId: string): Promise<Prisma.BotProfileWhereInput> {
    return usableProfileWhere(this.account);
  }
  private async link(a: PersonalityAddress) {
    return { botProfileId: profileOf(a), botProfile: await this.usableProfile(a.botIdentityId),
      group: { chatId: a.groupWid, runtimeBindingId: this.binding, enrollmentStatus: 'ENROLLED' as const } };
  }
  async groupProfile(a: PersonalityAddress): Promise<ScopePersonality | undefined> {
    return this.readProfile({ botIdentityId: a.botIdentityId, scopeId: profileOf(a) }, { chatId: a.groupWid });
  }
  async memberProfile(scopeId: string, actorIdentityId: string, botIdentityId: string): Promise<ScopePersonality | undefined> {
    const group = this.audienceGroup({ memberIdentityId: actorIdentityId });
    const profileId = await this.profileIdFor(scopeId, group);
    return profileId ? this.readProfile({ scopeId: profileId, botIdentityId }, group) : undefined;
  }
  private audienceGroup(audience: AssistantReplyAudience): Prisma.GroupRegistryWhereInput {
    return 'groupWid' in audience ? { chatId: audience.groupWid } : {
      accessRecords: { some: { identityId: audience.memberIdentityId, runtimeBindingId: this.binding, active: true,
        sourceKind: { in: ['MANAGED_GROUP_ADMIN', 'MANAGED_GROUP_MEMBER'] } } }
    };
  }
  async replyStyle(scopeId: string, botIdentityId: string | undefined, audience: AssistantReplyAudience) {
    return (await this.replyPresentation(scopeId, botIdentityId, audience))?.replyStyle;
  }
  async replyPresentation(pluginScopeId: string, botIdentityId: string | undefined, audience: AssistantReplyAudience,
    question = '', conversation?: AssistantConversationContext) {
    if (!botIdentityId || botIdentityId !== this.ownIdentity()) return;
    const scopeId = await this.profileIdFor(pluginScopeId, this.audienceGroup(audience));
    if (!scopeId) return;
    // Read the same direct scope values shown by the console. Per-member overrides
    // and parent scopes cannot silently change this bot's presentation here.
    const scope = await this.db.botProfile.findFirst({
      where: { id: scopeId, ...await this.usableProfile(botIdentityId),
        chats: { some: { group: { ...this.audienceGroup(audience), runtimeBindingId: this.binding, enrollmentStatus: 'ENROLLED' } } } },
      select: { name: true, assistantPersonalities: { where: { botIdentityId, mode: 'ACTIVE' }, select: { summary: true } },
        pluginInstances: { where: { pluginId: 'official.nl-assistant' }, select: { configJson: true } } }
    });
    if (!scope) return;
    const config = scope.pluginInstances[0]?.configJson;
    const assignment = await voiceAssignment(this.db, { botIdentityId, scopeId });
    const direct = config && typeof config === 'object' && !Array.isArray(config) ? config.replyStyle : undefined;
    const voice = assignment?.voice;
    const legacy = voice?.botIdentityId === botIdentityId && voice.scopeId === scopeId;
    const explicit = configuredReplyStyle(assignment ? voice?.replyStyle ?? (legacy ? direct : undefined) : direct);
    const profile = assignment ? (assignment.voice?.mode === 'ACTIVE' ? assignment.voice : null) : scope.assistantPersonalities[0];
    const summary = profile && practiceSummary(profile.summary);
    const observed = summary && learnedConversationStyle(summary);
    const quote = conversation?.messages.filter(message => message.source !== 'current_message').at(-1)?.text;
    return { replyStyle: observed ? { ...observed, ...explicit } : explicit,
      learnedPersonality: summary ? learnedScopeVoice(scope.name, summary, scopedHumour(summary, question, quote)) : undefined };
  }
  private async readProfile(key: PersonalityKey, group: Prisma.GroupRegistryWhereInput): Promise<ScopePersonality | undefined> {
    if (key.botIdentityId !== this.ownIdentity()) return;
    const assignment = await voiceAssignment(this.db, key);
    if (assignment) {
      const voice = assignment.voice;
      if (!voice || !await this.db.chatProfile.findFirst({ where: { botProfileId: key.scopeId, botProfile: await this.usableProfile(key.botIdentityId),
        group: { ...group, runtimeBindingId: this.binding, enrollmentStatus: 'ENROLLED' } }, select: { id: true } })) return;
      return { id: voice.id, generation: voice.generation, mode: voice.mode, summary: practiceSummary(voice.summary) };
    }
    const row = await this.db.assistantScopePersonality.findFirst({
      where: { scopeId: key.scopeId, botIdentityId: key.botIdentityId, scope: { ...await this.usableProfile(key.botIdentityId),
        chats: { some: { group: { ...group, runtimeBindingId: this.binding, enrollmentStatus: 'ENROLLED' } } } } },
      select: { id: true, generation: true, mode: true, summary: true }
    });
    if (row) return { ...row, summary: practiceSummary(row.summary) };
    return undefined;
  }
  async configure(a: PersonalityAddress, mode: LearningMode | 'FORGET'): Promise<boolean> {
    if (a.botIdentityId !== this.ownIdentity()) return false;
    try {
      return await this.db.$transaction(async tx => {
        if (!await tx.chatProfile.findFirst({ where: await this.link(a), select: { id: true } })) return false;
        await setPersonalityMode(tx, { botIdentityId: a.botIdentityId, scopeId: profileOf(a) }, mode);
        return true;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') return false;
      throw error;
    }
  }
  async sent(a: PersonalityAddress, ticket: PersonalityTicket, messageId: string, text: string): Promise<void> {
    const id = personalityStanza(messageId, a.groupWid);
    const room = await this.groupProfile(a);
    if (id && room && room.mode !== 'PAUSED' && room.id === ticket.id && room.generation === ticket.generation) {
      await this.ephemeral.setIfAbsent(receiptKey(a, id), { ...ticket, text: text.slice(0, 1100) }, 7 * 86400_000);
    }
  }
  async observe(a: PersonalityAddress, actorId: string, message: NormalizedMessage, enqueue: (job: PluginJobInput) => Promise<void>): Promise<void> {
    const reaction = message.reaction;
    const target = reaction?.targetMessageId ?? message.replyTo?.messageId;
    if (!target || message.fromMe || actorId === a.botIdentityId || message.context !== 'group' || message.chatId !== a.groupWid) return;
    const targetKey = personalityStanza(target, a.groupWid), eventId = personalityStanza(message.id, a.groupWid);
    if (!targetKey || !eventId) return;
    const delivered = await this.ephemeral.get<PersonalityTicket & { text: string }>(receiptKey(a, targetKey));
    if (!delivered) {
      // Imported replies can predate Redis receipts. A replacement can only change the same human's existing vote.
      if (reaction && parseSerializedWhatsAppMessageId(target)?.fromMe !== false) {
        await this.updateImportedReaction(a, actorId, targetKey, reaction.emoji, reaction.removed, reaction.senderTimestamp ?? message.timestamp, message.id);
      }
      return;
    }
    const room = await this.groupProfile(a);
    if (!room || room.mode === 'PAUSED' || delivered.id !== room.id || delivered.generation !== room.generation) return;
    if (await this.db.whatsAppAccount.findUnique({ where: { identityId: actorId }, select: { id: true } })) return;
    const feedback = (reaction ? reaction.emoji : message.body.replace(/@\S+/gu,' ')).trim().slice(0, 600);
    // One current reaction per member and reply. An unrecognized replacement removes the old vote.
    let removed = !!reaction && (reaction.removed || !/^(👍|👎|❤️|❤)$/u.test(feedback));
    if (!removed && !feedback) return;
    const { memberKey, sourceKey } = personalityEvidenceKeys(room.id, a.groupWid, actorId, !!reaction, reaction ? targetKey : eventId);
    const occurredAt = (reaction?.senderTimestamp ?? message.timestamp).getTime();
    const token: Token = { id: room.id, generation: room.generation, key: digest(room.id, String(room.generation), sourceKey, String(occurredAt), eventId, reaction ? feedback : '', String(removed)) };
    if (!removed && await this.ephemeral.admitRateLimit({ idempotencyKey: token.key, idempotencyTtlMilliseconds: 86400000, windowSeconds: 86400,
      dimensions: [{ key: 'personality:member:' + memberKey, limit: 8 }, { key: 'personality:scope:' + room.id, limit: 40 }] }) === 'rejected') {
      if (!reaction) return;
      removed = true;
    }
    const pending: PendingFeedback = { groupWid: a.groupWid, sourceMessageId: message.id, reply: delivered.text, feedback, reaction: !!reaction, memberKey, sourceKey, occurredAt, removed };
    await this.ephemeral.set(feedbackKey(token), pending, exchangeTtl);
    await enqueue({ jobName: personalityReflectionJob, executionClass: 'maintenance', scopeId: a.scopeId, groupWid: a.groupWid,
      payload: token, dedupeKey: 'personality:' + token.key });
  }
  private async updateImportedReaction(a: PersonalityAddress, actorId: string, target: string, emoji: string, withdrawn: boolean, at: Date, sourceMessageId: string) {
    const room = await this.groupProfile(a);
    if (!room || room.mode === 'PAUSED') return;
    const { sourceKey } = personalityEvidenceKeys(room.id, a.groupWid, actorId, true, target);
    const where = { profileId_sourceKey: { profileId: room.id, sourceKey } };
    const sourceWhere = { ...where.profileId_sourceKey, ...voiceSource(a) };
    const prior = await this.db.assistantScopeEvidence.findFirst({ where: sourceWhere, select: { seededAt: true } });
    if (!prior?.seededAt) return;
    const removed = withdrawn || !['👍', '👎', '❤️', '❤'].includes(emoji);
    const change = { reaction: true, occurredAt: at.getTime(), feedback: emoji, removed };
    await this.db.$transaction(async tx => {
      const [locked] = await tx.$queryRaw<{summary: Prisma.JsonValue}[]>`SELECT summary FROM "AssistantScopePersonality"
        WHERE id = ${room.id} AND generation = ${room.generation} AND mode <> 'PAUSED' FOR UPDATE`;
      if (!locked || !await voiceIsCurrent(tx, { botIdentityId: a.botIdentityId, scopeId: profileOf(a) }, room.id) || a.botIdentityId !== this.ownIdentity() || !await tx.chatProfile.findFirst({ where: await this.link(a), select: { id: true } })) return;
      const vote = await tx.assistantScopeEvidence.findFirst({ where: sourceWhere });
      if (!vote?.seededAt || !vote.practice || !newerFeedback(change, vote)) return;
      await tx.assistantScopeEvidence.update({ where, data: { weight: removed ? 0 : emoji === '👎' ? -1 : 1, seedBatchId: null, occurredAt: at,
        sourceChatId: a.groupWid, sourceMessageId } });
      await refreshPersonalitySummary(tx, room.id, practiceSummary(locked.summary), [vote.practice]);
    });
  }
  async reflect(a: PersonalityAddress, payload: unknown, interpret: (input: ReflectionInput) => Promise<Signal | undefined>): Promise<void> {
    const parsed = tokenSchema.safeParse(payload);
    if (!parsed.success) return;
    const token = parsed.data;
    const room = await this.groupProfile(a);
    if (!room || room.id !== token.id || room.generation !== token.generation || room.mode === 'PAUSED') return;
    const feedback = await this.ephemeral.get<PendingFeedback>(feedbackKey(token));
    if (!feedback || feedback.groupWid !== a.groupWid) return;
    const where = { profileId_sourceKey: { profileId: room.id, sourceKey: feedback.sourceKey } };
    const current = await this.db.assistantScopeEvidence.findUnique({ where });
    if (current && (current.sourceBotIdentityId !== a.botIdentityId || current.sourceScopeId !== profileOf(a))) return;
    if (!newerFeedback(feedback, current)) return;
    const signal = feedback.removed ? undefined : await interpret({ reply: feedback.reply, feedback: feedback.feedback, reaction: feedback.reaction ?? false });
    if (signal || feedback.reaction) {
      await this.db.$transaction(async tx => {
        // Serialize only actual changes, including withdrawal while a provider call is in flight.
        const [locked] = await tx.$queryRaw<{summary: Prisma.JsonValue}[]>`SELECT summary FROM "AssistantScopePersonality" WHERE id = ${room.id}
          AND generation = ${room.generation} AND mode <> 'PAUSED' FOR UPDATE`;
        if (!locked || !await voiceIsCurrent(tx, { botIdentityId: a.botIdentityId, scopeId: profileOf(a) }, room.id) || a.botIdentityId !== this.ownIdentity()) return;
        if (!await tx.chatProfile.findFirst({ where: await this.link(a), select: { id: true } })) return;
        const previous = await tx.assistantScopeEvidence.findUnique({ where });
        if (previous && (previous.sourceBotIdentityId !== a.botIdentityId || previous.sourceScopeId !== profileOf(a))) return;
        if (!newerFeedback(feedback, previous)) return;
        const vote = { memberKey: feedback.memberKey, practice: signal?.practice.toLowerCase() ?? (previous?.seededAt ? previous.practice : ''), weight: signal?.weight ?? 0, occurredAt: new Date(feedback.occurredAt),
          sourceChatId: feedback.groupWid, sourceMessageId: feedback.sourceMessageId ?? null };
        await tx.assistantScopeEvidence.upsert({ where, create: { ...where.profileId_sourceKey, ...voiceSource(a), ...vote }, update: { ...vote, seedBatchId: null } });
        const affected = [...new Set([previous?.practice, vote.practice].filter((p): p is string => !!p))];
        if (affected.length) {
          // Retain the four latest days per member/practice and all votes still open to a reaction change.
          await tx.$executeRaw`WITH days AS (
            SELECT DISTINCT practice, "occurredAt"::date AS day FROM "AssistantScopeEvidence"
            WHERE "profileId" = ${room.id} AND "memberKey" = ${feedback.memberKey} AND practice IN (${Prisma.join(affected)})
            AND "sourceBotIdentityId" = ${a.botIdentityId} AND "sourceScopeId" = ${profileOf(a)}
          ), ranked AS (SELECT *, dense_rank() OVER (PARTITION BY practice ORDER BY day DESC) AS position FROM days)
          DELETE FROM "AssistantScopeEvidence" e USING ranked r WHERE e."profileId" = ${room.id}
            AND e."memberKey" = ${feedback.memberKey} AND e.practice = r.practice AND e."occurredAt"::date = r.day
            AND e."sourceBotIdentityId" = ${a.botIdentityId} AND e."sourceScopeId" = ${profileOf(a)}
            AND r.position > 4 AND e."occurredAt" < (NOW() AT TIME ZONE 'UTC') - INTERVAL '8 days'`;
          await refreshPersonalitySummary(tx, room.id, practiceSummary(locked.summary), affected, signal?.practice);
        }
      });
    }
    await this.ephemeral.delete(feedbackKey(token));
  }
}

export async function refreshPersonalitySummary(tx: Prisma.TransactionClient, id: string, prior: PracticeSummary[], affected?: string[], spelling?: string | string[]): Promise<void> {
  // Keep the four latest occasions per member and practice. A quiet room retains its habits while fresh contrary evidence can displace old support.
  const scores = await tx.$queryRaw<PracticeSummary[]>`
    WITH days AS (
      SELECT practice, "memberKey", "occurredAt"::date AS day,
        CASE WHEN practice LIKE 'humour|%' THEN max(weight) ELSE greatest(-3, least(3, sum(weight))) END AS score
      FROM "AssistantScopeEvidence" WHERE "profileId" = ${id} ${affected ? Prisma.sql`AND practice IN (${Prisma.join(affected)})` : Prisma.empty} AND weight <> 0 GROUP BY 1,2,3
    ), recent AS (
      SELECT *, row_number() OVER (PARTITION BY practice, "memberKey" ORDER BY day DESC) AS position FROM days
    ), members AS (
      SELECT practice, "memberKey", greatest(-4, least(4, sum(score))) AS score FROM recent WHERE position <= 4 GROUP BY 1,2
    ), occasions AS (
      SELECT practice, count(DISTINCT day) FILTER (WHERE score > 0)::int AS days,
        (max(day) FILTER (WHERE score > 0) - min(day) FILTER (WHERE score > 0)) AS span FROM recent WHERE position <= 4 GROUP BY 1
    ), totals AS (
    SELECT m.practice, count(*) FILTER (WHERE m.score > 0)::int AS people, sum(m.score)::int AS score, o.days, coalesce(o.span, 0) AS span
    FROM members m JOIN occasions o USING (practice) GROUP BY m.practice, o.days, o.span
    HAVING m.practice NOT LIKE 'humour|reference|%' OR (count(*) FILTER (WHERE m.score > 0) >= 2 AND o.days >= 2)
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY CASE WHEN practice LIKE 'humour|reference|%' THEN 'reference'
        WHEN practice LIKE 'humour|subject|%' THEN 'subject' WHEN practice LIKE 'humour|%' THEN 'humour' ELSE 'ordinary' END
        ORDER BY score DESC, practice) AS rank FROM totals
    ) SELECT practice, people, score, days, span FROM ranked WHERE rank <= 40`;
  const names = typeof spelling === 'string' ? [spelling] : spelling;
  for (const p of scores) {
    const old = prior.find(row => row.practice.toLowerCase() === p.practice);
    p.practice = old?.practice ?? names?.find(name => name.toLowerCase() === p.practice) ?? p.practice;
  }
  const ranked = [...prior.filter(p => affected && !affected.includes(p.practice.toLowerCase())), ...scores]
    .sort((a, b) => b.score - a.score || a.practice.localeCompare(b.practice));
  const counts = new Map<string, number>();
  const merged = ranked.filter(p => {
    const [prefix, family] = p.practice.split('|');
    const bucket = prefix === 'humour' ? family! : 'ordinary';
    if (bucket === 'reference' && (p.people < 2 || p.days < 2)) return false;
    const count = (counts.get(bucket) ?? 0) + 1;
    counts.set(bucket, count);
    return count <= (bucket === 'reference' ? 12 : 40);
  });
  const encoded = JSON.stringify(merged);
  await tx.$executeRaw`UPDATE "AssistantScopePersonality" SET summary = ${encoded}::jsonb
    WHERE id = ${id} AND summary IS DISTINCT FROM ${encoded}::jsonb`;
}
