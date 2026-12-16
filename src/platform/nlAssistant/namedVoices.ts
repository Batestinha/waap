import type { Prisma } from '@prisma/client';
import type { PersonalityKey } from './personality';

/** Only the current sender may resolve the persistent bot. The scope is always the data unit here. */
export async function voiceOwner(db: Prisma.TransactionClient, key: PersonalityKey) {
  const bot = await db.bot.findFirst({ where: { account: { identityId: key.botIdentityId } }, select: { id: true } });
  if (!bot) return null;
  return { ownerBotId: bot.id, unitId: key.scopeId };
}

export async function selectedVoice(db: Prisma.TransactionClient, key: PersonalityKey) {
  const owner = await voiceOwner(db, key);
  return owner ? db.assistantScopePersonality.findUnique({ where: { ownerBotId_unitId: owner } }) : null;
}

export async function voiceIsCurrent(db: Prisma.TransactionClient, key: PersonalityKey, id: string) {
  return (await selectedVoice(db, key))?.id === id;
}

/** Preserve the actual sender as the source, independently of the durable owner. */
export function voiceSource(key: PersonalityKey) {
  return { sourceBotIdentityId: key.botIdentityId, sourceScopeId: key.scopeId };
}

export function learningVoiceWhere(id: string, key: PersonalityKey, accountId: string, bindingId: string): Prisma.AssistantScopePersonalityWhereInput {
  return { id, mode: { not: 'PAUSED' }, unitId: key.scopeId,
    ownerBot: { account: { identityId: key.botIdentityId, id: accountId, runtimeBinding: { id: bindingId } } } };
}
