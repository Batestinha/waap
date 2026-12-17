import type { Prisma, PrismaClient } from '@prisma/client';
import { copyProfileIn } from '../../bots/botService';
import { CREWS_SETTING_KEY, readCrews } from '../crews/crewRegistry';
import { projectUnit, syncMemberships } from './authority';

type Link = { botId: string; profileId: string; root: boolean };
type Party = { crewId: string } | { soloBotId: string };
export function reviewUnit(links: Link[], crews: { id: string; bots: string[] }[], leader?: string) {
  const roots = links.filter(l => l.root);
  if (!roots.length) return { issue: 'Missing root profile' } as const;
  const bots = [...new Set(links.map(l => l.botId))];
  const possible = crews.filter(c => bots.every(id => c.bots.includes(id)));
  let party: Party;
  if (bots.length === 1 && !possible.length) party = { soloBotId: bots[0]! };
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
  await projectUnit(tx, unitId);
}

// Preview and apply run the same analysis. Originals are retained outside the active profile namespace.
export async function migrateUnits(db: PrismaClient, apply = false) {
  return db.$transaction(async tx => {
    if (apply) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    else await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const document = await readCrews(tx);
    const bots = await tx.bot.findMany({ include: { routes: true, units: { where: { kind: 'ACCOUNT' } },
      account: { select: { runtimeBinding: { select: { id: true } } } } } });
    const byBinding = new Map(bots.map(b => [b.account.runtimeBinding?.id, b.id]));
    const crews = document.crews.map(c => ({ id: c.id, shared: !!c.sharedData,
      bots: [c.employerBindingId, ...c.workers.map(w => w.bindingId)].map(id => {
        const bot = byBinding.get(id);
        if (!bot) throw new Error('Review missing crew member.');
        return bot;
      }) }));
    const pending = await tx.unit.findMany({ where: { authority: null, kind: { in: ['GROUP','COMMUNITY'] } }, include: { chats: true } });
    const groups = await tx.groupRegistry.findMany({ where: { enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null,
      chatId: { in: pending.flatMap(u => u.chats.map(c => c.chatId)) } }, include: { chatProfiles: true } });
    const personal = await tx.privateChatProfile.findMany({ where: { botProfileId: { not: null } } });
    const rows = pending.map(u => {
      const chats = new Set(u.chats.map(c => c.chatId));
      const links = groups.filter(g => chats.has(g.chatId)).flatMap(g => g.chatProfiles.map(p => ({
        botId: byBinding.get(g.runtimeBindingId) ?? '', profileId: p.botProfileId,
        root: g.chatId === u.rootChatId || (u.kind === 'GROUP' && chats.size === 1)
      })));
      return { id: u.id, kind: u.kind, links, leader: bots.find(b => b.whatsAppAccountId === u.whatsAppAccountId)?.id };
    });
    for (const identityId of new Set(personal.map(p => p.identityId))) {
      const id = 'direct:person:' + identityId;
      if (await tx.unitAuthority.findUnique({ where: { unitId: id } })) continue;
      rows.push({ id, kind: 'PERSONAL', leader: undefined, links: personal.filter(p => p.identityId === identityId).map(p => ({
        botId: byBinding.get(p.runtimeBindingId) ?? '', profileId: p.botProfileId!, root: true
      })) });
    }
    const plans = rows.map(({ links, id, kind, leader }) => ({ id, kind, links,
      decision: links.some(l => !l.botId) ? { issue: 'Unknown sender' } : reviewUnit(links, crews, leader) }));
    const accounts = bots.map(bot => ({ botId: bot.id, units: bot.units.map(u => u.id), routes: bot.routes,
      profiles: [...new Set(bot.routes.filter(r => r.surface !== 'public_pm').map(r => r.profileId))] }));
    const report = { crews, plans, accounts, legacy: await tx.botProfile.findMany({ where: { ownership: null }, select: { id: true, kind: true } }),
      crewRules: await tx.crewProfileRule.findMany(), sharedItems: await tx.pluginCrewItem.groupBy({ by: ['crewId','pluginId'], _count: true }) };
    if (!apply) return report;
    if (plans.some(p => 'issue' in p.decision && (p.kind === 'COMMUNITY' || p.links.length)) ||
        accounts.some(a => a.units.length > 1 || a.profiles.length > 1) || report.crewRules.length)
      throw new Error('Review unresolved roots, responsibilities, routes or crew rules before activation.');
    await syncMemberships(tx, document);
    for (const { id, kind, decision } of plans) {
      if ('issue' in decision) continue;
      if (kind === 'PERSONAL') {
        const identity = await tx.waIdentity.findUniqueOrThrow({ where: { id: id.slice('direct:person:'.length) } });
        await tx.unit.upsert({ where: { id }, create: { id, name: identity.displayName || 'Personal', kind }, update: {} });
      }
      await activate(tx, id, decision.party, decision);
    }
    for (const account of accounts) {
      const bot = bots.find(b => b.id === account.botId)!;
      const unitId = account.units[0] ?? (await tx.unit.create({ data: { kind: 'ACCOUNT', ownerBotId: bot.id, name: bot.name, whatsAppAccountId: bot.whatsAppAccountId } })).id;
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
