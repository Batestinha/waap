import type { Prisma } from '@prisma/client';

type Target = { sessionId: string } | { accountId: string } | { bindingId: string; accountId: string };

/** Check before logout, stop or file changes. The backing FKs also protect racing deletes. */
export async function assertDisposable(db: Pick<Prisma.TransactionClient, 'whatsAppAccount'>, target: Target) {
  const match: Prisma.WhatsAppAccountWhereInput[] = 'sessionId' in target
    ? [{ sessions: { some: { id: target.sessionId } } }, { runtimeBinding: { whatsAppSessionId: target.sessionId } }]
    : [{ id: target.accountId }];
  if ('bindingId' in target) match.push({ runtimeBinding: { id: target.bindingId } });
  const protectedAccount = await db.whatsAppAccount.findFirst({
    where: { AND: [{ OR: match }, { OR: [
      { bot: { isNot: null } }, { retiredAt: { not: null } }, { runtimeBinding: { waMessages: { some: {} } } }
    ] }] },
    select: { id: true }
  });
  if (protectedAccount) throw Object.assign(new Error(
    'This account is assigned, retired or holds message history. Replace its sender from Bots or disconnect without deleting.'
  ), { statusCode: 409 });
}
