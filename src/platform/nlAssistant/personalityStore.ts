import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { PluginEphemeralStore } from '../pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginJobInput } from '../../../packages/plugin-sdk/src/jobs';
import type { NormalizedMessage } from '../transport/transportTypes';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';
import { established, isMove, localTerm, personalityReflectionJob, portable,
  type LearningMode, type PersonalityAddress, type PersonalityRoom, type PersonalityTicket,
  type PersonalityProfile, type PracticeSummary, type ReflectionInput } from './personality';

const exchangeTtl = 30 * 60;
const tokenSchema = z.object({ id: z.string().min(1), generation: z.number().int().positive(), key: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Token = z.infer<typeof tokenSchema>;
interface PendingFeedback extends ReflectionInput { sourceKey: string; memberKey: string; occurredAt: number; removed: boolean }
type Signal = { practice: string; weight: number };
function digest(...parts: string[]): string { return createHash('sha256').update(JSON.stringify(parts)).digest('hex'); }
function stanza(id: string, chat: string): string | undefined {
  const parsed = parseSerializedWhatsAppMessageId(id);
  return parsed ? (parsed.remoteChatId === chat ? parsed.stanzaId : undefined) : id.trim() || undefined;
}
function receiptKey(address: PersonalityAddress, id: string): string {
  return 'personality:reply:' + digest(address.botIdentityId, address.groupWid, id);
}
function feedbackKey(token: Token): string { return 'personality:feedback:' + token.key; }
function newerFeedback(input: PendingFeedback, existing: { occurredAt: Date; weight: number } | null): boolean {
  if (!existing) return true;
  if (!input.reaction) return false;
  const delta = input.occurredAt - existing.occurredAt.getTime();
  if (delta !== 0) return delta > 0;
  // Providers can group updates in the same second. Withdrawal wins a tie, followed by objection.
  return existing.weight !== 0 && (input.removed || (input.feedback === '👎' && existing.weight > 0));
}
export function practiceSummary(value: Prisma.JsonValue): PracticeSummary[] {
  return z.array(z.object({ practice: z.string(), people: z.number(), days: z.number(), score: z.number(), span: z.number() })).parse(value);
}

export async function setPersonalityMode(db: Prisma.TransactionClient, a: PersonalityAddress, scopeGroupId: string,
  mode: LearningMode | 'FORGET'): Promise<void> {
  const where = { ...a, scopeGroupId };
  if (mode === 'FORGET') {
    await db.assistantPersonalityRoom.deleteMany({ where });
  } else if (mode === 'PAUSED') {
    await db.assistantPersonalityRoom.updateMany({ where: { ...where, mode: { not: mode } }, data: { mode, generation: { increment: 1 } } });
  } else {
    await db.$executeRaw`INSERT INTO "AssistantPersonalityRoom" (id, "botIdentityId", "scopeId", "groupWid", "scopeGroupId", mode)
      VALUES (${randomUUID()}, ${a.botIdentityId}, ${a.scopeId}, ${a.groupWid}, ${scopeGroupId}, ${mode}::"AssistantLearningMode")
      ON CONFLICT ("botIdentityId", "scopeId", "groupWid") DO UPDATE
      SET mode = EXCLUDED.mode, generation = "AssistantPersonalityRoom".generation + 1
      WHERE "AssistantPersonalityRoom"."scopeGroupId" = EXCLUDED."scopeGroupId" AND "AssistantPersonalityRoom".mode <> EXCLUDED.mode`;
  }
}

export class AssistantPersonalityStore {
  constructor(private readonly db: PrismaClient, private readonly ephemeral: PluginEphemeralStore,
    private readonly binding: string, private readonly account: string, private readonly ownIdentity: () => string | undefined) {}

  address(scopeId: string, groupWid: string, expectedIdentity?: string): PersonalityAddress | undefined {
    const botIdentityId = this.ownIdentity();
    if (botIdentityId && (!expectedIdentity || botIdentityId === expectedIdentity) && groupWid.endsWith('@g.us')) {
      return { botIdentityId, scopeId, groupWid };
    }
    return undefined;
  }
  private link(a: PersonalityAddress) {
    return { scopeId: a.scopeId, scope: { whatsAppAccountId: this.account },
      group: { chatId: a.groupWid, runtimeBindingId: this.binding, enrollmentStatus: 'ENROLLED' as const } };
  }
  async room(a: PersonalityAddress): Promise<PersonalityRoom | undefined> {
    if (a.botIdentityId !== this.ownIdentity()) return;
    const row = await this.db.assistantPersonalityRoom.findFirst({
      where: { ...a, link: this.link(a) }, select: { id: true, generation: true, mode: true, summary: true }
    });
    if (row) return { ...row, summary: practiceSummary(row.summary) };
    return undefined;
  }
  async configure(a: PersonalityAddress, mode: LearningMode | 'FORGET'): Promise<boolean> {
    if (a.botIdentityId !== this.ownIdentity()) return false;
    const link = await this.db.scopeGroup.findFirst({ where: this.link(a), select: { id: true } });
    if (!link) return false;
    await setPersonalityMode(this.db, a, link.id, mode);
    return true;
  }
  async profile(a: PersonalityAddress, room: PersonalityRoom): Promise<PersonalityProfile> {
    const local = room.summary.filter(established);
    const origins = await this.db.assistantPersonalityRoom.findMany({ where: {
      botIdentityId: a.botIdentityId, mode: 'SHARED', portableMoves: { isEmpty: false },
      link: { scope: { whatsAppAccountId: this.account }, group: { enrollmentStatus: 'ENROLLED' } }
    }, select: { portableMoves: true, groupWid: true } });
    const supporters = new Map<string, Set<string>>();
    for (const origin of origins) for (const move of origin.portableMoves) {
      const groups = supporters.get(move) ?? new Set<string>();
      groups.add(origin.groupWid);
      supporters.set(move, groups);
    }
    const ranked = [...supporters.keys()].sort((a,b) => supporters.get(b)!.size - supporters.get(a)!.size || a.localeCompare(b));
    const opposed = new Set(room.summary.filter(p => p.score < 0).map(p => p.practice));
    return { moves: [...new Set([...local.map(p => p.practice), ...ranked])].filter(isMove).filter(p => !opposed.has(p)).slice(0, 3),
      terms: local.flatMap(p => localTerm(p.practice) ?? []).slice(0, 3) };
  }
  async sent(a: PersonalityAddress, ticket: PersonalityTicket, messageId: string, text: string): Promise<void> {
    const id = stanza(messageId, a.groupWid);
    const room = await this.room(a);
    if (id && room && room.mode !== 'PAUSED' && room.id === ticket.id && room.generation === ticket.generation) {
      await this.ephemeral.setIfAbsent(receiptKey(a, id), { ...ticket, text: text.slice(0, 1100) }, 7 * 86400_000);
    }
  }
  async observe(a: PersonalityAddress, actorId: string, message: NormalizedMessage, enqueue: (job: PluginJobInput) => Promise<void>): Promise<void> {
    const reaction = message.reaction;
    const target = reaction?.targetMessageId ?? message.replyTo?.messageId;
    if (!target || message.fromMe || actorId === a.botIdentityId || message.context !== 'group' || message.chatId !== a.groupWid) return;
    const targetKey = stanza(target, a.groupWid), eventId = stanza(message.id, a.groupWid);
    if (!targetKey || !eventId) return;
    const delivered = await this.ephemeral.get<PersonalityTicket & { text: string }>(receiptKey(a, targetKey));
    if (!delivered) return;
    const room = await this.room(a);
    if (!room || room.mode === 'PAUSED' || delivered.id !== room.id || delivered.generation !== room.generation) return;
    if (await this.db.whatsAppAccount.findUnique({ where: { identityId: actorId }, select: { id: true } })) return;
    const feedback = (reaction ? reaction.emoji : message.body.replace(/@\S+/gu,' ')).trim().slice(0, 600);
    // One current reaction per member and reply. An unrecognized replacement removes the old vote.
    let removed = !!reaction && (reaction.removed || !/^(👍|👎|❤️|❤)$/u.test(feedback));
    if (!removed && !feedback) return;
    const memberKey = digest(room.id, actorId);
    const sourceKey = reaction ? digest(room.id, 'reaction', memberKey, targetKey) : digest(room.id, 'reply', memberKey, eventId);
    const occurredAt = (reaction?.senderTimestamp ?? message.timestamp).getTime();
    const token: Token = { id: room.id, generation: room.generation, key: digest(room.id, String(room.generation), sourceKey, String(occurredAt), eventId, reaction ? feedback : '', String(removed)) };
    if (!removed && await this.ephemeral.admitRateLimit({ idempotencyKey: token.key, idempotencyTtlMilliseconds: 86400000, windowSeconds: 86400,
      dimensions: [{ key: 'personality:member:' + memberKey, limit: 8 }, { key: 'personality:room:' + room.id, limit: 40 }] }) === 'rejected') {
      if (!reaction) return;
      removed = true;
    }
    const pending: PendingFeedback = { reply: delivered.text, feedback, reaction: !!reaction, memberKey, sourceKey, occurredAt, removed };
    await this.ephemeral.set(feedbackKey(token), pending, exchangeTtl);
    await enqueue({ jobName: personalityReflectionJob, executionClass: 'maintenance', scopeId: a.scopeId, groupWid: a.groupWid,
      payload: token, dedupeKey: 'personality:' + token.key });
  }
  async reflect(a: PersonalityAddress, payload: unknown, interpret: (input: ReflectionInput) => Promise<Signal | undefined>): Promise<void> {
    const parsed = tokenSchema.safeParse(payload);
    if (!parsed.success) return;
    const token = parsed.data;
    const room = await this.room(a);
    if (!room || room.id !== token.id || room.generation !== token.generation || room.mode === 'PAUSED') return;
    const feedback = await this.ephemeral.get<PendingFeedback>(feedbackKey(token));
    if (!feedback) return;
    const where = { roomId_sourceKey: { roomId: room.id, sourceKey: feedback.sourceKey } };
    const current = await this.db.assistantPracticeEvidence.findUnique({ where });
    if (!newerFeedback(feedback, current)) return;
    const signal = feedback.removed ? undefined : await interpret({ reply: feedback.reply, feedback: feedback.feedback, reaction: feedback.reaction ?? false });
    if (signal || feedback.reaction) {
      await this.db.$transaction(async tx => {
        // Serialize only actual changes, including withdrawal while a provider call is in flight.
        const [locked] = await tx.$queryRaw<{summary: Prisma.JsonValue}[]>`SELECT summary FROM "AssistantPersonalityRoom" WHERE id = ${room.id}
          AND generation = ${room.generation} AND mode <> 'PAUSED' FOR UPDATE`;
        if (!locked || a.botIdentityId !== this.ownIdentity()) return;
        if (!await tx.scopeGroup.findFirst({ where: this.link(a), select: { id: true } })) return;
        const previous = await tx.assistantPracticeEvidence.findUnique({ where });
        if (!newerFeedback(feedback, previous)) return;
        const vote = { memberKey: feedback.memberKey, practice: signal?.practice.toLowerCase() ?? '', weight: signal?.weight ?? 0, occurredAt: new Date(feedback.occurredAt) };
        await tx.assistantPracticeEvidence.upsert({ where, create: { ...where.roomId_sourceKey, ...vote }, update: vote });
        const affected = [...new Set([previous?.practice, vote.practice].filter((p): p is string => !!p))];
        if (affected.length) {
          // Retain the four latest days per member/practice and all votes still open to a reaction change.
          await tx.$executeRaw`WITH days AS (
            SELECT DISTINCT practice, "occurredAt"::date AS day FROM "AssistantPracticeEvidence"
            WHERE "roomId" = ${room.id} AND "memberKey" = ${feedback.memberKey} AND practice IN (${Prisma.join(affected)})
          ), ranked AS (SELECT *, dense_rank() OVER (PARTITION BY practice ORDER BY day DESC) AS position FROM days)
          DELETE FROM "AssistantPracticeEvidence" e USING ranked r WHERE e."roomId" = ${room.id}
            AND e."memberKey" = ${feedback.memberKey} AND e.practice = r.practice AND e."occurredAt"::date = r.day
            AND r.position > 4 AND e."occurredAt" < (NOW() AT TIME ZONE 'UTC') - INTERVAL '8 days'`;
          await this.refresh(tx, room.id, practiceSummary(locked.summary), affected, signal?.practice);
        }
      });
    }
    await this.ephemeral.delete(feedbackKey(token));
  }
  private async refresh(tx: Prisma.TransactionClient, id: string, prior: PracticeSummary[], affected: string[], spelling?: string): Promise<void> {
    // Keep the four latest occasions per member and practice. A quiet room retains its habits while fresh contrary evidence can displace old support.
    const scores = await tx.$queryRaw<PracticeSummary[]>`
      WITH days AS (
        SELECT practice, "memberKey", "occurredAt"::date AS day, greatest(-3, least(3, sum(weight))) AS score
        FROM "AssistantPracticeEvidence" WHERE "roomId" = ${id} AND practice IN (${Prisma.join(affected)}) AND weight <> 0 GROUP BY 1,2,3
      ), recent AS (
        SELECT *, row_number() OVER (PARTITION BY practice, "memberKey" ORDER BY day DESC) AS position FROM days
      ), members AS (
        SELECT practice, "memberKey", greatest(-4, least(4, sum(score))) AS score FROM recent WHERE position <= 4 GROUP BY 1,2
      ), occasions AS (
        SELECT practice, count(DISTINCT day) FILTER (WHERE score > 0)::int AS days,
          (max(day) FILTER (WHERE score > 0) - min(day) FILTER (WHERE score > 0)) AS span FROM recent WHERE position <= 4 GROUP BY 1
      )
      SELECT m.practice, count(*) FILTER (WHERE m.score > 0)::int AS people, sum(m.score)::int AS score, o.days, coalesce(o.span, 0) AS span
      FROM members m JOIN occasions o USING (practice) GROUP BY m.practice, o.days, o.span ORDER BY score DESC, practice LIMIT 40`;
    for (const p of scores) {
      const old = prior.find(row => row.practice.toLowerCase() === p.practice);
      p.practice = old?.practice ?? (spelling?.toLowerCase() === p.practice ? spelling : p.practice);
    }
    const merged = [...prior.filter(p => !affected.includes(p.practice.toLowerCase())), ...scores]
      .sort((a, b) => b.score - a.score || a.practice.localeCompare(b.practice)).slice(0, 40);
    const portableMoves = merged.filter(portable).map(p => p.practice).slice(0, 2);
    const encoded = JSON.stringify(merged);
    await tx.$executeRaw`UPDATE "AssistantPersonalityRoom" SET summary = ${encoded}::jsonb, "portableMoves" = ${portableMoves}::text[]
      WHERE id = ${id} AND (summary IS DISTINCT FROM ${encoded}::jsonb OR "portableMoves" IS DISTINCT FROM ${portableMoves}::text[])`;
  }
}

