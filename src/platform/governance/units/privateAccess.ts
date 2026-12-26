import type { PrismaClient } from '@prisma/client';
import { CREWS_SETTING_KEY, crewRoleOf, readCrews } from '../crews/crewRegistry';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { PrivateContextResolver, type PrivateContext } from './privateContextResolver';
import { UnitResolver } from './unitResolver';

type Db = PrismaClient;

export interface CrewPersonBot {
  bindingId: string;
  name: string;
  standing: 'employer' | 'worker' | 'solo';
  /** This bot does nothing in the person's private chat. */
  standsAside: boolean;
  /** Profiles given to the person directly (not through a group or community). */
  privateProfiles: Array<{ id: string; name: string; origin: string }>;
  /** Every profile the bot uses with the person: from their groups and communities, and the private-only ones. */
  contexts: PrivateContext[];
  /**
   * Plugins two or more of those profiles turn on: the plugin's own claim decides first, then the person's remembered
   * answer (`choice`, while it lasts), else the bot asks them once.
   */
  overlaps: Array<{ pluginId: string; contexts: string[]; choice: { label: string; expiresAt: string } | null }>;
}

export interface CrewPersonOverview {
  chatId: string;
  identityId: string | null;

  crewId: string | null;
  bots: CrewPersonBot[];
}

/** The person behind a private chat id (their phone number or @lid, or an alias of either), from stored identities only. */
async function identityForChat(db: Db, chatId: string): Promise<string | null> {
  return (await new IdentityAddressService(db).findByWid(chatId))?.id ?? null;
}

async function membersOf(db: Pick<Db, 'crewRoster' | 'botSetting'>, bindingId: string) {
  const membership = crewRoleOf(await readCrews(db), bindingId);
  const crew = membership?.crew;
  return {
    crewId: crew?.id ?? null,
    members: crew
      ? [{ bindingId: crew.employerBindingId, standing: 'employer' as const }, ...crew.workers.map((worker) => ({ bindingId: worker.bindingId, standing: 'worker' as const }))]
      : [{ bindingId, standing: 'solo' as const }]
  };
}

/**
 * Bot Profiles v2, the console's crew view of one person: for every bot of the selected bot's crew, the profiles it
 * uses in their private chat and where each comes from.
 */
export async function crewPersonOverview(db: Db, input: { bindingId: string; chatId: string }): Promise<CrewPersonOverview> {
  const identityId = await identityForChat(db, input.chatId);
  const { crewId, members } = await membersOf(db, input.bindingId);

  const bindings = await db.runtimeBinding.findMany({ where: { id: { in: members.map((member) => member.bindingId) } },
    select: { id: true, displayName: true, account: { select: { displayName: true, bot: { select: { name: true } } } } } });
  const nameOf = new Map(bindings.map((binding) => [binding.id, binding.account?.bot?.name ?? binding.account?.displayName ?? binding.displayName ?? binding.id]));
  const rows = identityId ? await db.personalAccess.findMany({
    where: { identityId, runtimeBindingId: { in: members.map((member) => member.bindingId) } },
    select: { runtimeBindingId: true, botProfileId: true, botProfile: { select: { name: true } } },
    orderBy: { createdAt: 'asc' }
  }) : [];
  const choices = identityId ? await db.privateContextChoice.findMany({
    where: { identityId, runtimeBindingId: { in: members.map((member) => member.bindingId) }, expiresAt: { gt: new Date() } },
    select: { runtimeBindingId: true, pluginId: true, unitId: true, botProfileId: true, expiresAt: true }
  }) : [];
  const bots: CrewPersonBot[] = [];
  for (const member of members) {
    const own = rows.filter((row) => row.runtimeBindingId === member.bindingId);
    const contexts = identityId
      ? await new PrivateContextResolver(db, member.bindingId, new UnitResolver(db, member.bindingId)).contextsFor(identityId)
      : [];
    const instances = contexts.length ? await db.pluginInstance.findMany({
      where: { botProfileId: { in: [...new Set(contexts.map((context) => context.botProfileId))] }, enabled: true },
      select: { pluginId: true, botProfileId: true }
    }) : [];
    const overlaps: CrewPersonBot['overlaps'] = [];
    for (const pluginId of [...new Set(instances.map((row) => row.pluginId))].sort()) {
      const enabling = contexts.filter((context) => instances.some((row) => row.pluginId === pluginId && row.botProfileId === context.botProfileId));
      if (enabling.length < 2) continue;
      const remembered = choices.find((choice) => choice.runtimeBindingId === member.bindingId && choice.pluginId === pluginId);
      const chosen = remembered ? enabling.find((context) => context.botProfileId === remembered.botProfileId
        && (remembered.unitId ? context.unitId === remembered.unitId : context.source === 'PRIVATE')) : undefined;
      overlaps.push({ pluginId, contexts: enabling.map((context) => context.label),
        choice: chosen && remembered ? { label: chosen.label, expiresAt: remembered.expiresAt.toISOString() } : null });
    }
    bots.push({
      bindingId: member.bindingId, name: nameOf.get(member.bindingId) ?? member.bindingId, standing: member.standing,
      standsAside: own.some((row) => row.botProfileId === null),
      privateProfiles: own.flatMap((row) => row.botProfileId ? [{ id: row.botProfileId, name: row.botProfile?.name ?? row.botProfileId, origin: 'PERSONAL' }] : []),
      contexts,
      overlaps
    });
  }
  return { chatId: input.chatId, identityId, crewId, bots };
}

export type PersonProfileChange =
  | { kind: 'forget-choices' }
  | { kind: 'stand-aside' }
  | { kind: 'resume' };

/** Exclusions override every personal unit, including future assignments. */
export async function changePrivateAccess(db: Db, input: { bindingId: string; chatId: string; change: PersonProfileChange; actor: string }): Promise<{ ok: true }> {
  const identityId = await identityForChat(db, input.chatId);
  if (!identityId) throw new Error('This chat is not with a known person yet.');
  const where = { runtimeBindingId: input.bindingId, identityId };
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    const { kind } = input.change;
    if (kind === 'forget-choices') await tx.privateContextChoice.deleteMany({ where });
    else {
      if (kind === 'stand-aside') await tx.privateExclusion.createMany({ data: [where], skipDuplicates: true });
      else if (kind === 'resume') await tx.privateExclusion.deleteMany({ where });
      else throw new Error('Unknown private access change.');
      await tx.bot.updateMany({ where: { account: { runtimeBinding: { id: input.bindingId } } }, data: { revision: { increment: 1 } } });
    }
    await tx.auditLog.create({ data: { action: `person.access.${kind}`, targetJson: where, metadataJson: { actor: input.actor } } });
    return { ok: true as const };
  });
}
