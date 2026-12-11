import type { PrismaClient } from '@prisma/client';

/** Member archive scopes are units. Each account enables the archive through its effective profile in a member chat. */
export async function archiveServingUnits(db: Pick<PrismaClient, 'unit' | 'groupRegistry'>, input: {
  accountId: string; bindingId: string; pluginId: string; unitIds: readonly string[];
  identityIds?: string[]; chatId?: string;
}): Promise<Array<{ id: string; name: string }>> {
  if (!input.unitIds.length || !input.pluginId) return [];
  const units = await db.unit.findMany({ where: { id: { in: [...input.unitIds] }, whatsAppAccountId: input.accountId, kind: { not: 'ACCOUNT' } },
    select: { id: true, name: true, chats: { ...(input.chatId ? { where: { chatId: input.chatId } } : {}), select: { chatId: true } } },
    orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  const chats = units.flatMap(unit => unit.chats.map(chat => chat.chatId));
  if (!chats.length) return [];
  const groups = await db.groupRegistry.findMany({ where: { runtimeBindingId: input.bindingId, chatId: { in: chats },
    enrollmentStatus: 'ENROLLED', standsAside: false, ...(input.identityIds ? { accessRecords: { some: { runtimeBindingId: input.bindingId,
      identityId: { in: input.identityIds }, active: true, sourceKind: { in: ['MANAGED_GROUP_ADMIN', 'MANAGED_GROUP_MEMBER'] } } } } : {}) },
    select: { chatId: true, chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }], take: 1,
      select: { botProfile: { select: { pluginInstances: { where: { pluginId: input.pluginId, enabled: true }, select: { id: true }, take: 1 } } } } } } });
  const enabled = new Set(groups.filter(group => group.chatProfiles[0]?.botProfile.pluginInstances.length).map(group => group.chatId));
  return units.filter(unit => unit.chats.some(chat => enabled.has(chat.chatId))).map(({ id, name }) => ({ id, name }));
}
