import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { copyProfileIn } from '../../bots/botService';
import { CREWS_SETTING_KEY, parseCrewDocument, readCrews } from '../crews/crewRegistry';
import { projectUnit } from './authority';

type Link = { botId: string; profileId: string; root: boolean };
type Party = { crewId: string } | { soloBotId: string };
export function reviewUnit(links: Link[], crews: { id: string; bots: string[] }[], leader?: string, reviewedCrew?: string) {
  const roots = links.filter(l => l.root);
  if (!roots.length) return { issue: 'Missing root profile' } as const;
  const bots = [...new Set(links.map(l => l.botId))];
  const possible = crews.filter(c => bots.every(id => c.bots.includes(id)));
  let party: Party;
  if (reviewedCrew && possible.some(crew => crew.id === reviewedCrew)) party = { crewId: reviewedCrew };
  else if (reviewedCrew) return { issue: 'Review crew membership' } as const;
  else if (bots.length === 1 && !possible.length) party = { soloBotId: bots[0]! };
  else if (possible.length === 1 && possible[0]!.bots.length === bots.length) party = { crewId: possible[0]!.id };
  else return { issue: 'Ambiguous responsibility' } as const;
  const defaults = new Set(roots.map(l => l.profileId));
  const primary = defaults.size === 1 ? roots[0] : roots.find(l => l.botId === leader);
  if (!primary || bots.some(id => new Set(roots.filter(l => l.botId === id).map(l => l.profileId)).size > 1))
    return { issue: 'Ambiguous root profile' } as const;
  return { party, primary: primary.profileId, copies: [...new Set(links.map(l => l.profileId))].map(id => ({
    id, inactive: !defaults.has(id), specialists: id === primary.profileId ? [] : roots.filter(l => l.profileId === id).map(l => l.botId)
  })) };
}

export async function activate(tx: Prisma.TransactionClient, unitId: string, party: Party,
  plan?: { primary: string; copies: { id: string; inactive: boolean; specialists: string[] }[] }) {
  const profiles = new Map<string,string>();
  for (const source of plan?.copies ?? []) {
    const original = await tx.botProfile.findUniqueOrThrow({ where: { id: source.id } });
    const copy = await copyProfileIn(tx, source.id, original.name);
    await tx.unitProfile.create({ data: { unitId, profileId: copy.id, importedFrom: source.id, retired: source.inactive } });
    profiles.set(source.id, copy.id);
  }
  const defaultProfileId = plan ? profiles.get(plan.primary)! : (await tx.botProfile.create({
    data: { name: 'Default', kind: 'GROUP_BUNDLE', ownership: { create: { unitId } } }
  })).id;
  await tx.unitAuthority.create({ data: { unitId, ...party, defaultProfileId } });
  for (const source of plan?.copies ?? []) for (const botId of source.specialists)
    await tx.unitSpecialist.create({ data: { unitId, botId, profileId: profiles.get(source.id)! } });
  // Retain item and receipt IDs. A collection moves only with a verified source unit and party.
  const legacyParty = 'crewId' in party ? party.crewId : 'solo/' + (await tx.bot.findUniqueOrThrow({
    where: { id: party.soloBotId }, select: { account: { select: { runtimeBinding: { select: { id: true } } } } }
  })).account.runtimeBinding?.id;
  if (await tx.pluginCrewItem.count({ where: { sourceUnitId: unitId, crewId: { not: legacyParty } } }))
    throw new Error('Review conflicting plugin collection owners before activation.');
  await tx.pluginCrewItem.updateMany({ where: { sourceUnitId: unitId, crewId: legacyParty }, data: { crewId: 'unit/' + unitId } });
  await projectUnit(tx, unitId);
}

// Preview and apply run the same analysis. Originals are retained outside the active profile namespace.
export interface MigrationReview {
  defer?: string[];
  roots?: Record<string, string>;
  crews?: Record<string, string>;
  unassigned?: string[];
  chatCounts?: Record<string, number>;
  backupReceipt?: string;
}
export async function migrateUnits(db: PrismaClient, apply = false, review: MigrationReview = {}) {
  return db.$transaction(async tx => {
    if (apply) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    else await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const [schema] = await tx.$queryRaw<{ ready: boolean; roster: boolean }[]>
      `SELECT to_regclass('"UnitAuthority"') IS NOT NULL AS ready, to_regclass('"CrewRoster"') IS NOT NULL AS roster`;
    const ready = !!schema?.ready;
    if (apply && (!ready || !schema?.roster)) throw new Error('Apply the domain integrity schema first.');
    // Read-only previews can still run before the roster backfill.
    const document = schema?.roster ? await readCrews(tx) :
      parseCrewDocument((await tx.botSetting.findUnique({ where: { key: CREWS_SETTING_KEY } }))?.valueJson);
    const bots = await tx.bot.findMany({ include: { routes: true, units: { where: { kind: 'BOT' }, select: { id: true } },
      account: { select: { runtimeBinding: { select: { id: true } } } } } });
    const byBinding = new Map(bots.map(b => [b.account.runtimeBinding?.id, b.id]));
    const crews = document.crews.map(c => ({ id: c.id, shared: !!c.sharedData,
      bots: [c.employerBindingId, ...c.workers.map(w => w.bindingId)].map(id => {
        const bot = byBinding.get(id);
        if (!bot) throw new Error('Review missing crew member.');
        return bot;
      }) }));
    const pending = await tx.unit.findMany({ where: { ...(ready && { authority: null }), kind: { in: ['GROUP','COMMUNITY'] } },
      select: { id: true, kind: true, rootChatId: true, whatsAppAccountId: true, chats: true } });
    const groups = await tx.groupRegistry.findMany({ where: { enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null,
      chatId: { in: pending.flatMap(u => u.chats.map(c => c.chatId)) } }, include: { chatProfiles: true } });
    const personal = await tx.privateChatProfile.findMany({ where: { botProfileId: { not: null }, ...(ready && { botProfile: { ownership: null } }) } });
    const rows = pending.map(u => {
      const chats = new Set(u.chats.map(c => c.chatId));
      const links = groups.filter(g => chats.has(g.chatId)).flatMap(g => g.chatProfiles.map(p => ({
        botId: byBinding.get(g.runtimeBindingId) ?? '', profileId: p.botProfileId,
        root: g.chatId === u.rootChatId || (u.kind === 'GROUP' && chats.size === 1)
      })));
      return { id: u.id, kind: u.kind, identityId: undefined as string | undefined, links, leader: bots.find(b => b.whatsAppAccountId === u.whatsAppAccountId)?.id };
    });
    for (const identityId of new Set(personal.map(p => p.identityId))) {
      const id = 'direct:person:' + identityId;
      if (ready && await tx.unitAuthority.findUnique({ where: { unitId: id } })) continue;
      rows.push({ id, identityId, kind: 'PERSONAL', leader: undefined, links: personal.filter(p => p.identityId === identityId).map(p => ({
        botId: byBinding.get(p.runtimeBindingId) ?? '', profileId: p.botProfileId!, root: true
      })) });
    }
    for (const [unitId, expected] of Object.entries(review.chatCounts ?? {})) {
      if (await tx.unitChat.count({ where: { unitId } }) !== expected)
        throw new Error('The reviewed chat count changed. Preview the community again.');
    }
    const deferred = new Set(review.defer ?? []);
    const unassigned = new Set(review.unassigned ?? []);
    const roots = new Map(Object.entries(review.roots ?? {}));
    const owners = new Map(Object.entries(review.crews ?? {}));
    const active = ready ? await tx.unitAuthority.findMany({ include: { specialists: true, defaultProfile: true } }) : [];
    for (const id of new Set([...deferred, ...roots.keys(), ...owners.keys(), ...unassigned])) {
      const completed = active.find(o => o.unitId === id);
      if (completed && roots.has(id) && roots.get(id) === completed.defaultProfile.importedFrom &&
          (!owners.has(id) || owners.get(id) === completed.crewId) && !unassigned.has(id) && !deferred.has(id)) continue;
      const row = rows.find(row => row.kind === 'COMMUNITY' && row.id === id);
      if (!row || Number(deferred.has(id)) + Number(unassigned.has(id)) + Number(roots.has(id)) !== 1 ||
          (owners.has(id) && !roots.has(id)) || (unassigned.has(id) && row.links.length))
        throw new Error('Review must identify one pending community and a single decision.');
    }
    const plans = rows.map(({ links, id, kind, identityId, leader }) => {
      const root = roots.get(id);
      if (root && (links.some(l => l.root) || !links.some(l => l.profileId === root)))
        throw new Error('Select an existing subgroup profile for a community missing its root.');
      const reviewed = root ? links.map(l => ({ ...l, root: l.profileId === root })) : links;
      return { id, kind, identityId, links, deferred: deferred.has(id), unassigned: unassigned.has(id),
        decision: links.some(l => !l.botId) ? { issue: 'Unknown sender' } : reviewUnit(reviewed, crews, leader, owners.get(id)) };
    });
    const accounts = bots.map(bot => ({ botId: bot.id, units: bot.units.map(u => u.id), routes: bot.routes,
      profiles: [...new Set(bot.routes.filter(r => r.surface !== 'public_pm').map(r => r.profileId))] }));
    const report = { crews, plans, accounts,
      assignments: await tx.operationalAssignment.findMany({ where: { active: true } }),
      chatLinks: groups.flatMap(g => g.chatProfiles.map(p => ({ id: p.id, groupId: g.id, profileId: p.botProfileId, chatId: g.chatId }))),
      personal, overrides: await tx.botAssignmentOverride.findMany(),
      active,
      legacy: await tx.botProfile.findMany({ where: ready ? { ownership: null } : {}, select: { id: true, kind: true } }),
      crewRules: await tx.crewProfileRule.findMany(), sharedItems: await tx.pluginCrewItem.groupBy({ by: ['crewId','pluginId','sourceUnitId'], _count: true }) };
    if (!apply) return report;
    if (plans.some(p => !p.deferred && !p.unassigned && 'issue' in p.decision && (p.kind === 'COMMUNITY' || p.links.length)) ||
        accounts.some(a => a.units.length > 1 || a.profiles.length > 1) || report.crewRules.length)
      throw new Error('Review unresolved roots, responsibilities, routes or crew rules before activation.');
    const inactiveChats = pending.filter(u => unassigned.has(u.id)).flatMap(u => u.chats.map(c => c.chatId));
    const inactiveAssignments = report.assignments.filter(row => inactiveChats.includes(row.targetId) && ['community','group'].includes(row.targetKind));
    if (inactiveAssignments.length || plans.some(p => !p.deferred && !('issue' in p.decision)) ||
      accounts.some(a => !report.active.some(o => a.units.includes(o.unitId)))) {
      await tx.botSetting.create({ data: {
        key: 'unit-authority.recovery.' + randomUUID(),
        description: 'Pre-activation relationships and backup reference',
        valueJson: JSON.parse(JSON.stringify({ backupReceipt: review.backupReceipt, ...report }))
      } });
    }
    if (inactiveAssignments.length) await tx.operationalAssignment.updateMany({
      where: { id: { in: inactiveAssignments.map(r => r.id) } }, data: { active: false, revision: { increment: 1 } }
    });
    for (const { id, kind, identityId, decision, deferred } of plans) {
      if (deferred || 'issue' in decision) continue;
      if (kind === 'PERSONAL') {
        const identity = await tx.waIdentity.findUniqueOrThrow({ where: { id: identityId! } });
        await tx.unit.upsert({ where: { id }, create: { id, ownerIdentityId: identity.id, name: identity.displayName || 'Personal', kind }, update: {} });
      }
      await activate(tx, id, decision.party, decision);
    }
    for (const account of accounts) {
      const bot = bots.find(b => b.id === account.botId)!;
      const unitId = account.units[0] ?? (await tx.unit.create({ data: { kind: 'BOT', ownerBotId: bot.id, name: bot.name, whatsAppAccountId: bot.whatsAppAccountId } })).id;
      if (await tx.unitAuthority.findUnique({ where: { unitId } })) continue;
      const primary = account.profiles[0];
      await activate(tx, unitId, { soloBotId: bot.id }, primary ? { primary, copies: [{ id: primary, inactive: false, specialists: [] }] } : undefined);
      const self = account.routes.find(r => r.surface === 'self');
      if (self) await tx.botRoute.update({ where: { botId_surface: { botId: bot.id, surface: 'self' } }, data: { ordinarySelfPlugins: self.ordinarySelfPlugins } });
      await tx.botRoute.deleteMany({ where: { botId: bot.id, surface: 'public_pm' } });
    }
    return report;
  }, { isolationLevel: 'Serializable', timeout: 60000 });
}
