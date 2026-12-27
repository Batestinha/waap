import { createHash } from 'node:crypto';
import { UnitChatOrigin, UnitKind, type PrismaClient } from '@prisma/client';

type Db = Pick<PrismaClient, 'unit' | 'unitChat' | 'groupRegistry'> & Partial<Pick<PrismaClient, 'dismantledChat'>>;

/** A chat's own group unit id (the same as the database trigger gives it), so its data comes back when it leaves a community. */
export function ownGroupUnitId(chatId: string): string {
  return `unit-${createHash('md5').update(`unit:${chatId}`).digest('hex')}`;
}

export type UnitMembershipChange =
  | { kind: 'unchanged'; unitId: string | null }
  | { kind: 'joined'; unitId: string; fromUnitId: string | null }
  | { kind: 'left'; unitId: string; toUnitId: string | null };

/**
 * Bot Profiles v2, Community Governor's decision for a child chat: the community (the root chat's unit) owns it, so its
 * plugin data, members and archive are the community's. A chat that is itself a community root never moves, and a
 * root without a unit (no bot acts there yet) changes nothing.
 */
export async function joinCommunityUnit(db: Db, input: {
  rootChatId: string;
  childChatId: string;
  pluginId: string;
  origin?: 'GOVERNOR_DERIVED' | 'GOVERNOR_ADOPTED' | undefined;
}): Promise<UnitMembershipChange> {
  if (await db.dismantledChat?.findFirst({ where: { chatId: { in: [input.rootChatId, input.childChatId] } }, select: { chatId: true } })) {
    return { kind: 'unchanged', unitId: null };
  }
  const root = await db.unitChat.findUnique({ where: { chatId: input.rootChatId }, select: { unitId: true } });
  if (!root) return { kind: 'unchanged', unitId: null };
  const unit = await db.unit.findUnique({ where: { id: root.unitId }, select: { kind: true, rootChatId: true } });
  if (!unit) return { kind: 'unchanged', unitId: null };
  if (unit.kind !== UnitKind.COMMUNITY || unit.rootChatId !== input.rootChatId) {
    // The root's own group unit becomes the community it governs.
    await db.unit.update({ where: { id: root.unitId }, data: { kind: UnitKind.COMMUNITY, rootChatId: input.rootChatId } });
    await db.unitChat.update({ where: { chatId: input.rootChatId }, data: { origin: UnitChatOrigin.ROOT } });
  }
  const origin = input.origin ?? UnitChatOrigin.GOVERNOR_DERIVED;
  const current = await db.unitChat.findUnique({ where: { chatId: input.childChatId }, select: { unitId: true, origin: true, derivedByPluginId: true } });
  if (current?.origin === UnitChatOrigin.ROOT) return { kind: 'unchanged', unitId: current.unitId };
  if (current?.unitId === root.unitId) {
    if (current.origin !== origin || current.derivedByPluginId !== input.pluginId) {
      await db.unitChat.update({ where: { chatId: input.childChatId }, data: { origin, derivedByPluginId: input.pluginId } });
    }
    return { kind: 'unchanged', unitId: root.unitId };
  }
  const fromUnitId = current?.unitId ?? null;
  await db.unitChat.upsert({
    where: { chatId: input.childChatId },
    create: { id: createHash('md5').update(`unit-chat:${input.childChatId}`).digest('hex'), unitId: root.unitId, chatId: input.childChatId, origin, derivedByPluginId: input.pluginId },
    update: { unitId: root.unitId, origin, derivedByPluginId: input.pluginId }
  });
  return { kind: 'joined', unitId: root.unitId, fromUnitId };
}

/**
 * The Governor withdrew the community's ownership of a child: it leaves the community and, while any bot still acts in
 * it, gets its own group unit back. Only membership this plugin made is withdrawn.
 */
export async function leaveCommunityUnit(db: Db, input: { rootChatId: string; childChatId: string; pluginId: string }): Promise<UnitMembershipChange> {
  const root = await db.unitChat.findUnique({ where: { chatId: input.rootChatId }, select: { unitId: true } });
  const current = await db.unitChat.findUnique({ where: { chatId: input.childChatId }, select: { unitId: true, origin: true, derivedByPluginId: true } });
  if (!root || !current || current.unitId !== root.unitId || current.derivedByPluginId !== input.pluginId
    || (current.origin !== UnitChatOrigin.GOVERNOR_DERIVED && current.origin !== UnitChatOrigin.GOVERNOR_ADOPTED)) {
    return { kind: 'unchanged', unitId: current?.unitId ?? null };
  }
  await db.unitChat.delete({ where: { chatId: input.childChatId } });
  const enrolled = await db.groupRegistry.findFirst({ where: { chatId: input.childChatId,
    enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null }, select: { id: true } });
  if (!enrolled) return { kind: 'left', unitId: root.unitId, toUnitId: null };
  const own = ownGroupUnitId(input.childChatId);
  const group = await db.groupRegistry.findFirst({ where: { chatId: input.childChatId }, select: { displayName: true, binding: { select: { whatsAppAccountId: true } } } });
  await db.unit.upsert({
    where: { id: own },
    create: { id: own, kind: UnitKind.GROUP, name: group?.displayName || input.childChatId, whatsAppAccountId: group?.binding.whatsAppAccountId ?? null, rootChatId: input.childChatId },
    update: {}
  });
  await db.unitChat.create({ data: { id: createHash('md5').update(`unit-chat:${input.childChatId}`).digest('hex'), unitId: own, chatId: input.childChatId, origin: UnitChatOrigin.DIRECT } });
  return { kind: 'left', unitId: root.unitId, toUnitId: own };
}
