import type { Prisma } from '@prisma/client';

export async function markOverride(tx: Prisma.TransactionClient, bindingId: string, surface: string, targetId: string) {
  const bot = await tx.bot?.findFirst({ where: { account: { runtimeBinding: { id: bindingId } } }, select: { id: true } });
  if (!bot) return;
  await tx.bot.update({ where: { id: bot.id }, data: { revision: { increment: 1 } } });
  const key = { botId: bot.id, surface, targetId };
  await tx.botAssignmentOverride.upsert({ where: { botId_surface_targetId: key }, create: key, update: {} });
}
