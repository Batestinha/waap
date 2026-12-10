import { createHash } from 'node:crypto';
import { Prisma, type AssistantHumourCandidate } from '@prisma/client';
import { voiceSource } from './namedVoices';
import type { PersonalityKey } from './personality';
import { practiceSummary, refreshPersonalitySummary } from './personalityStore';
import type { HumourEvent } from './palhacoteCoreArchive';

type Tx = Prisma.TransactionClient;
type Candidate = Pick<AssistantHumourCandidate, 'id' | 'profileId' | 'chatId' | 'targetId' | 'sourceBotIdentityId' | 'sourceScopeId'>;

export async function enqueueHumourCandidates(tx: Tx, profileId: string, chatId: string, events: HumourEvent[],
  changed: string[], since: Date, now: Date, limit: number, key: PersonalityKey) {
  const source = voiceSource(key);
  if (changed.length) await tx.assistantHumourCandidate.updateMany({
    where: { profileId, ...source, chatId, OR: [{ targetId: { in: changed } }, { sourceIds: { hasSome: changed } }],
      nextCheckAt: { gt: now } },
    data: { nextCheckAt: now }
  });
  const ids = [...new Set(events.flatMap(event => event.semanticTarget && event.semanticTarget.at >= since ? [event.semanticTarget.id] : []))];
  if (!ids.length) return;
  const available = Math.max(0, limit - await tx.assistantHumourCandidate.count({ where: { profileId, ...source } }));
  if (!available) return;
  const existing = await tx.assistantHumourCandidate.findMany({ where: { profileId, chatId, targetId: { in: ids } },
    select: { targetId: true } });
  const alreadyQueued = new Set(existing.map(row => row.targetId));
  const data = ids.filter(id => !alreadyQueued.has(id)).slice(0, available).map(targetId => ({
    profileId, ...source, chatId, targetId, nextCheckAt: now, discoveredAt: now
  }));
  if (data.length) await tx.assistantHumourCandidate.createMany({ data, skipDuplicates: true });
}

export async function setSemanticHumourEvidence(tx: Tx, candidate: Candidate, observation?: {
  practices: string[];
  member: string;
  at: Date;
}) {
  const where = { profileId: candidate.profileId, semanticCandidateId: candidate.id };
  const existing = await tx.assistantScopeEvidence.findMany({ where, select: { practice: true, memberKey: true, occurredAt: true } });
  const desired = new Set(observation?.practices ?? []);
  const memberKey = observation && hash([candidate.profileId, observation.member]);
  if (existing.length === desired.size && existing.every(row =>
    row.memberKey === memberKey && +row.occurredAt === +(observation?.at ?? 0) && desired.has(row.practice))) return [];
  if (existing.length) await tx.assistantScopeEvidence.deleteMany({ where });
  if (observation && memberKey && desired.size) await tx.assistantScopeEvidence.createMany({
    data: [...desired].map(practice => ({
      ...where, sourceBotIdentityId: candidate.sourceBotIdentityId, sourceScopeId: candidate.sourceScopeId,
      sourceKey: hash(['semantic-humour', candidate.chatId, candidate.targetId, practice]),
      memberKey, practice, weight: 2, occurredAt: observation.at, sourceChatId: candidate.chatId, sourceMessageId: candidate.targetId
    })), skipDuplicates: true
  });
  return [...new Set([...existing.map(row => row.practice), ...desired])];
}

function hash(parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export async function purgeSemanticHumour(tx: Tx, profileId: string, filter: Prisma.AssistantHumourCandidateWhereInput = {}) {
  const where = { ...filter, profileId };
  const affected = await tx.assistantScopeEvidence.findMany({
    where: { profileId, semanticCandidate: { is: where } }, select: { practice: true }, distinct: ['practice']
  });
  await tx.assistantHumourCandidate.deleteMany({ where });
  if (!affected.length) return;
  const profile = await tx.assistantScopePersonality.findUnique({ where: { id: profileId }, select: { summary: true } });
  if (profile) await refreshPersonalitySummary(tx, profileId, practiceSummary(profile.summary), affected.map(row => row.practice));
}
