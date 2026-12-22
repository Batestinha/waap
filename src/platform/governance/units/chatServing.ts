import { chatPool } from './authority';
import { EnrollmentStatus, UnitKind, WhatsAppGroupDeparture, type PrismaClient } from '@prisma/client';
import { crewRoleOf, readCrews } from '../crews/crewRegistry';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { crewChatOverview } from './crewChatProfiles';
import { crewPersonOverview } from './crewPersonProfiles';
import { dismantledChats } from './chatDepartures';
import { canaryFixtureChats, chatFixtureStatus, readChatFixtureMarks } from './chatFixtures';
import type { ChatServing, ServingCrew, ServingMember, ServingProfile } from '../../operatorConsole/chatServingContract';

type Db = PrismaClient;

const LANGUAGE_SOURCE = { GROUP: 'chat', IDENTITY: 'person', PROFILE: 'profile', GLOBAL: 'account' } as const;

/**
 * The language preference a bot has stored for this chat, in the order its runtime reads them (group or person, then
 * the profile, then the account). Read only: it does not check that the language pack is still installed.
 */
async function storedLanguage(db: Db, input: { bindingId: string; group: boolean; chatId: string; identityId: string | null; profileId: string | null }) {
  const binding = await db.runtimeBinding.findUnique({ where: { id: input.bindingId }, select: { whatsAppAccountId: true } });
  if (!binding) return undefined;
  const profileAccount = input.profileId
    ? (await db.botProfile.findUnique({ where: { id: input.profileId }, select: { whatsAppAccountId: true } }))?.whatsAppAccountId ?? binding.whatsAppAccountId
    : null;
  const candidates: Array<{ account: string; kind: keyof typeof LANGUAGE_SOURCE; subjectId: string }> = [
    ...(input.group ? [{ account: binding.whatsAppAccountId, kind: 'GROUP' as const, subjectId: input.chatId }]
      : input.identityId ? [{ account: binding.whatsAppAccountId, kind: 'IDENTITY' as const, subjectId: input.identityId }] : []),
    ...(input.profileId && profileAccount ? [{ account: profileAccount, kind: 'PROFILE' as const, subjectId: input.profileId }] : []),
    { account: binding.whatsAppAccountId, kind: 'GLOBAL', subjectId: 'global' }
  ];
  for (const candidate of candidates) {
    const row = await db.localePreference.findUnique({ where: { whatsAppAccountId_subjectKind_subjectId: {
      whatsAppAccountId: candidate.account, subjectKind: candidate.kind, subjectId: candidate.subjectId } }, select: { locale: true } });
    if (row) return { code: row.locale, source: LANGUAGE_SOURCE[candidate.kind] };
  }
  return undefined;
}

/** Crews (and solo bots) of the given bindings: one representative binding per crew, the page's own first. */
function crewKeys(document: Awaited<ReturnType<typeof readCrews>>, bindingIds: string[]) {
  const keys = new Map<string, string>();
  for (const bindingId of bindingIds) {
    const crew = crewRoleOf(document, bindingId)?.crew;
    const key = crew?.id ?? bindingId;
    if (!keys.has(key)) keys.set(key, crew?.employerBindingId ?? bindingId);
  }
  return keys;
}

/**
 * `chat.serving` (USER 12-11): every crew and solo bot with a member in the chat, the members nested under it, and what
 * each uses there. Settings shows it read only; editing lives in the Roster and on the Bot Profiles page.
 */
export async function chatServing(db: Db, input: { chatId: string; bindingId?: string | undefined }): Promise<ChatServing> {
  const group = input.chatId.endsWith('@g.us');
  const document = await readCrews(db);
  const bindings = await db.runtimeBinding.findMany({ select: { id: true, displayName: true, account: { select: { displayName: true } } } });
  const nameOf = new Map(bindings.map((binding) => [binding.id, binding.account?.displayName ?? binding.displayName ?? binding.id]));
  const crewName = (key: string, solo: boolean) => {
    if (solo) return nameOf.get(key) ?? key;
    const crew = document.crews.find((candidate) => candidate.id === key);
    if (crew?.name) return crew.name;
    const names = crew ? [crew.employerBindingId, ...crew.workers.map((worker) => worker.bindingId)].map((id) => nameOf.get(id) ?? id) : [key];
    return names.length > 3 ? `${names[0]} + ${names.length - 1} others` : names.join(' + ');
  };

  if (group) {
    const [rows, unitChat, dismantles] = await Promise.all([
      db.groupRegistry.findMany({ where: { chatId: input.chatId, enrollmentStatus: { in: [EnrollmentStatus.ENROLLED, EnrollmentStatus.LEFT] } },
        select: { runtimeBindingId: true, enrollmentStatus: true, whatsAppDeparture: true } }),
      db.unitChat.findUnique({ where: { chatId: input.chatId }, select: { origin: true, unit: { select: { id: true, kind: true, name: true, rootChatId: true } } } }),
      dismantledChats(db, [input.chatId])
    ]);
    const dismantle = dismantles.get(input.chatId);
    const present = [...new Set([...(input.bindingId ? [input.bindingId] : []), ...rows.map((row) => row.runtimeBindingId)])];
    const crews: ServingCrew[] = [];
    const pool = await chatPool(db, input.chatId);
    const anchorId = pool?.members[0]?.bindingId;
    const parties = pool && anchorId ? new Map([[pool.owner.crewId ?? anchorId, anchorId]]) : crewKeys(document, present);
    for (const [key, anchor] of parties) {
      const overview = await crewChatOverview(db, { bindingId: anchor, chatId: input.chatId });
      const members: ServingMember[] = [];
      for (const bot of overview.bots) {
        const row = rows.find((candidate) => candidate.runtimeBindingId === bot.bindingId);
        const departure = dismantle?.bindingId === bot.bindingId ? 'dismantled' as const : row?.enrollmentStatus !== EnrollmentStatus.LEFT ? undefined
          : row.whatsAppDeparture === WhatsAppGroupDeparture.REMOVED ? 'removed' as const : 'left' as const;
        const profiles: ServingProfile[] = bot.profile ? [{ id: bot.profile.id, name: bot.profile.name,
          source: bot.profile.derived || !bot.profile.direct ? 'community' : 'direct', ...(bot.profile.derived && overview.unit ? { via: overview.unit.name } : {}) }] : [];
        const language = await storedLanguage(db, { bindingId: bot.bindingId, group: true, chatId: input.chatId, identityId: null, profileId: bot.profile?.id ?? null });
        members.push({ bindingId: bot.bindingId, name: bot.name, standing: bot.standing,
          present: !dismantle && bot.enrollmentStatus === EnrollmentStatus.ENROLLED, ...(departure ? { departure } : {}),
          acts: bot.acts && !dismantle, standsAside: bot.standsAside, profiles, ...(language ? { language } : {}) });
      }
      crews.push({ key, crewId: overview.crewId, name: crewName(key, !overview.crewId), solo: !overview.crewId, members });
    }
    const root = unitChat && String(unitChat.unit.kind) === UnitKind.COMMUNITY ? unitChat.unit.rootChatId : null;
    const [marks, canary] = await Promise.all([readChatFixtureMarks(db, [input.chatId, ...(root ? [root] : [])]), canaryFixtureChats(db)]);
    return {
      chatId: input.chatId,
      kind: root === input.chatId ? 'community' : 'group',
      ...(unitChat ? { unit: { id: unitChat.unit.id, kind: String(unitChat.unit.kind) as 'COMMUNITY' | 'GROUP', name: unitChat.unit.name,
        origin: String(unitChat.origin), rootChatId: unitChat.unit.rootChatId } } : {}),
      fixture: chatFixtureStatus(input.chatId, { marks, rootChatId: root, canary }),
      crews
    };
  }

  // A person: the bots that have a private chat with them or a private profile row, and the page's own crew.
  const identity = await new IdentityAddressService(db).findByWid(input.chatId);
  const addresses = identity ? [identity.wid, ...((await db.waIdentity.findUnique({ where: { id: identity.id },
    select: { aliases: { select: { wid: true } } } }))?.aliases ?? []).map((alias) => alias.wid)] : [input.chatId];
  const [chats, privateRows] = await Promise.all([
    db.waChat.findMany({ where: { chatId: { in: addresses }, context: 'PRIVATE' }, select: { runtimeBindingId: true } }),
    identity ? db.privateChatProfile.findMany({ where: { identityId: identity.id }, select: { runtimeBindingId: true } }) : []
  ]);
  const withChat = new Set(chats.map((row) => row.runtimeBindingId));
  const involved = [...new Set([...(input.bindingId ? [input.bindingId] : []), ...withChat, ...privateRows.map((row) => row.runtimeBindingId)])];
  const crews: ServingCrew[] = [];
  for (const [key, anchor] of crewKeys(document, involved)) {
    const overview = await crewPersonOverview(db, { bindingId: anchor, chatId: input.chatId });
    const profileIds = [...new Set(overview.bots.flatMap((bot) => bot.contexts.map((context) => context.botProfileId)))];
    const profileNames = new Map((profileIds.length ? await db.botProfile.findMany({ where: { id: { in: profileIds } }, select: { id: true, name: true } }) : [])
      .map((profile) => [profile.id, profile.name]));
    const members: ServingMember[] = [];
    for (const bot of overview.bots) {
      const profiles: ServingProfile[] = bot.contexts.map((context) => ({
        id: context.botProfileId, name: profileNames.get(context.botProfileId) ?? context.label,
        source: context.source === 'PRIVATE' ? 'private' : context.source === 'COMMUNITY' ? 'community' : 'group',
        ...(context.source === 'PRIVATE' ? {} : { via: context.source === 'COMMUNITY' ? context.label.split(' · ')[0] ?? context.label : context.label })
      }));
      const language = await storedLanguage(db, { bindingId: bot.bindingId, group: false, chatId: input.chatId,
        identityId: overview.identityId, profileId: bot.contexts[0]?.botProfileId ?? null });
      members.push({ bindingId: bot.bindingId, name: bot.name, standing: bot.standing, present: withChat.has(bot.bindingId),
        acts: !bot.standsAside && profiles.length > 0, standsAside: bot.standsAside, profiles,
        choices: bot.overlaps.flatMap((overlap) => overlap.choice ? [{ pluginId: overlap.pluginId, label: overlap.choice.label, expiresAt: overlap.choice.expiresAt }] : []),
        ...(language ? { language } : {}) });
    }
    crews.push({ key, crewId: overview.crewId, name: crewName(key, !overview.crewId), solo: !overview.crewId, members });
  }
  return { chatId: input.chatId, kind: 'person', identityId: identity?.id ?? null,
    fixture: { fixture: false, reason: null, source: null }, crews };
}
