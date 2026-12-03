import type { PrismaClient } from '@prisma/client';
import type { PluginOperatorBot } from '../../../packages/plugin-sdk/src/operator-bots';

/**
 * Every bot account of this installation as plugins see it (`getOperatorBots`, Core API 0.3.59). A fact the host
 * already keeps; it holds no community policy. Accounts that were never linked have no WhatsApp identity and are
 * left out: nobody can meet them in a group.
 *
 * Throws when the bot that asks is not in its own list, because then the list can't be trusted to be complete.
 */
export async function operatorBotsOf(
  db: Pick<PrismaClient, 'runtimeBinding' | 'waIdentityAlias'>,
  currentBindingId: string
): Promise<PluginOperatorBot[]> {
  const bindings = await db.runtimeBinding.findMany({
    select: { id: true, desiredRunning: true, displayName: true, whatsAppSession: { select: { state: true } },
      account: { select: { identityId: true, wid: true, displayName: true } } },
    orderBy: { id: 'asc' }
  });
  const linked = bindings.flatMap((binding) => binding.account?.identityId ? [{ binding, identityId: binding.account.identityId }] : []);
  if (!linked.some(({ binding }) => binding.id === currentBindingId)) {
    throw new Error('The list of bots is not available: the current bot has no WhatsApp identity yet.');
  }
  const aliases = await db.waIdentityAlias.findMany({
    where: { identityId: { in: linked.map(({ identityId }) => identityId) } },
    select: { identityId: true, wid: true }
  });
  return linked.map(({ binding, identityId }): PluginOperatorBot => {
    const displayName = binding.account?.displayName ?? binding.displayName ?? undefined;
    const wids = new Set([...(binding.account?.wid ? [binding.account.wid] : []),
      ...aliases.filter((alias) => alias.identityId === identityId).map((alias) => alias.wid)]);
    return {
      identityId,
      wids: [...wids],
      ...(displayName ? { displayName } : {}),
      current: binding.id === currentBindingId,
      running: Boolean(binding.desiredRunning) && String(binding.whatsAppSession?.state) === 'READY'
    };
  });
}
