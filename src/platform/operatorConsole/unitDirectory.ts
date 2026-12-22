import { z } from 'zod';
import type { Prisma, PrismaClient } from '@prisma/client';
import { CREWS_SETTING_KEY, readCrews } from '../governance/crews/crewRegistry';
import { blockingRestriction } from '../transport/accountRestrictions';
import { chatLifecycle, departureReason } from '../governance/units/chatDepartures';
import { activeUnit, projectUnit, serving } from '../governance/units/authority';
import { activate } from '../governance/units/migration';
import { copyProfileIn } from '../bots/botService';

const id = z.string().min(1).max(256);
const name = z.string().trim().min(1).max(100);
const party = z.union([z.object({ crewId: id }).strict(), z.object({ soloBotId: id }).strict()]);
const avatarPrefix = 'operatorConsole.unitAvatar.';
const avatar = z.string().max(60023).regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/);
export async function unitAvatars(db: Prisma.TransactionClient) {
  const values = await db.botSetting.findMany({ where: { key: { startsWith: avatarPrefix } }, select: { key: true, valueJson: true } });
  return new Map(values.flatMap(row => typeof row.valueJson === 'string' ? [[row.key.slice(avatarPrefix.length), row.valueJson] as const] : []));
}
const base = { unitId: id, revision: z.number().int().positive() };
export const unitChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('assistancePolicy'), ...base, policy: z.enum(['APPROVAL','MEMBERSHIP','ADMIN']), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('assistanceDecision'), ...base, requestId: id, version: z.number().int().positive(), approve: z.boolean(), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('selfChat'), ...base, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('personal'), identityId: id, name: name.optional(), party }).strict(),
  z.object({ action: z.literal('createUnit'), kind: z.enum(['SHARED','SERVICE']), name, party }).strict(),
  z.object({ action: z.literal('lifecycle'), ...base, state: z.enum(['ACTIVE','SUSPENDED','ARCHIVED','DRAFT']),
    startsAt: z.string().datetime().nullable(), endsAt: z.string().datetime().nullable(), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('admission'), ...base, publicName: name.nullable(), enquiryReply: z.string().trim().min(1).max(2000).nullable(),
    admission: z.enum(['PRIVATE','OPEN','REGISTER','APPROVAL','VERIFIED','ENQUIRY']), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('grant'), ...base, identityId: id,
    access: z.enum(['INVITED','APPROVED','VERIFIED','BLOCKED']).nullable(), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('link'), ...base, type: z.enum(['channel','audience']), target: id,
    enabled: z.boolean(), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('manage'), chatId: id, party }).strict(),
  z.object({ action: z.literal('handover'), ...base, party, confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('role'), ...base, botId: id, profileId: id.nullable() }).strict(),
  z.object({ action: z.literal('newProfile'), ...base, name, source: id.optional() }).strict(),
  z.object({ action: z.literal('renameProfile'), ...base, name, profileId: id }).strict(),
  z.object({ action: z.literal('defaultProfile'), ...base, profileId: id }).strict(),
  z.object({ action: z.literal('retireProfile'), ...base, profileId: id }).strict(),
  z.object({ action: z.literal('appearance'), ...base, name, avatar: avatar.nullable().optional() }).strict(),
  z.object({ action: z.literal('settings'), ...base, name, publicName: name.nullable(), acceptStrangers: z.boolean(), groupReadReceipts: z.boolean().optional(), privateReadReceipts: z.boolean().optional() }).strict()
]);

export async function unitDirectory(db: Prisma.TransactionClient) {
  const [avatars, document, bots, units, groups, retired, requests, history] = await Promise.all([
    unitAvatars(db),
    readCrews(db),
    db.bot.findMany({ select: { id: true, name: true, memberships: true, account: { select: {
      retiredAt: true, restrictions: true, runtimeBinding: { select: { id: true, desiredRunning: true, whatsAppSession: { select: { state: true } } } }
    } } } }),
    db.unit.findMany({ orderBy: { name: 'asc' }, include: { chats: true, authority: { include: { specialists: true, channels: true, audiences: true,
        grants: { include: { identity: { select: { displayName: true } } }, orderBy: { updatedAt: 'desc' } } } },
      profiles: { include: { profile: { select: { name: true } } }, orderBy: { profileId: 'asc' } } } }),
    db.groupRegistry.findMany({ select: { displayName: true, runtimeBindingId: true, chatId: true, enrollmentStatus: true, standsAside: true,
      whatsAppDeparture: true, managementMode: true, communityMetadata: { select: { isCommunity: true, linkedParentChatId: true } },
      capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1, select: { botIsMember: true, botIsAdmin: true,
        canSend: true, canAddMembers: true, canPromoteDemote: true, checkedAt: true } } } }),
    db.dismantledChat.findMany({ select: { chatId: true } }),
    db.crewAssistance.findMany({ where: { expiresAt: { gt: new Date() },
      status: { notIn: ['Covered', 'Cancelled', 'Closed', 'Scheduled'] } }, orderBy: { updatedAt: 'desc' } }),
    db.crewAssistance.findMany({ where: { status: { in: ['Covered','Cancelled','Closed'] } }, orderBy: { updatedAt: 'desc' }, take: 100 })
  ]);
  const crews = document.crews.map(c => ({ id: c.id, name: c.name || bots.filter(b => b.memberships.some(m => m.crewId === c.id)).map(b => b.name).join(' + ') || 'Crew' }));
  const managed = units.flatMap(u => {
    const owner = u.authority;
    if (!owner) return [];
    const responsibleBots = bots.filter(b => b.id === owner.soloBotId || b.memberships.some(m => m.crewId === owner.crewId));
    const bindings = new Set(responsibleBots.map(b => b.account.runtimeBinding?.id));
    const chats = u.chats.map(c => {
      const rows = groups.filter(g => g.chatId === c.chatId && bindings.has(g.runtimeBindingId));
      return { ...c, name: rows[0]?.displayName || c.chatId, lifecycle: chatLifecycle(rows, retired.some(r => r.chatId === c.chatId)) };
    });
    const duties = [...requests, ...history].filter(r => r.unitId === u.id && r.crewId === owner.crewId).map(r => ({
      id: r.id, kind: r.kind, status: r.status, reason: r.reason, required: r.required, version: r.version,
      target: bots.find(b => b.id === r.targetId)?.name, via: bots.find(b => b.id === r.viaId)?.name, operation: r.operation,
      updatedAt: r.updatedAt, chat: chats.find(c => c.chatId === r.chatId)?.name,
      current: activeUnit(owner) && r.revision === owner.revision && (!r.chatId || chats.some(c => c.chatId === r.chatId && c.lifecycle === 'Current'))
        && !['Cancelled','Closed','Covered'].includes(r.status)
    }));
    const gaps = duties.filter(d => d.current && d.required && !['Preparing assistance','Verifying'].includes(d.status)).length;
    const members = responsibleBots.map(b => {
      const binding = b.account.runtimeBinding;
      const specialist = owner.specialists.find(s => s.botId === b.id);
      const ready = !!binding?.desiredRunning && binding.whatsAppSession.state === 'READY' && !b.account.retiredAt && !blockingRestriction(b.account.restrictions);
      const coverage = chats.map(c => {
        const g = groups.find(g => g.chatId === c.chatId && g.runtimeBindingId === binding?.id);
        const cap = g?.capabilitySnapshots[0];
        const departure = departureReason(g);
        const status = c.lifecycle === 'Dismantled' ? 'Dismantled' :
          g?.standsAside || g?.enrollmentStatus === 'IGNORED' ? 'Excluded' : departure === 'removed' ? 'Removed' :
          departure === 'left' ? 'Left' : departure ? 'Reason unknown' : c.lifecycle === 'Former' ? 'Former' :
          !ready ? 'Disconnected or restricted' : !cap ? 'Unchecked' : !cap.botIsMember ? 'Missing membership' :
          g?.enrollmentStatus !== 'ENROLLED' ? 'Not enrolled' : g.managementMode === 'MANAGE' && !cap.botIsAdmin ? 'Needs admin' :
          !cap.canSend ? 'Cannot send' : 'Complete';
        return { chatId: c.chatId, name: c.name, lifecycle: c.lifecycle, status, cap };
      });
      return { botId: b.id, name: b.name, bindingId: binding?.id, ready, specialist: !!specialist,
        profileId: specialist?.profileId ?? owner.defaultProfileId, coverage,
        gaps: 0 };
    });
    return [{ id: u.id, name: u.name, ...(avatars.has(u.id) && { avatar: avatars.get(u.id) }), kind: u.kind, ownerIdentityId: u.ownerIdentityId, rootChatId: u.rootChatId, chats, owner: { ...owner, acceptStrangers: owner.admission === 'OPEN' }, members,
      responsible: crews.find(c => c.id === owner.crewId)?.name ?? members[0]?.name ?? 'Review responsibility',
      gaps, duties, profiles: u.profiles.map(p => ({ id: p.profileId, name: p.profile.name,
        importedFrom: p.importedFrom, retired: p.retired })) }];
  });
  const assigned = new Set(managed.flatMap(u => u.chats.map(c => c.chatId)));
  const unassigned = [...new Set(groups.map(g => g.chatId))].filter(chatId => !assigned.has(chatId)).map(chatId => {
    const rows = groups.filter(g => g.chatId === chatId);
    const parent = rows.find(g => g.communityMetadata?.linkedParentChatId)?.communityMetadata?.linkedParentChatId;
    const community = rows.some(g => g.communityMetadata?.isCommunity);
    return { chatId, name: rows[0]!.displayName, community, parent, parentName: groups.find(g => g.chatId === parent)?.displayName,
      statuses: [...new Set(rows.map(g => retired.some(r => r.chatId === chatId) ? 'Retired' : g.whatsAppDeparture ? 'LEFT' : g.enrollmentStatus))] };
  });
  return { crews, managed, unassigned };
}

export async function changeUnit(db: PrismaClient, input: z.infer<typeof unitChange>, actor: string) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    const audit = async (unitId: string) => {
      await tx.auditLog.create({ data: { action: 'unit.' + input.action, targetJson: { unitId }, metadataJson: input.action === 'appearance' ? { actor, name: input.name, pictureChanged: input.avatar !== undefined } : { actor, ...input } } });
      return { unitId };
    };
    if ('party' in input) {
      const doc = await readCrews(tx);
      const party = input.party;
      if ('soloBotId' in party) await tx.bot.findFirstOrThrow({ where: { id: party.soloBotId, account: { retiredAt: null } } });
      else if (!doc.crews.some(c => c.id === party.crewId)) throw new Error('Review the selected crew.');
    }
    if (input.action === 'personal' || input.action === 'manage' || input.action === 'createUnit') {
      let unitId: string;
      if (input.action === 'createUnit') {
        unitId = (await tx.unit.create({ data: { kind: input.kind, name: input.name } })).id;
      } else if (input.action === 'personal') {
        const person = await tx.waIdentity.findUniqueOrThrow({ where: { id: input.identityId } });
        const label = input.name ?? person.displayName ?? 'Personal';
        if (await tx.unit.count({ where: { ownerIdentityId: person.id, name: { equals: label, mode: 'insensitive' } } }))
          throw new Error('Choose a distinct name for this person’s unit.');
        unitId = (await tx.unit.create({ data: { ownerIdentityId: person.id, kind: 'PERSONAL', name: label } })).id;
      } else {
        const chatId = input.chatId;
        const group = await tx.groupRegistry.findFirstOrThrow({ where: { chatId, enrollmentStatus: { in: ['ENROLLED','DISCOVERED'] },
          whatsAppDeparture: null, standsAside: false }, include: { communityMetadata: true } });
        const link = await tx.unitChat.findUnique({ where: { chatId }, include: { unit: true } });
        if (await tx.dismantledChat.findUnique({ where: { chatId } }) || (link?.unit.kind === 'COMMUNITY' && link.unit.rootChatId !== chatId)
          || await tx.chatProfile.count({ where: { group: { chatId: link ? { in: (await tx.unitChat.findMany({ where: { unitId: link.unitId } })).map(c => c.chatId) } : chatId } } }))
          throw new Error('Review existing ownership and profiles before activation.');
        unitId = link?.unitId ?? (await tx.unit.create({ data: { kind: group.communityMetadata?.isCommunity ? 'COMMUNITY' : 'GROUP',
          rootChatId: chatId, name: group.displayName, chats: { create: { chatId, origin: 'ROOT' } } } })).id;
      }
      if (input.action === 'manage') {
        const party = input.party;
        const eligible = await tx.bot.findMany({ where: 'crewId' in party ? { memberships: { some: { crewId: party.crewId } } }
          : { id: party.soloBotId }, select: { whatsAppAccountId: true } });
        const chats = await tx.unitChat.findMany({ where: { unitId } });
        const retired = await tx.dismantledChat.findMany({ where: { chatId: { in: chats.map(c => c.chatId) } } });
        await tx.groupRegistry.updateMany({ where: {
          chatId: { in: chats.map(c => c.chatId), notIn: retired.map(c => c.chatId) }, standsAside: false, whatsAppDeparture: null,
          enrollmentStatus: 'DISCOVERED', binding: { whatsAppAccountId: { in: eligible.map(b => b.whatsAppAccountId) } },
          capabilitySnapshots: { some: { botIsMember: true } }
        }, data: { enrollmentStatus: 'ENROLLED' } });
      }
      await activate(tx, unitId, input.party);
      if (input.action === 'createUnit') await tx.unitAuthority.update({ where: { unitId }, data: { state: 'DRAFT' } });
      return audit(unitId);
    }
    const { unitId, revision } = input;
    const unit = await tx.unit.findUniqueOrThrow({ where: { id: unitId } });
    const pool = await serving(tx, unitId);
    if (!pool || pool.owner.revision !== revision) throw new Error('The unit changed. Refresh and review the current assignments.');
    const { owner, members } = pool;
    const patch: Prisma.UnitAuthorityUncheckedUpdateInput = { revision: { increment: 1 } };
    if ('profileId' in input && input.profileId)
      await tx.unitProfile.findFirstOrThrow({ where: { unitId, profileId: input.profileId, retired: false } });
    const independent = unit.kind === 'SERVICE' || unit.kind === 'SHARED';
    if (['grant','link','admission'].includes(input.action) && !independent)
      throw new Error('Choose a service or shared unit.');
    if (owner.state === 'ARCHIVED' && input.action !== 'lifecycle') throw new Error('Restore this unit first.');
    switch (input.action) {
      case 'assistanceDecision': {
        if (!owner.crewId || !activeUnit(owner)) throw new Error('Review unit responsibility.');
        const result = await tx.crewAssistance.updateMany({ where: { id: input.requestId, unitId, crewId: owner.crewId,
          revision, version: input.version, status: 'Approval required', expiresAt: { gt: new Date() }, proposal: { not: null } },
          data: { actor, status: input.approve ? 'Preparing assistance' : 'Declined',
            approved: input.approve ? (await tx.crewAssistance.findUniqueOrThrow({ where: { id: input.requestId } })).proposal : null,
            version: { increment: 1 }, nextAt: new Date() } });
        if (!result.count) throw new Error('The request changed. Refresh coverage.');
        await tx.operatorConsoleNotification.updateMany({ where: { sourceKind: 'crew.assistance',
          sourceId: input.requestId, resolvedAt: null }, data: { resolvedAt: new Date() } });
        return audit(unitId);
      }
      case 'assistancePolicy':
        if (!owner.crewId || !['COMMUNITY','GROUP'].includes(unit.kind)) throw new Error('Choose a crew-managed group or community.');
        patch.assistancePolicy = input.policy;
        break;
      case 'lifecycle': {
        if (unit.kind === 'BOT') throw new Error('Use bot runtime controls to stop a bot.');
        if (input.startsAt && input.endsAt && Date.parse(input.startsAt) >= Date.parse(input.endsAt))
          throw new Error('End must be after start.');
        if (!independent && (input.startsAt || input.endsAt)) throw new Error('Only independent units support scheduling.');
        patch.state = input.state;
        patch.startsAt = input.startsAt;
        patch.endsAt = input.endsAt;
        break;
      }
      case 'grant': {
        const key = { unitId, identityId: input.identityId };
        if (input.access) await tx.unitGrant.upsert({ where: { unitId_identityId: key },
          create: { ...key, access: input.access }, update: { access: input.access } });
        else await tx.unitGrant.deleteMany({ where: key });
        break;
      }
      case 'link': {
        if (input.type === 'channel') {
          const data = { unitId, chatId: input.target };
          if (input.enabled) {
            await tx.unitChat.findFirstOrThrow({ where: { chatId: input.target, unit: { authority: { state: 'ACTIVE' } } } });
            await tx.unitChannel.create({ data });
          } else await tx.unitChannel.deleteMany({ where: data });
        } else {
          const data = { unitId, sourceId: input.target };
          if (input.enabled) {
            if (data.sourceId === unitId) throw new Error('A unit cannot include itself.');
            await tx.unitAudience.create({ data });
          } else await tx.unitAudience.deleteMany({ where: data });
        }
        break;
      }
      case 'admission':
        if (input.admission !== 'PRIVATE' && !input.publicName) throw new Error('Set a public contact name.');
        if (input.admission === 'ENQUIRY' && !input.enquiryReply) throw new Error('Set an enquiry reply.');
        if (input.publicName && /^\d+$/.test(input.publicName)) throw new Error('Include a letter in the contact name.');
        patch.admission = input.admission;
        patch.publicName = input.publicName;
        patch.enquiryReply = input.enquiryReply;
        break;
      case 'selfChat': {
        if (unit.kind !== 'BOT' || !unit.ownerBotId || unit.ownerBotId !== owner.soloBotId)
          throw new Error('Choose a bot unit for self-chat.');
        const key = { botId: unit.ownerBotId, surface: 'self' };
        if (input.enabled) await tx.botRoute.upsert({ where: { botId_surface: key },
          create: { ...key, profileId: owner.defaultProfileId }, update: { profileId: owner.defaultProfileId } });
        else await tx.botRoute.deleteMany({ where: key });
        await tx.bot.update({ where: { id: unit.ownerBotId }, data: { revision: { increment: 1 } } });
        break;
      }
      case 'handover':
        if (unit.kind === 'BOT') throw new Error('A bot unit stays with its bot.');
        patch.crewId = 'crewId' in input.party ? input.party.crewId : null;
        patch.soloBotId = 'soloBotId' in input.party ? input.party.soloBotId : null;
        await tx.unitSpecialist.deleteMany({ where: { unitId } });
        await tx.bot.updateMany({ where: { id: { in: members.map(m => m.botId) } }, data: { revision: { increment: 1 } } });
        break;
      case 'role': {
        const { botId, profileId } = input;
        if (!members.some(m => m.botId === botId) || profileId === owner.defaultProfileId) throw new Error('Choose a serving member and a specialist profile.');
        if (profileId) await tx.unitSpecialist.upsert({ where: { unitId_botId: { unitId, botId } }, create: { unitId, botId, profileId }, update: { profileId } });
        else await tx.unitSpecialist.deleteMany({ where: { unitId, botId } });
        break;
      }
      case 'newProfile': {
        const profile = input.source ? await copyProfileIn(tx, input.source, input.name)
          : await tx.botProfile.create({ data: { name: input.name, kind: 'GROUP_BUNDLE' } });
        await tx.unitProfile.create({ data: { unitId, profileId: profile.id, importedFrom: input.source ?? null } });
        break;
      }
      case 'renameProfile':
        await tx.botProfile.update({ where: { id: input.profileId }, data: { name: input.name } });
        break;
      case 'defaultProfile':
        patch.defaultProfileId = input.profileId;
        await tx.unitSpecialist.deleteMany({ where: { unitId, profileId: input.profileId } });
        break;
      case 'retireProfile':
        if (input.profileId === owner.defaultProfileId || members.some(m => m.profileId === input.profileId)) throw new Error('Reassign this profile before retiring it.');
        await tx.unitProfile.update({ where: { profileId: input.profileId }, data: { retired: true } });
        break;
      case 'appearance': {
        if (unit.name !== input.name) {
          if (unit.ownerIdentityId && await tx.unit.count({ where: { id: { not: unitId }, ownerIdentityId: unit.ownerIdentityId,
            name: { equals: input.name, mode: 'insensitive' } } })) throw new Error('Choose a distinct name for this person’s unit.');
          await tx.unit.update({ where: { id: unitId }, data: { name: input.name } });
        }
        const key = avatarPrefix + unitId;
        if (input.avatar === null) await tx.botSetting.deleteMany({ where: { key } });
        else if (input.avatar) await tx.botSetting.upsert({ where: { key }, create: { key, valueJson: input.avatar,
          description: 'Console management unit picture' }, update: { valueJson: input.avatar } });
        else if (unit.name === input.name) return { unitId };
        break;
      }
      case 'settings':
        if (independent && (input.publicName !== owner.publicName || input.acceptStrangers !== (owner.admission === 'OPEN')))
          throw new Error('Change contact settings in Access.');
        if (!independent && input.acceptStrangers && (!['COMMUNITY','GROUP'].includes(unit.kind) || !input.publicName ||
          await tx.unitAuthority.count({ where: { unitId: { not: unitId }, admission: { not: 'PRIVATE' }, publicName: { equals: input.publicName, mode: 'insensitive' } } })))
          throw new Error('Choose a unique public contact name for a community or group.');
        if (input.name !== unit.name) await tx.unit.update({ where: { id: unitId }, data: { name: input.name } });
        if (!independent) patch.admission = input.acceptStrangers ? 'OPEN' : 'PRIVATE';
        if (input.groupReadReceipts !== undefined) patch.groupReadReceipts = input.groupReadReceipts;
        if (input.privateReadReceipts !== undefined) patch.privateReadReceipts = input.privateReadReceipts;
        patch.publicName = input.publicName;
    }
    if (input.action === 'handover') patch.assistancePolicy = 'APPROVAL';
    await tx.unitAuthority.update({ where: { unitId, revision }, data: patch });
    if (['role','defaultProfile','handover','lifecycle','grant','admission','link'].includes(input.action)) await projectUnit(tx, unitId);
    return audit(unitId);
  }, { isolationLevel: 'Serializable', timeout: 30000 });
}

export { repairCoverage } from '../governance/crews/crewAccess';
