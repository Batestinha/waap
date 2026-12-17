import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { assignChatProfile } from './chatAssignments';
import { CREWS_SETTING_KEY, readCrews, type CrewDocument } from './crewRegistry';
import { crewMembers } from './crewWork';

type Tx = Prisma.TransactionClient;
const id = z.string().min(1);
export const ruleInput = z.object({
  action: z.literal('rule'), crewId: id, surface: z.enum(['chat','person','bot','self','public_pm']),
  targetId: z.string().default(''), profileIds: z.array(id).default([]), ordinarySelfPlugins: z.array(id).default([]),
  follow: z.array(id).default([]), expected: id.optional()
}).strict();
type Rule = { crewId: string; surface: string; targetId: string; profileIds: string[]; ordinarySelfPlugins: string[] };
const keyOf = ({ crewId, surface, targetId }: Rule) => ({ crewId, surface, targetId });
const fingerprint = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export async function crewRules(tx: Pick<Tx, 'crewProfileRule'>, crewId?: string) {
  const rows = await tx.crewProfileRule.findMany({ where: crewId ? { crewId } : {},
    orderBy: [{ crewId: 'asc' }, { surface: 'asc' }, { targetId: 'asc' }, { profileId: 'asc' }] });
  const result = new Map<string, Rule>();
  for (const { profileId, ...row } of rows) {
    const key = JSON.stringify([row.crewId, row.surface, row.targetId]);
    const rule: Rule = result.get(key) ?? { ...row, profileIds: [] };
    rule.profileIds.push(profileId);
    result.set(key, rule);
  }
  return [...result.values()];
}

// Materialise once per change. All readers (including legacy plugins and workers) see the same effective choices.
async function project(tx: Tx, rule: Rule, bindingId: string, actor: string, write: boolean, follow = false) {
  const { surface, targetId, crewId, profileIds, ordinarySelfPlugins } = rule;
  const bot = await tx.bot.findFirstOrThrow({ where: { account: { retiredAt: null, runtimeBinding: { id: bindingId } } },
    select: { id: true, name: true, revision: true, assignmentOverrides: { where: { surface, targetId } } } });
  const botId = bot.id;
  const own = !!bot.assignmentOverrides.length;
  const member = { bindingId, botId, name: bot.name, revision: bot.revision, surface, targetId };
  const profileId = profileIds[0] ?? null;
  const result = (status: string, current: string[] = []) => ({ ...member, status, current });
  const clearOverride = async () => {
    if (write) await tx.bot.update({ where: { id: botId }, data: { revision: { increment: 1 } } });
    if (write && follow && own) await tx.botAssignmentOverride.deleteMany({ where: { botId, surface, targetId } });
  };
  if (surface === 'chat') {
    const group = await tx.groupRegistry.findUnique({ where: { runtimeBindingId_chatId: { runtimeBindingId: bindingId, chatId: targetId } },
      include: { chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }] } } });
    if (!group) return result('Not a member');
    const current = group.chatProfiles[0];
    const inherited = group.inheritedCrewId === crewId;
    const excluded = group.whatsAppDeparture || ['IGNORED','LEFT'].includes(group.enrollmentStatus);
    if (excluded && (!inherited || profileId)) return result('Excluded');
    if (group.standsAside && (!inherited || profileId)) return result("Doesn't act here");
    if (!follow && !inherited && (own || current?.directlyAttached)) return result('Individual override', current ? [current.botProfileId] : []);
    if (!profileId && !inherited) return result('Unchanged');
    if (inherited && profileId && current?.directlyAttached && current.botProfileId === profileId &&
        group.enrollmentStatus === 'ENROLLED' && !follow) return result('Already inherited', [profileId]);
    const enable = group.enrollmentStatus === 'DISCOVERED' && !!profileId;
    if (write) {
      await clearOverride();
      await assignChatProfile(tx, { bindingId, chatId: targetId, expectedProfileId: current?.botProfileId ?? null }, profileId, actor, true);
      await tx.groupRegistry.update({ where: { id: group.id }, data: {
        inheritedCrewId: profileId ? crewId : null, enabledByCrew: !!profileId && (group.enabledByCrew || enable),
        ...(enable ? { enrollmentStatus: 'ENROLLED' } : !profileId && group.enabledByCrew && !excluded ? { enrollmentStatus: 'DISCOVERED' } : {})
      } });
    }
    return result(enable ? 'Enable and inherit' : profileId ? 'Inherit' : 'Remove inheritance', current ? [current.botProfileId] : []);
  }
  if (surface === 'person') {
    const where = { runtimeBindingId: bindingId, identityId: targetId };
    const rows = await tx.privateChatProfile.findMany({ where, orderBy: { id: 'asc' } });
    const current = rows.flatMap(r => r.botProfileId ? [r.botProfileId] : []);
    if (rows.some(r => !r.botProfileId)) return result("Doesn't act here");
    if (!follow && (own || rows.some(r => r.origin !== 'CREW'))) return result('Individual override', current);
    if (write) {
      await clearOverride();
      await tx.privateChatProfile.deleteMany({ where });
      await tx.privateContextChoice.deleteMany({ where });
      if (profileIds.length) await tx.privateChatProfile.createMany({ data: profileIds.map(botProfileId => ({ ...where, botProfileId, origin: 'CREW' })) });
    }
    return result(profileId ? 'Inherit' : 'Remove inheritance', current);
  }
  const key = { botId, surface };
  const route = await tx.botRoute.findUnique({ where: { botId_surface: key } });
  if (!follow && (own || (route && route.inheritedCrewId !== crewId))) return result('Individual override', route ? [route.profileId] : []);
  if (write) {
    await clearOverride();
    if (profileId) {
      const data = { profileId, ordinarySelfPlugins, inheritedCrewId: crewId };
      await tx.botRoute.upsert({ where: { botId_surface: key }, create: { ...key, ...data }, update: data });
    } else await tx.botRoute.deleteMany({ where: { ...key, inheritedCrewId: crewId } });
  }
  return result(profileId ? 'Inherit' : 'Remove inheritance', route ? [route.profileId] : []);
}

export function changeCrewRule(db: PrismaClient, raw: unknown, actor: string) {
  const { expected, follow, action: _action, ...rule } = ruleInput.parse(raw);
  if ((['chat','person'].includes(rule.surface) !== !!rule.targetId) ||
      (rule.surface !== 'person' && rule.profileIds.length > 1) ||
      (rule.ordinarySelfPlugins.length && (rule.surface !== 'self' || !rule.profileIds.length)) ||
      (follow.length && !rule.profileIds.length)) throw new Error('Invalid assignment target or permissions.');
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    const crew = (await readCrews(tx)).crews.find(c => c.id === rule.crewId);
    if (!crew) throw new Error('Refresh the roster.');
    const members = crewMembers(crew);
    if (follow.some(id => !members.includes(id))) throw new Error('Refresh the roster.');
    if (rule.surface === 'person') await tx.waIdentity.findUniqueOrThrow({ where: { id: rule.targetId } });
    if (rule.surface === 'chat') await tx.groupRegistry.findFirstOrThrow({ where: { chatId: rule.targetId, runtimeBindingId: { in: members } } });
    const profiles = await tx.botProfile.findMany({ where: { id: { in: rule.profileIds }, kind: { not: 'GLOBAL' } },
      orderBy: { id: 'asc' }, select: { id: true, pluginInstances: { where: { enabled: true }, orderBy: { pluginId: 'asc' }, select: { pluginId: true } } } });
    if (profiles.length !== rule.profileIds.length || rule.ordinarySelfPlugins.some(id => !profiles[0]?.pluginInstances.some(p => p.pluginId === id)))
      throw new Error('Choose a current profile and enabled plugins.');
    const previous = await tx.crewProfileRule.findMany({ where: keyOf(rule), orderBy: { profileId: 'asc' } });
    const impact = await Promise.all(members.map(id => project(tx, rule, id, actor, false, follow.includes(id))));
    const revision = fingerprint({ previous, rule, follow, impact, profiles });
    if (!expected) return { revision, impact };
    if (expected !== revision) throw new Error('The assignment changed. Review it again.');
    await tx.crewProfileRule.deleteMany({ where: keyOf(rule) });
    if (rule.profileIds.length) await tx.crewProfileRule.createMany({ data: rule.profileIds.map(profileId =>
      ({ ...keyOf(rule), profileId, ordinarySelfPlugins: rule.ordinarySelfPlugins })) });
    for (const id of members) await project(tx, rule, id, actor, true, follow.includes(id));
    await tx.auditLog.create({ data: { action: 'crew.profile.changed', targetJson: keyOf(rule),
      metadataJson: { actor, previous, rule, follow } } });
    return { revision, impact };
  }, { isolationLevel: 'Serializable', timeout: 30000 });
}

export async function joinPreview(tx: Tx, crewId: string, bindingId: string) {
  const rules = await crewRules(tx, crewId);
  const impact = await Promise.all(rules.map(rule => project(tx, rule, bindingId, '', false)));
  const groups = await tx.groupRegistry.findMany({ where: { chatId: { in: rules.filter(r => r.surface === 'chat').map(r => r.targetId) } },
    select: { chatId: true, displayName: true }, orderBy: { id: 'asc' } });
  const people = await tx.waIdentity.findMany({ where: { id: { in: rules.filter(r => r.surface === 'person').map(r => r.targetId) } },
    select: { id: true, displayName: true } });
  const labels = new Map([...groups.map(g => [g.chatId, g.displayName] as const), ...people.map(p => [p.id, p.displayName] as const)]);
  const units = await tx.unitAuthority?.findMany({ where: { crewId }, orderBy: { unitId: 'asc' },
    select: { revision: true, unitId: true, defaultProfileId: true, unit: { select: { name: true, profiles: {
      where: { retired: false }, orderBy: { profileId: 'asc' }, select: { profileId: true, profile: { select: { name: true } } }
    } } } }
  }) ?? [];
  return { units, revision: fingerprint({ rules, impact, units, bindingId }), impact: impact.map(row => ({ ...row, label: labels.get(row.targetId) })), rules };
}

export async function reconcileDepartures(tx: Tx, before: CrewDocument, after: CrewDocument, actor: string) {
  for (const previous of before.crews) {
    const current = after.crews.find(c => c.id === previous.id);
    const members = current ? crewMembers(current) : [];
    for (const id of crewMembers(previous).filter(id => !members.includes(id))) {
      for (const rule of await crewRules(tx, previous.id)) await project(tx, { ...rule, profileIds: [] }, id, actor, true);
    }
    if (!current) await tx.crewProfileRule.deleteMany({ where: { crewId: previous.id } });
  }
}

export async function reconcileJoins(tx: Tx, before: CrewDocument, after: CrewDocument, actor: string, expected?: string) {
  for (const current of after.crews) {
    const previous = before.crews.find(c => c.id === current.id);
    const members = previous ? crewMembers(previous) : [];
    for (const id of crewMembers(current).filter(id => !members.includes(id))) {
      await tx.bot.findFirstOrThrow({ where: { account: { retiredAt: null, runtimeBinding: { id } } }, select: { id: true } });
      const preview = await joinPreview(tx, current.id, id);
      if ((preview.rules.length || preview.units.length) && preview.revision !== expected) throw new Error('Review the inherited assignments before adding this member.');
      for (const rule of preview.rules) await project(tx, rule, id, actor, true);
    }
  }
}

// Called on the respective sides of the binding change, under the same crew lock.
// Only inherited chat choices move. Direct choices still require the checked transfer.
export async function reconcileSenderChats(tx: Tx, bindingId: string, actor: string, retiring: boolean) {
  for (const crew of (await readCrews(tx)).crews.filter(c => crewMembers(c).includes(bindingId))) for (const rule of await crewRules(tx, crew.id)) {
    if (rule.surface !== 'chat') continue;
    await project(tx, retiring ? { ...rule, profileIds: [] } : rule, bindingId, actor, true);
  }
}

export function discoverCrewChats(db: PrismaClient, bindingId: string, chatIds: string[]) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    const crew = (await readCrews(tx)).crews.find(c => crewMembers(c).includes(bindingId));
    if (!crew) return null;
    const wanted = new Set(chatIds);
    const rules = (await crewRules(tx, crew.id)).filter(rule => rule.surface === 'chat' && wanted.has(rule.targetId));
    for (const rule of rules) await project(tx, rule, bindingId, 'group discovery', true);
    return rules.length ? { crewId: crew.id, chats: rules.length } : null;
  });
}
