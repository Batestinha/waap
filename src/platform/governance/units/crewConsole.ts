import { Prisma, EnrollmentStatus, KnownAccessSourceKind, UnitKind, WhatsAppGroupDeparture, type PrismaClient } from '@prisma/client';
import { readCrews, type CrewDistribution } from '../crews/crewRegistry';
import { dismantledChats, type ChatDismantle } from './chatDepartures';
import { canaryFixtureChats, chatFixtureStatus, readChatFixtureMarks, type ChatFixtureStatus } from './chatFixtures';
import type { PrivateContextSource } from './privateContextResolver';

type Db = Pick<PrismaClient, 'botSetting' | 'runtimeBinding' | 'groupRegistry' | 'unitChat' | 'unit' | 'identityAccessRecord'
  | 'privateChatProfile' | 'privateContextChoice' | 'botProfile' | 'waIdentity' | 'pluginInstance' | 'roleAssignment'
  | 'auditLog' | 'dismantledChat' | 'groupCommunityMetadata' | 'whatsAppAccountContact' | '$queryRaw'>;

const MEMBER_SOURCES = [KnownAccessSourceKind.MANAGED_GROUP_MEMBER, KnownAccessSourceKind.MANAGED_GROUP_ADMIN];

export interface ConsoleCrewBot { bindingId: string; name: string; standing: 'employer' | 'worker' | 'solo' }

/** What one crew bot does in one group. */
export interface ConsoleChatCell {
  /** The bot is enrolled in the group. */
  present: boolean;
  standsAside: boolean;
  /** The profile it uses; `follows` when Community Governor gave it (no direct choice). */
  profile: { id: string; name: string; follows: boolean } | null;
  acts: boolean;
  /** 12-10: how a bot that was here is gone: it left, was removed, or dismantled the group first. */
  departure: 'left' | 'removed' | 'dismantled' | null;
}

export interface ConsoleChat {
  chatId: string;
  displayName: string;
  /** How the chat belongs to its unit: ROOT, GOVERNOR_DERIVED, GOVERNOR_ADOPTED, DIRECT; null without a unit. */
  origin: string | null;
  members: number;
  cells: Record<string, ConsoleChatCell>;
  /** Set for this chat only; otherwise the crew's. */
  distribution: CrewDistribution | null;
  /** 12-10: no crew bot is in it any more (each left, was removed, or dismantled it). */
  former: boolean;
  /** The recorded dismantle, when a bot dismantled the group. */
  dismantled: { at: string; bindingId: string | null; via: ChatDismantle['via'] } | null;
  /** 12-10, the WABP fixture flag: a test group or production. */
  fixture: ChatFixtureStatus;
}

export interface ConsoleUnit {
  id: string | null;
  kind: 'COMMUNITY' | 'GROUP' | null;
  name: string;
  rootChatId: string | null;
  members: number;
  chats: ConsoleChat[];
  /** Distinct profiles each crew bot uses across the unit's chats. */
  profilesPerBot: Record<string, number>;
  /** 12-10: the main group's fixture flag (its chats follow it unless marked themselves). */
  fixture: boolean;
}

export interface ConsoleContext { source: PrivateContextSource; label: string; botProfileId: string; unitId: string }

export interface ConsolePerson {
  identityId: string;
  savedBy: string[];
  privateInboundTo: string[];
  /** The private chat to open (their WhatsApp id). */
  chatId: string;
  /** Their other WhatsApp ids (a phone number and an @lid), so archived chats under either match them. */
  aliases: string[];
  name: string;
  /** The communities and groups they are in, by name. */
  units: string[];
  cells: Record<string, { standsAside: boolean; contexts: ConsoleContext[] }>;
  /** A bot asked them "which one?" and the answer is still remembered. */
  asked: boolean;
}

export interface CrewChats {
  crewId: string;

  distribution: CrewDistribution;
  bots: ConsoleCrewBot[];
  communities: ConsoleUnit[];
  /** Standalone groups: one row per chat of the crew's GROUP units, then chats without a unit. */
  groups: ConsoleChat[];
  people: { total: number; rows: ConsolePerson[] };
}

async function crewMembers(db: Pick<Db, 'botSetting' | 'runtimeBinding'>, crewId: string) {
  const document = await readCrews(db);
  const crew = document.crews.find((candidate) => candidate.id === crewId);
  // A bot outside every crew is a crew of one, addressed by its binding id.
  const members: Array<Omit<ConsoleCrewBot, 'name'>> = crew
    ? [{ bindingId: crew.employerBindingId, standing: 'employer' }, ...crew.workers.map((worker) => ({ bindingId: worker.bindingId, standing: 'worker' as const }))]
    : [{ bindingId: crewId, standing: 'solo' }];
  const bindings = await db.runtimeBinding.findMany({ where: { id: { in: members.map((member) => member.bindingId) } },
    select: { id: true, displayName: true, whatsAppAccountId: true, account: { select: { displayName: true } } } });
  if (!crew && !bindings.length) throw new Error('Unknown crew.');
  const nameOf = new Map(bindings.map((binding) => [binding.id, binding.account?.displayName ?? binding.displayName ?? binding.id]));
  return {
    crew: crew ?? null,
    bindings,
    bots: members.map((member) => ({ ...member, name: nameOf.get(member.bindingId) ?? member.bindingId }))
  };
}

type GroupRow = { runtimeBindingId: string; chatId: string; displayName: string | null; enrollmentStatus: EnrollmentStatus; standsAside: boolean;
  whatsAppDeparture: WhatsAppGroupDeparture | null;
  chatProfiles: Array<{ botProfileId: string; directlyAttached: boolean; botProfile: { name: string } }> };

const GROUP_ROW_SELECT = { runtimeBindingId: true, chatId: true, displayName: true, enrollmentStatus: true, standsAside: true, whatsAppDeparture: true,
  chatProfiles: { select: { botProfileId: true, directlyAttached: true, botProfile: { select: { name: true } } }, orderBy: { id: 'asc' as const } } };

function cellFor(group: GroupRow | undefined, dismantle?: ChatDismantle | undefined): ConsoleChatCell {
  if (!group) return { present: false, standsAside: false, profile: null, acts: false, departure: null };
  const link = [...group.chatProfiles].sort((a, b) => Number(b.directlyAttached) - Number(a.directlyAttached))[0];
  const present = !dismantle && group.enrollmentStatus === EnrollmentStatus.ENROLLED;
  const gone = group.enrollmentStatus === EnrollmentStatus.LEFT;
  return {
    present,
    standsAside: group.standsAside,
    profile: link ? { id: link.botProfileId, name: link.botProfile.name, follows: !link.directlyAttached } : null,
    acts: present && !group.standsAside && Boolean(link),
    departure: dismantle?.bindingId === group.runtimeBindingId ? 'dismantled' : !gone ? null
        : group.whatsAppDeparture === WhatsAppGroupDeparture.REMOVED ? 'removed' : 'left'
  };
}

/** The fixture flags and dismantles of the given chats; `communityRoot` gives a chat's community main group, if any. */
async function chatFacts(db: Db, chatIds: string[], communityRoot: Map<string, string | null>, ids: string[]) {
  // A chat outside any community unit still follows the community WhatsApp links it to.
  const unlinked = chatIds.filter((chatId) => !communityRoot.get(chatId));
  const links = unlinked.length ? await db.groupCommunityMetadata.findMany({
    where: { linkedParentChatId: { not: null }, group: { chatId: { in: unlinked }, runtimeBindingId: { in: ids } } },
    select: { linkedParentChatId: true, group: { select: { chatId: true } } }
  }) : [];
  const roots = new Map(communityRoot);
  for (const link of links) if (!roots.get(link.group.chatId)) roots.set(link.group.chatId, link.linkedParentChatId);
  const rootIds = [...new Set([...roots.values()].flatMap((root) => root ? [root] : []))];
  const [marks, canary, dismantles] = await Promise.all([
    readChatFixtureMarks(db, [...chatIds, ...rootIds]), canaryFixtureChats(db), dismantledChats(db, chatIds)
  ]);
  return {
    fixtureOf: (chatId: string) => chatFixtureStatus(chatId, { marks, rootChatId: roots.get(chatId) ?? null, canary }),
    dismantleOf: (chatId: string) => dismantles.get(chatId)
  };
}

function consoleChat(input: { chatId: string; origin: string | null; members: number; copies: GroupRow[]; ids: string[];
  distribution: CrewDistribution | null; dismantle: ChatDismantle | undefined; fixture: ChatFixtureStatus }): ConsoleChat {
  const cells = Object.fromEntries(input.ids.map((bindingId) => [bindingId,
    cellFor(input.copies.find((copy) => copy.runtimeBindingId === bindingId), input.dismantle)]));
  return {
    chatId: input.chatId,
    displayName: input.copies.find((group) => group.displayName)?.displayName ?? input.chatId,
    origin: input.origin,
    members: input.members,
    cells,
    distribution: input.distribution,
    former: Boolean(input.dismantle) || (!Object.values(cells).some((cell) => cell.present) && Object.values(cells).some((cell) => cell.departure !== null)),
    dismantled: input.dismantle ? { at: input.dismantle.at.toISOString(), bindingId: input.dismantle.bindingId, via: input.dismantle.via } : null,
    fixture: input.fixture
  };
}

/**
 * The private contexts of (bot, person), as the bots' PrivateContextResolver computes them, from rows loaded in bulk:
 * the profile of each ungoverned group they're in, every profile of each community they belong to, and private-only ones.
 */
export function contextsFromRows(input: {
  identityId: string;
  /** The bot's private rows for the person; a null profile means the bot doesn't act in their private chat. */
  privateRows: Array<{ botProfileId: string | null }>;
  /** Groups the person is in with this bot, by chat id → the group's name. */
  memberChats: Map<string, string | null>;
  /** Chats this bot acts in. */
  acting: Array<{ chatId: string; botProfileId: string; unitId: string | null }>;
  units: Map<string, { kind: UnitKind | string; name: string }>;
  profileNames: Map<string, string>;
}): ConsoleContext[] | null {
  if (input.privateRows.some((row) => row.botProfileId === null)) return null;
  const found = new Map<string, ConsoleContext & { order: number }>();
  for (const chat of input.acting) {
    if (!chat.unitId || !input.memberChats.has(chat.chatId)) continue;
    const unit = input.units.get(chat.unitId);
    if (!unit) continue;
    if (String(unit.kind) === UnitKind.COMMUNITY) {
      for (const communityChat of input.acting.filter((candidate) => candidate.unitId === chat.unitId)) {
        const key = `COMMUNITY:${chat.unitId}:${communityChat.botProfileId}`;
        if (!found.has(key)) found.set(key, { order: 0, source: 'COMMUNITY', unitId: chat.unitId, botProfileId: communityChat.botProfileId,
          label: `${unit.name} · ${input.profileNames.get(communityChat.botProfileId) ?? communityChat.botProfileId}` });
      }
    } else {
      const key = `GROUP:${chat.unitId}:${chat.botProfileId}`;
      if (!found.has(key)) found.set(key, { order: 1, source: 'GROUP', unitId: chat.unitId, botProfileId: chat.botProfileId,
        label: input.memberChats.get(chat.chatId) || unit.name });
    }
  }
  for (const row of input.privateRows) {
    if (!row.botProfileId) continue;
    const key = `PRIVATE:${row.botProfileId}`;
    if (!found.has(key)) found.set(key, { order: 2, source: 'PRIVATE', unitId: `direct:person:${input.identityId}`, botProfileId: row.botProfileId,
      label: input.profileNames.get(row.botProfileId) ?? row.botProfileId });
  }
  return [...found.values()].sort((left, right) => left.order - right.order || left.label.localeCompare(right.label))
    .map(({ order: _order, ...context }) => context);
}

/** A readable fallback for a person without a name: their number with the middle hidden. */
export function maskedWid(wid: string): string {
  const digits = wid.split('@')[0] ?? wid;
  if (!wid.endsWith('@s.whatsapp.net') && !wid.endsWith('@c.us')) return 'WhatsApp contact';
  return digits.length > 6 ? `+${digits.slice(0, 3)} ${'•'.repeat(Math.max(0, digits.length - 6))} ${digits.slice(-3)}` : `+${digits}`;
}

/**
 * Bot Profiles console, the crew's Chats page: its communities with their chats, its standalone groups and its people,
 * with what every crew bot uses in each.
 */
export async function crewChats(db: Db, input: { crewId: string; query?: string | undefined; peopleLimit?: number | undefined;
  directory?: boolean | undefined; savedBy?: string | undefined; inboundTo?: string | undefined; profileId?: string | undefined; profileSource?: 'direct' | 'inherited' | undefined }): Promise<CrewChats> {
  const { crew, bots, bindings } = await crewMembers(db, input.crewId);
  const ids = bots.map((bot) => bot.bindingId);

  // 12-10: the chats a crew bot is in, and those it was in and left (or dismantled first).
  const groups: GroupRow[] = await db.groupRegistry.findMany({
    where: { runtimeBindingId: { in: ids }, enrollmentStatus: { in: [EnrollmentStatus.ENROLLED, EnrollmentStatus.LEFT] } },
    select: GROUP_ROW_SELECT
  });
  const enrolled = groups.filter((group) => group.enrollmentStatus === EnrollmentStatus.ENROLLED);
  const chatIds = [...new Set(groups.map((group) => group.chatId))];
  const [unitChats, memberRows, privateRows, choices] = await Promise.all([
    chatIds.length ? db.unitChat.findMany({ where: { chatId: { in: chatIds } },
      select: { chatId: true, origin: true, unit: { select: { id: true, kind: true, name: true, rootChatId: true } } } }) : [],
    chatIds.length ? db.identityAccessRecord.findMany({
      where: { active: true, sourceKind: { in: MEMBER_SOURCES }, runtimeBindingId: { in: ids },
        group: { is: { chatId: { in: chatIds }, runtimeBindingId: { in: ids }, enrollmentStatus: EnrollmentStatus.ENROLLED } } },
      select: { identityId: true, runtimeBindingId: true, group: { select: { chatId: true, displayName: true, runtimeBindingId: true } } }
    }) : [],
    db.privateChatProfile.findMany({ where: { runtimeBindingId: { in: ids } },
      select: { runtimeBindingId: true, identityId: true, botProfileId: true }, orderBy: { createdAt: 'asc' } }),
    db.privateContextChoice.findMany({ where: { runtimeBindingId: { in: ids }, expiresAt: { gt: new Date() } }, select: { identityId: true } })
  ]);
  const unitOf = new Map(unitChats.map((row) => [row.chatId, row]));
  const distribution = crew?.distribution ?? 'crewOrder';
  const facts = await chatFacts(db, chatIds, new Map(unitChats.map((row) => [row.chatId,
    String(row.unit.kind) === UnitKind.COMMUNITY ? row.unit.rootChatId : null])), ids);

  const membersOf = new Map<string, Set<string>>();
  for (const row of memberRows) if (row.group) {
    const set = membersOf.get(row.group.chatId) ?? new Set<string>();
    set.add(row.identityId); membersOf.set(row.group.chatId, set);
  }
  const chatOf = (chatId: string): ConsoleChat => consoleChat({
    chatId, ids,
    origin: !facts.dismantleOf(chatId) && unitOf.get(chatId) ? String(unitOf.get(chatId)!.origin) : null,
    members: membersOf.get(chatId)?.size ?? 0,
    copies: groups.filter((group) => group.chatId === chatId),
    distribution: crew?.chatDistribution?.[chatId] ?? null,
    dismantle: facts.dismantleOf(chatId),
    fixture: facts.fixtureOf(chatId)
  });

  const byUnit = new Map<string, ConsoleUnit>();
  const loose: ConsoleChat[] = [];
  for (const chatId of chatIds) {
    const row = unitOf.get(chatId);
    if (!row || (facts.dismantleOf(chatId) && row.unit.rootChatId !== chatId)) { loose.push(chatOf(chatId)); continue; }
    const unit = byUnit.get(row.unit.id) ?? { id: row.unit.id, kind: String(row.unit.kind) as ConsoleUnit['kind'], name: row.unit.name,
      rootChatId: row.unit.rootChatId, members: 0, chats: [], profilesPerBot: {},
      fixture: facts.fixtureOf(row.unit.rootChatId ?? chatId).fixture };
    unit.chats.push(chatOf(chatId));
    byUnit.set(row.unit.id, unit);
  }
  for (const unit of byUnit.values()) {
    const people = new Set<string>();
    for (const chat of unit.chats) for (const identityId of membersOf.get(chat.chatId) ?? []) people.add(identityId);
    unit.members = people.size;
    unit.chats.sort((left, right) => Number(right.chatId === unit.rootChatId) - Number(left.chatId === unit.rootChatId)
      || left.displayName.localeCompare(right.displayName));
    unit.profilesPerBot = Object.fromEntries(ids.map((bindingId) => [bindingId,
      new Set(unit.chats.flatMap((chat) => chat.cells[bindingId]?.acts && chat.cells[bindingId]?.profile ? [chat.cells[bindingId]!.profile!.id] : [])).size]));
  }
  const byName = (left: { name?: string; displayName?: string }, right: { name?: string; displayName?: string }) =>
    (left.name ?? left.displayName ?? '').localeCompare(right.name ?? right.displayName ?? '');
  const communities = [...byUnit.values()].filter((unit) => unit.kind === UnitKind.COMMUNITY).sort(byName);
  const standalone = [...byUnit.values()].filter((unit) => unit.kind !== UnitKind.COMMUNITY).flatMap((unit) => unit.chats).sort(byName);

  // People: everyone in the crew's chats and everyone with a private-only row with a crew bot.
  const identityIds = [...new Set([...memberRows.map((row) => row.identityId), ...privateRows.map((row) => row.identityId)])];
  const accountIds = bindings.map(binding => binding.whatsAppAccountId);
  const [saved, inbound] = input.directory && ids.length ? await Promise.all([
    db.whatsAppAccountContact.findMany({ where: { whatsAppAccountId: { in: accountIds }, active: true },
      select: { whatsAppAccountId: true, wid: true, displayName: true } }),
    db.$queryRaw<Array<{ chatId: string; runtimeBindingId: string }>>`SELECT c."chatId", c."runtimeBindingId" FROM "WaChat" c
      WHERE c."runtimeBindingId" IN (${Prisma.join(ids)}) AND c."context" = 'PRIVATE'
      AND EXISTS (SELECT 1 FROM "WaMessage" m WHERE m."runtimeBindingId"=c."runtimeBindingId" AND m."chatId"=c."chatId"
          AND m."fromMe"=false AND m."archiveDisposition"='user_content')`
  ]) : [[], []];
  const addresses = [...new Set([...saved.map(row => row.wid), ...inbound.map(row => row.chatId)])];
  const identities = identityIds.length || addresses.length ? await db.waIdentity.findMany({ where: { OR: [
    { id: { in: identityIds } }, { wid: { in: addresses } }, { aliases: { some: { wid: { in: addresses } } } }
  ] }, select: { id: true, wid: true, displayName: true, aliases: { select: { wid: true } } } }) : [];
  const canonical = new Map(identities.flatMap(identity => [identity.wid, ...(identity.aliases ?? []).map(row => row.wid)].map(wid => [wid, identity.id] as const)));
  const byAddress = (wid: string) => canonical.get(wid) ?? `address:${wid}`;
  const accountBinding = new Map(bindings.map(binding => [binding.whatsAppAccountId, binding.id]));
  const savedBy = new Map<string, Set<string>>();
  const privateInboundTo = new Map<string, Set<string>>();
  const names = new Map<string, string>();
  const add = (map: Map<string, Set<string>>, id: string, value: string) => {
    const current = map.get(id) ?? new Set<string>(); current.add(value); map.set(id, current);
  };
  for (const contact of saved) {
    const id = byAddress(contact.wid);
    const binding = accountBinding.get(contact.whatsAppAccountId);
    if (binding) add(savedBy, id, binding);
    if (contact.displayName && !names.has(id)) names.set(id, contact.displayName);
  }
  for (const row of inbound) add(privateInboundTo, byAddress(row.chatId), row.runtimeBindingId);
  const all = [...identities, ...addresses.filter(wid => !canonical.has(wid)).map(wid => ({ id: byAddress(wid), wid, displayName: null, aliases: [] as Array<{ wid: string }> }))];
  const needle = input.query?.trim().toLocaleLowerCase() ?? '';
  const named = all.map(identity => ({ ...identity, name: names.get(identity.id) ?? (identity.displayName?.trim() || maskedWid(identity.wid)) }))
    .filter(identity => (!input.savedBy || savedBy.get(identity.id)?.has(input.savedBy))
      && (!input.inboundTo || privateInboundTo.get(identity.id)?.has(input.inboundTo))
      && (!needle || identity.name.toLocaleLowerCase().includes(needle) || identity.wid.includes(needle)))
    .sort((a, b) => a.name.localeCompare(b.name) || a.wid.localeCompare(b.wid));
  const limit = Math.max(1, Math.min(input.peopleLimit ?? 200, 20000));
  const acting = new Map(ids.map((bindingId) => [bindingId, enrolled.filter((group) => group.runtimeBindingId === bindingId && !group.standsAside)
    .flatMap((group) => {
      const link = [...group.chatProfiles].sort((a, b) => Number(b.directlyAttached) - Number(a.directlyAttached))[0];
      return link ? [{ chatId: group.chatId, botProfileId: link.botProfileId, unitId: unitOf.get(group.chatId)?.unit.id ?? null }] : [];
    })]));
  const units = new Map(unitChats.map((row) => [row.unit.id, { kind: row.unit.kind, name: row.unit.name }]));
  const profileIds = [...new Set([...groups.flatMap((group) => group.chatProfiles.map((link) => link.botProfileId)),
    ...privateRows.flatMap((row) => row.botProfileId ? [row.botProfileId] : [])])];
  const profileNames = new Map((profileIds.length ? await db.botProfile.findMany({ where: { id: { in: profileIds } }, select: { id: true, name: true } }) : [])
    .map((profile) => [profile.id, profile.name]));
  const asked = new Set(choices.map((choice) => choice.identityId));
  const rows: ConsolePerson[] = named.map((identity) => {
    const mine = memberRows.filter((row) => row.identityId === identity.id);
    const unitNames = [...new Set(mine.flatMap((row) => row.group ? [unitOf.get(row.group.chatId)?.unit.name ?? row.group.displayName ?? row.group.chatId] : []))].sort();
    return {
      identityId: identity.id,
      savedBy: [...(savedBy.get(identity.id) ?? [])],
      privateInboundTo: [...(privateInboundTo.get(identity.id) ?? [])],
      chatId: identity.wid,
      aliases: (identity.aliases ?? []).map(alias => alias.wid).filter(wid => wid !== identity.wid),
      name: identity.name,
      units: unitNames,
      asked: asked.has(identity.id),
      cells: Object.fromEntries(ids.map((bindingId) => {
        const contexts = contextsFromRows({
          identityId: identity.id,
          privateRows: privateRows.filter((row) => row.runtimeBindingId === bindingId && row.identityId === identity.id),
          // As the bots count it: groups of this bot the person is in through this bot's own records.
          memberChats: new Map(mine.filter((row) => row.runtimeBindingId === bindingId && row.group?.runtimeBindingId === bindingId)
            .map((row) => [row.group!.chatId, row.group!.displayName])),
          acting: acting.get(bindingId) ?? [], units, profileNames
        });
        return [bindingId, { standsAside: contexts === null, contexts: contexts ?? [] }];
      }))
    };
  });
  const filtered = input.profileId || input.profileSource ? rows.filter(row => Object.values(row.cells).some(cell => cell.contexts.some(context =>
    (!input.profileId || context.botProfileId === input.profileId) && (!input.profileSource || (context.source === 'PRIVATE') === (input.profileSource === 'direct'))))) : rows;
  return { crewId: input.crewId, distribution, bots, communities, groups: [...standalone, ...loose.sort(byName)],
    people: { total: filtered.length, rows: filtered.slice(0, limit) } };
}

export interface UnitDetail {
  /** fixture (12-10): the main group's WABP fixture flag. */
  unit: { id: string; kind: 'COMMUNITY' | 'GROUP'; name: string; rootChatId: string | null; fixture: boolean };

  bots: ConsoleCrewBot[];
  chats: ConsoleChat[];
  /** Per crew bot, its profiles here and the chats using each (Community Governor's layout, as it stands). */
  layout: Record<string, Array<{ botProfileId: string; name: string; chats: string[] }>>;
  /** Plugins the unit's profiles turn on, with the profiles that do. */
  plugins: Array<{ pluginId: string; profiles: string[] }>;
  members: { total: number; admins: number; inSeveralChats: number };
  roles: Array<{ role: string; people: number }>;
}

/** Bot Profiles console, the Community/Group page: one unit's chats, profiles per crew bot, plugins, members and roles. */
export async function unitDetail(db: Db, input: { crewId: string; unitId: string }): Promise<UnitDetail> {
  const { bots } = await crewMembers(db, input.crewId);
  const ids = bots.map((bot) => bot.bindingId);
  const unit = await db.unit.findUnique({ where: { id: input.unitId }, select: { id: true, kind: true, name: true, rootChatId: true,
    chats: { select: { chatId: true, origin: true } } } });
  if (!unit) throw new Error('Unknown community or group.');
  const chatIds = unit.chats.map((chat) => chat.chatId);
  const [groups, memberRows, roles] = await Promise.all([
    db.groupRegistry.findMany({ where: { runtimeBindingId: { in: ids }, chatId: { in: chatIds } }, select: GROUP_ROW_SELECT }),
    chatIds.length ? db.identityAccessRecord.findMany({
      where: { active: true, sourceKind: { in: MEMBER_SOURCES }, runtimeBindingId: { in: ids }, group: { is: { chatId: { in: chatIds } } } },
      select: { identityId: true, sourceKind: true, group: { select: { chatId: true } } }
    }) : [],
    db.roleAssignment.findMany({ where: { scopeId: unit.id, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      select: { identityId: true, role: { select: { name: true } } } })
  ]);
  const membersOf = new Map<string, Set<string>>();
  for (const row of memberRows) if (row.group) {
    const set = membersOf.get(row.group.chatId) ?? new Set<string>();
    set.add(row.identityId); membersOf.set(row.group.chatId, set);
  }
  const facts = await chatFacts(db, chatIds, new Map(chatIds.map((chatId) => [chatId,
    String(unit.kind) === UnitKind.COMMUNITY ? unit.rootChatId : null])), ids);
  const chats: ConsoleChat[] = unit.chats.map((row) => consoleChat({
    chatId: row.chatId, ids,
    origin: String(row.origin),
    members: membersOf.get(row.chatId)?.size ?? 0,
    copies: groups.filter((group) => group.chatId === row.chatId),
    distribution: null,
    dismantle: facts.dismantleOf(row.chatId),
    fixture: facts.fixtureOf(row.chatId)
  })).sort((left, right) => Number(right.chatId === unit.rootChatId) - Number(left.chatId === unit.rootChatId)
    || left.displayName.localeCompare(right.displayName));

  const layout: UnitDetail['layout'] = {};
  const profileIds = new Set<string>();
  for (const bindingId of ids) {
    const groupsByProfile = new Map<string, { botProfileId: string; name: string; chats: string[] }>();
    for (const chat of chats) {
      const cell = chat.cells[bindingId];
      if (!cell?.acts || !cell.profile) continue;
      profileIds.add(cell.profile.id);
      const entry = groupsByProfile.get(cell.profile.id) ?? { botProfileId: cell.profile.id, name: cell.profile.name, chats: [] };
      entry.chats.push(chat.displayName);
      groupsByProfile.set(cell.profile.id, entry);
    }
    layout[bindingId] = [...groupsByProfile.values()].sort((left, right) => right.chats.length - left.chats.length || left.name.localeCompare(right.name));
  }
  const instances = profileIds.size ? await db.pluginInstance.findMany({ where: { botProfileId: { in: [...profileIds] }, enabled: true },
    select: { pluginId: true, botProfile: { select: { name: true } } } }) : [];
  const plugins = new Map<string, Set<string>>();
  for (const row of instances) plugins.set(row.pluginId, (plugins.get(row.pluginId) ?? new Set<string>()).add(row.botProfile.name));

  const everyone = new Map<string, number>();
  for (const set of membersOf.values()) for (const identityId of set) everyone.set(identityId, (everyone.get(identityId) ?? 0) + 1);
  const admins = new Set(memberRows.filter((row) => row.sourceKind === KnownAccessSourceKind.MANAGED_GROUP_ADMIN).map((row) => row.identityId));
  const roleCounts = new Map<string, Set<string>>();
  for (const row of roles) roleCounts.set(row.role.name, (roleCounts.get(row.role.name) ?? new Set<string>()).add(row.identityId));

  return {
    unit: { id: unit.id, kind: String(unit.kind) as UnitDetail['unit']['kind'], name: unit.name, rootChatId: unit.rootChatId,
      fixture: facts.fixtureOf(unit.rootChatId ?? chatIds[0] ?? unit.id).fixture },

    bots,
    chats,
    layout,
    plugins: [...plugins].map(([pluginId, names]) => ({ pluginId, profiles: [...names].sort() })).sort((left, right) => left.pluginId.localeCompare(right.pluginId)),
    members: { total: everyone.size, admins: admins.size, inSeveralChats: [...everyone.values()].filter((count) => count > 1).length },
    roles: [...roleCounts].map(([role, people]) => ({ role, people: people.size })).sort((left, right) => left.role.localeCompare(right.role))
  };
}
