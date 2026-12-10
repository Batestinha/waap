import type { Prisma } from '@prisma/client';
import type { PersonalityKey } from './personality';

export async function voiceAssignment(db: Prisma.TransactionClient, { botIdentityId, scopeId }: PersonalityKey) {
  return db.assistantVoiceAssignment?.findUnique({
    where: { botIdentityId_scopeId: { botIdentityId, scopeId } }, include: { voice: true }
  }) ?? null;
}

export async function selectedVoice(db: Prisma.TransactionClient, key: PersonalityKey) {
  const assignment = await voiceAssignment(db, key);
  if (assignment) return assignment.voice;
  return db.assistantScopePersonality.findUnique({ where: { botIdentityId_scopeId: { botIdentityId: key.botIdentityId, scopeId: key.scopeId } } });
}

/** A local learning job may write only if its source context is still assigned to the same voice. */
export async function voiceIsCurrent(db: Prisma.TransactionClient, key: PersonalityKey, id: string) {
  return (await selectedVoice(db, key))?.id === id;
}

export function voiceSource(key: PersonalityKey) {
  return { sourceBotIdentityId: key.botIdentityId, sourceScopeId: key.scopeId };
}

export async function voiceLibrary(db: Prisma.TransactionClient, key?: PersonalityKey) {
  const [selected, voices] = await Promise.all([key ? selectedVoice(db, key) : null,
    db.assistantScopePersonality.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, _count: { select: { assignments: true } } } })]);
  return { selectedId: selected?.id ?? null, voices: voices.map(v => ({ id: v.id, name: v.name, uses: v._count.assignments })),
    style: selected?.replyStyle ?? null };
}

/** Archive consent belongs to the source account and profile, including when several use one voice. */
export function learningVoiceWhere(id: string, key: PersonalityKey, accountId: string, bindingId: string): Prisma.AssistantScopePersonalityWhereInput {
  return { id, mode: { not: 'PAUSED' }, assignments: { some: { botIdentityId: key.botIdentityId, scopeId: key.scopeId,
    bot: { whatsAppAccount: { id: accountId, runtimeBinding: { id: bindingId } } } } } };
}
