import { markOverride } from './assignmentOverride';
import type { Prisma, PrismaClient } from '@prisma/client';
import { CREWS_SETTING_KEY, crewRoleOf, readCrews } from './crewRegistry';
import { crewMembers } from './crewWork';

export interface ChatSelection {
  bindingId: string;
  chatId: string;
  expectedProfileId: string | null;
}

export async function assignChatProfile(tx: Prisma.TransactionClient, input: ChatSelection, profileId: string | null, actor: string, inherited = false) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CREWS_SETTING_KEY}))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'profile-choice:' + input.chatId}))`;
  if (tx.unitAuthority && await tx.unitAuthority.findFirst({ where: { unit: { chats: { some: { chatId: input.chatId } } } } }))
    throw new Error('Change serving roles in the owning management unit.');
  const group = await tx.groupRegistry.findUniqueOrThrow({
    where: { runtimeBindingId_chatId: { runtimeBindingId: input.bindingId, chatId: input.chatId } },
    select: { id: true, binding: { select: { whatsAppAccountId: true } }, communityMetadata: { select: { isCommunity: true } },
      chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }] } }
  });
  const previous = group.chatProfiles[0]?.botProfileId ?? null;
  if (previous !== input.expectedProfileId) throw new Error('The profile changed while you were editing. Refresh the chat.');
  if (await tx.dismantledChat.findUnique({ where: { chatId: input.chatId } })) throw new Error('This group has been dismantled.');

  if (profileId) {
    await tx.botProfile.findFirstOrThrow({ where: { id: profileId, kind: { not: 'GLOBAL' } }, select: { id: true } });
  }
  if (!inherited && tx.botAssignmentOverride) {
    await markOverride(tx, input.bindingId, 'chat', input.chatId);
    await tx.groupRegistry.update({ where: { id: group.id }, data: { inheritedCrewId: null, enabledByCrew: false } });
  }
  const oldChoices = { groupId: group.id, directlyAttached: true, ...(profileId ? { botProfileId: { not: profileId } } : {}) };
  await tx.chatProfile.deleteMany({ where: { ...oldChoices, inheritedFromCommunityGroupId: null } });
  await tx.chatProfile.updateMany({ where: { ...oldChoices, inheritedFromCommunityGroupId: { not: null } }, data: { directlyAttached: false } });
  if (profileId) await tx.chatProfile.upsert({ where: { botProfileId_groupId: { botProfileId: profileId, groupId: group.id } },
    create: { groupId: group.id, botProfileId: profileId, directlyAttached: true }, update: { directlyAttached: true } });
  const next = profileId ?? group.chatProfiles.find(link => link.inheritedFromCommunityGroupId !== null)?.botProfileId ?? null;
  if (next !== previous) {
    const membership = crewRoleOf(await readCrews(tx), input.bindingId);
    const route = membership ? { routeKind: 'crew', routeId: membership.crew.id } : { routeKind: 'solo', routeId: input.bindingId };
    const targetKind = group.communityMetadata?.isCommunity ? 'community' : 'group';
    if (previous) {
      const remaining = await tx.groupRegistry.findMany({ where: { chatId: input.chatId,
        runtimeBindingId: { in: membership ? crewMembers(membership.crew) : [input.bindingId] } },
        select: { chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }], take: 1, select: { botProfileId: true } } } });
      if (!remaining.some(row => row.chatProfiles[0]?.botProfileId === previous)) await tx.operationalAssignment.updateMany({
        where: { targetKind, targetId: input.chatId, profileId: previous, ...route, active: true },
        data: { active: false, revision: { increment: 1 } } });
    }
    if (next) {
      const key = { targetKind, targetId: input.chatId, profileId: next };
      await tx.operationalAssignment.upsert({ where: { targetKind_targetId_profileId: key }, create: { ...key, ...route }, update: {} });
      await tx.operationalAssignment.updateMany({ where: { ...key, active: false }, data: { ...route, active: true, revision: { increment: 1 } } });
    }
  }
  await tx.auditLog.create({ data: { action: 'chat.profile.selected', groupId: group.id,
    targetJson: { chatId: input.chatId, bindingId: input.bindingId }, metadataJson: { actor, previous, profileId: next } } });
  return { profileId: next };
}

export async function moveOperationalRoute(db: PrismaClient, input: {
  assignmentId: string; revision: number; routeKind: 'crew' | 'solo'; routeId: string;
}, actor: string) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CREWS_SETTING_KEY}))`;
    const crews = await readCrews(tx);
    if (input.routeKind === 'crew') {
      if (!crews.crews.some(crew => crew.id === input.routeId)) throw new Error('The selected crew no longer exists.');
    } else {
      await tx.runtimeBinding.findUniqueOrThrow({ where: { id: input.routeId, account: { bot: { isNot: null }, retiredAt: null } }, select: { id: true } });

    }
    const original = await tx.operationalAssignment.findUniqueOrThrow({ where: { id: input.assignmentId } });
    if (tx.unitAuthority && await tx.unitAuthority.findFirst({ where: { unit: { chats: { some: { chatId: original.targetId } } } } }))
      throw new Error('Hand over responsibility in the management unit.');
    const moved = await tx.operationalAssignment.updateMany({ where: { id: input.assignmentId, revision: input.revision, active: true },
      data: { routeKind: input.routeKind, routeId: input.routeId, revision: { increment: 1 } } });
    if (!moved.count) throw new Error('This assignment changed. Refresh the chat.');
    await tx.auditLog.create({ data: { action: 'operational.route.moved', targetJson: { assignmentId: input.assignmentId, targetId: original.targetId },
      metadataJson: { actor, from: { kind: original.routeKind, id: original.routeId }, to: { kind: input.routeKind, id: input.routeId }, revision: input.revision + 1 } } });
    return { assignmentId: original.id, revision: input.revision + 1 };
  });
}
