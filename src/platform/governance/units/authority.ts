import type { Prisma } from '@prisma/client';
import type { CrewDocument } from '../crews/crewRegistry';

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

// Keep older plugin readers in sync without transferring observed permissions or reviving departed chats.
export async function projectUnit(tx: Tx, unitId: string, invalidate = true) {
  const pool = await serving(tx, unitId);
  if (!pool?.members.length) throw new Error('Reassign the unit before removing its last bot.');
  const { members, owner } = pool;
  const unit = await tx.unit.findUniqueOrThrow({ where: { id: unitId }, include: { chats: true } });
  if (unit.kind === 'ACCOUNT') {
    if (owner.soloBotId !== unit.ownerBotId) throw new Error('A bot unit stays with its bot.');
    for (const surface of ['bot', 'self']) {
      const key = { botId: owner.soloBotId!, surface };
      const profileId = members[0]!.profileId;
      const previous = await tx.botRoute.findUnique({ where: { botId_surface: key } });
      // Creating a bot unit does not opt an operator into a self-chat handler.
      if (surface === 'self' && !previous) continue;
      if (previous?.profileId !== profileId) await tx.botRoute.upsert({ where: { botId_surface: key },
        create: { ...key, profileId }, update: { profileId, inheritedCrewId: null, ordinarySelfPlugins: [] } });
    }
  } else if (unit.kind === 'PERSONAL') {
    const identityId = unitId.slice('direct:person:'.length);
    if (!identityId || !unitId.startsWith('direct:person:')) throw new Error('Review the personal identity.');
    const rows = await tx.privateChatProfile.findMany({ where: { identityId } });
    for (const row of rows) {
      if (row.botProfileId && !members.some(m => m.bindingId === row.runtimeBindingId && m.profileId === row.botProfileId))
        await tx.privateChatProfile.delete({ where: { id: row.id } });
    }
    for (const m of members) if (m.bindingId && !rows.some(r => r.runtimeBindingId === m.bindingId && (!r.botProfileId || r.botProfileId === m.profileId)))
      await tx.privateChatProfile.create({ data: { identityId, runtimeBindingId: m.bindingId, botProfileId: m.profileId } });
  } else {
    const chatIds = unit.chats.map(c => c.chatId);
    const retired = new Set((await tx.dismantledChat.findMany({ where: { chatId: { in: chatIds } } })).map(c => c.chatId));
    const groups = await tx.groupRegistry.findMany({ where: { chatId: { in: chatIds }, enrollmentStatus: 'ENROLLED', whatsAppDeparture: null },
      select: { id: true, chatId: true, runtimeBindingId: true, standsAside: true, chatProfiles: true } });
    for (const group of groups) {
      if (retired.has(group.chatId)) continue;
      const profileId = !group.standsAside && members.find(m => m.bindingId === group.runtimeBindingId)?.profileId;
      const obsolete = group.chatProfiles.filter(p => p.botProfileId !== profileId);
      if (profileId && !group.chatProfiles.some(p => p.botProfileId === profileId)) {
        const previous = obsolete.shift();
        if (previous) await tx.chatProfile.update({ where: { id: previous.id }, data: { botProfileId: profileId } });
        else await tx.chatProfile.create({ data: { groupId: group.id, botProfileId: profileId, directlyAttached: true } });
      }
      if (obsolete.length) {
        const id = { in: obsolete.map(p => p.id) };
        if (await tx.assistantPersonalityRoom.count({ where: { chatProfileId: id } }))
          throw new Error('Review historical voice rooms before detaching this bot.');
        await tx.chatProfile.deleteMany({ where: { id } });
      }
    }
    const route = owner.crewId ? { routeKind: 'crew', routeId: owner.crewId } : { routeKind: 'solo', routeId: members[0]!.bindingId! };
    if (!route.routeId) throw new Error('No sender binding.');
    const existing = await tx.operationalAssignment.findMany({ where: { targetKind: { in: ['community','group'] }, targetId: { in: chatIds } } });
    // Preserve the work ledger when the default or the responsible party changes.
    for (const targetId of new Set(existing.map(row => row.targetId))) {
      const rows = existing.filter(row => row.targetId === targetId);
      const retained = rows.find(row => row.profileId === owner.defaultProfileId) ?? rows.find(row => row.active);
      for (const old of rows) {
        const active = old === retained;
        if (active !== old.active || (active && (old.profileId !== owner.defaultProfileId || old.routeId !== route.routeId || old.routeKind !== route.routeKind)))
          await tx.operationalAssignment.update({ where: { id: old.id }, data: { active,
            ...(active && { ...route, profileId: owner.defaultProfileId }), revision: { increment: 1 } } });
      }
    }
  }
  if (invalidate) await tx.bot.updateMany({ where: { id: { in: members.map(m => m.botId) } }, data: { revision: { increment: 1 } } });
}

export async function syncMemberships(tx: Tx, document: CrewDocument) {
  const bots = await tx.bot.findMany({ select: { id: true, account: { select: { runtimeBinding: { select: { id: true } } } } } });
  const expected = document.crews.flatMap(crew => [crew.employerBindingId, ...crew.workers.map(w => w.bindingId)].map(binding => {
    const bot = bots.find(b => b.account.runtimeBinding?.id === binding);
    if (!bot) throw new Error('Review the crew’s unlinked sender.');
    return { crewId: crew.id, botId: bot.id };
  }));
  const current = await tx.crewMembership.findMany();
  const missing = (rows: typeof current, other: typeof current) => rows.filter(a => !other.some(b => a.botId === b.botId && a.crewId === b.crewId));
  const removed = missing(current, expected);
  const added = missing(expected, current);
  if (!added.length && !removed.length) return;
  if (added.length) {
    await tx.crewIdentity.createMany({ data: [...new Set(added.map(m => m.crewId))].map(id => ({ id })), skipDuplicates: true });
    await tx.crewMembership.createMany({ data: added });
  }
  if (removed.length) {
    await tx.crewMembership.deleteMany({ where: { OR: removed } });
    await tx.bot.updateMany({ where: { id: { in: removed.map(m => m.botId) } }, data: { revision: { increment: 1 } } });
    for (const { botId, crewId } of removed) await tx.unitSpecialist.deleteMany({ where: { botId, authority: { crewId } } });
  }
  const changed = await tx.unitAuthority.findMany({ where: { crewId: { in: [...added, ...removed].map(m => m.crewId) } } });
  for (const { unitId } of changed) {
    await tx.unitAuthority.update({ where: { unitId }, data: { revision: { increment: 1 } } });
    await projectUnit(tx, unitId);
  }
}

export type AuthorityReader = Partial<Pick<Tx, 'unitAuthority' | 'bot' | 'unitChat'>>;
export async function chatPool(db: AuthorityReader, chatId: string) {
  if (!db.unitAuthority || !db.bot || !db.unitChat) return null;
  const chat = await db.unitChat.findUnique({ where: { chatId }, select: { unitId: true } });
  return chat ? serving({ bot: db.bot, unitAuthority: db.unitAuthority }, chat.unitId) : null;
}
