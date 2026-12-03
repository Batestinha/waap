import type { PrismaClient } from '@prisma/client';

/**
 * Two of the operator's bots can be in one group while only one manages it. Both receive a slash command, and the
 * one without a scope there answered it too ("This command only works in a managed group."). It now leaves the
 * command to the bot that manages the group, as long as that one is running: with nobody else to answer, this bot
 * answers as before.
 */
export async function commandsLeftToAnotherBot(
  db: Pick<PrismaClient, 'groupRegistry'>,
  input: { runtimeBindingId: string; chatId: string }
): Promise<boolean> {
  const own = await db.groupRegistry.findUnique({
    where: { runtimeBindingId_chatId: { runtimeBindingId: input.runtimeBindingId, chatId: input.chatId } },
    select: { scopes: { select: { id: true }, take: 1 } }
  });
  if (own?.scopes.length) return false;
  const other = await db.groupRegistry.findFirst({
    where: {
      chatId: input.chatId,
      runtimeBindingId: { not: input.runtimeBindingId },
      enrollmentStatus: 'ENROLLED',
      managementMode: { in: ['ASSIST', 'MANAGE'] },
      scopes: { some: {} },
      binding: { desiredRunning: true, whatsAppSession: { state: 'READY' } }
    },
    select: { id: true }
  });
  return Boolean(other);
}
