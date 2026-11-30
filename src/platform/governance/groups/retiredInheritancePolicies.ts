/**
 * Historical check (11-30): the host's own community inheritance writer and its
 * CommunityInheritancePolicy rows are retired; a plugin decides coverage through
 * TopologyCoverageGrant. A root whose old policy was enabled but that never got a
 * grant now inherits nothing, so the runtime reports it once at startup instead of
 * changing anything. Delete with the table.
 */
import type { PrismaClient } from '@prisma/client';

export async function rootsWithRetiredInheritanceOnly(db: PrismaClient, runtimeBindingId: string): Promise<string[]> {
  const delegate = (db as PrismaClient & {
    communityInheritancePolicy?: PrismaClient['communityInheritancePolicy'] | undefined;
  }).communityInheritancePolicy;
  if (!delegate) {
    return [];
  }
  const rows = await delegate.findMany({
    where: {
      enabled: true,
      communityGroup: { runtimeBindingId, topologyCoverageGrants: { none: { enabled: true } } }
    },
    select: { communityGroup: { select: { chatId: true } } },
    orderBy: { communityGroupId: 'asc' }
  });
  return rows.map((row) => row.communityGroup.chatId);
}
