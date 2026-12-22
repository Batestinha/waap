import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;
export const partyFilter = (botId: string, crewIds: string[]) => ({
  OR: [{ soloBotId: botId }, { crewId: { in: crewIds } }]
});

export async function serving(tx: Pick<Tx, 'bot' | 'unitAuthority'>, unitId: string) {
  const owner = await tx.unitAuthority.findUnique({ where: { unitId }, include: { specialists: true } });
  if (!owner) return null;
  const bots = await tx.bot.findMany({
    where: owner.crewId ? { memberships: { some: { crewId: owner.crewId } } } : { id: owner.soloBotId! },
    select: { id: true, account: { select: { runtimeBinding: { select: { id: true } } } } }
  });
  return { owner, members: bots.map(bot => {
    const specialist = owner.specialists.find(s => s.botId === bot.id);
    return { botId: bot.id, bindingId: bot.account.runtimeBinding?.id,
      specialist: !!specialist, profileId: specialist?.profileId ?? owner.defaultProfileId };
  }) };
}

// Flush inside the transaction for readers that need the compatibility rows
// immediately. Deferred DB triggers also cover writers outside this service.
export async function projectUnit(tx: Tx, unitId: string, invalidate = true) {
  await tx.$executeRaw`SELECT waap_project_unit(${unitId})`;
  if (invalidate) {
    const pool = await serving(tx, unitId);
    if (pool) await tx.bot.updateMany({ where: { id: { in: pool.members.map(m => m.botId) } },
      data: { revision: { increment: 1 } } });
  }
}

export type AuthorityReader = Partial<Pick<Tx, 'unitAuthority' | 'bot' | 'unitChat'>>;
export async function chatPool(db: AuthorityReader, chatId: string) {
  if (!db.unitAuthority || !db.bot || !db.unitChat) return null;
  const chat = await db.unitChat.findUnique({ where: { chatId }, select: { unitId: true } });
  const pool = chat ? await serving({ bot: db.bot, unitAuthority: db.unitAuthority }, chat.unitId) : null;
  // A paused owner still owns the chat. Never fall through to legacy profiles.
  return pool && !activeUnit(pool.owner) ? { ...pool, members: [] } : pool;
}

/** Admission and scheduling are evaluated again before every independent effect. */
export function activeUnit(owner: { state?: string; startsAt?: Date | null; endsAt?: Date | null }, now = Date.now()) {
  return (!owner.state || owner.state === 'ACTIVE') &&
    (!owner.startsAt || owner.startsAt.getTime() <= now) && (!owner.endsAt || owner.endsAt.getTime() > now);
}
