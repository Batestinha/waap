import { createHash } from 'node:crypto';
import { EnrollmentStatus, type PrismaClient } from '@prisma/client';
import { crewChats, type ConsoleChat, type ConsoleUnit } from './crewConsole';
import {
  rowId, filterInbox, separateArchivedInboxChats, pageInbox, resolveChatSender, sortInbox, type CrewInbox, type CrewInboxQuery, type InboxAnnotation, type InboxBotPresence,
  type InboxChat, type InboxCommunity, type InboxItem, type InboxMessagePreview, type InboxOrganization
} from '../../operatorConsole/crewInboxContract';

type Db = PrismaClient;

/** What the crew's archive knows about one chat (the crew perspective: the employer's archive, gaps filled from members). */
export interface InboxArchiveChat {
  threadBindingId?:string;
  chatId: string;
  searchDocumentId?: string;
  private: boolean;
  title: string | null;
  retired: boolean;
  lastMessageAt: string | null;
  messageCount: number;
}

/** The archive reads `crew.inbox` needs; the operations service binds them to the crew's employer. */
export type InboxAccountFacts = Pick<InboxChat, 'unreadCount' | 'markedUnread' | 'mentioned' | 'pinned' | 'mutedUntil' | 'archived'> &
  Pick<InboxMessagePreview, 'delivery'>;
export interface InboxAccountRead {
  readers?:string[];
  chatId: string;
  aliases: string[];
  bindingId: string;
  searchDocumentId?: string | undefined;
}

export interface InboxArchive {
  chats(): Promise<InboxArchiveChat[]>;
  /** At most 100 chats per call. */
  previews(chatIds: string[]): Promise<Map<string, InboxMessagePreview>>;
  /** At most 200 chats per call. */
  avatars(chatIds: string[]): Promise<Map<string, string>>;
  listState?(chats: InboxAccountRead[], includeUnread: boolean): Promise<Map<string, InboxAccountFacts>>;
  accountFacts?(chats: InboxAccountRead[], includeUnread: boolean): Promise<Map<string, InboxAccountFacts>>;
}

/** A plugin's reading of a dismantled chat: it still belongs to its former community, under the plugin's label. */
export interface InboxRelation { pluginId: string; label: string; chatId: string; formerParentId: string }
export type InboxRelations = (facts: Array<{ chatId: string; formerParentChatId: string | null; formerUnitId: string | null;
  formerRelationOwner: string | null; dismantledAt: Date }>, groups: Array<{ chatId: string; scopes: Array<{ id: string }> }>) => Promise<InboxRelation[]>;

const FORMER_LABEL = 'Former groups';

function phoneOf(wid: string): string | undefined {
  const digits = wid.split('@')[0] ?? '';
  return (wid.endsWith('@s.whatsapp.net') || wid.endsWith('@c.us')) && /^\d{6,}$/.test(digits) ? `+${digits}` : undefined;
}

function departureOf(chat: ConsoleChat): InboxChat['departure'] {
  if (chat.dismantled) return 'dismantled';
  if (!chat.former) return undefined;
  const cells = Object.values(chat.cells);
  return cells.some(cell => cell.departure === 'removed') ? 'removed' : cells.some(cell => cell.departure === 'left') ? 'left' : 'unknown';
}

function inboxPageRevision(items: InboxItem[]): string {
  const rows = items.map(item => {
    if (item.type === 'chat') return [rowId(item.chat), Boolean(item.chat.archived)];
    const { root, children, former } = item.community;
    return [root.id, children.map(chat => chat.id), former.map(group => group.chats.map(chat => chat.id))];
  });
  return createHash('sha256').update(JSON.stringify(rows)).digest('base64url');
}

/**
 * `crew.inbox` (USER 12-11): the Chats composer's list for one crew. Communities with their groups nested under the
 * root, standalone groups and every person the crew knows, with or without messages; filtered, sorted and paged here.
 */
export async function crewInbox(db: Db, input: CrewInboxQuery, deps: {
  scope?: { bindings: string[]; active: string[]; includes: (chat: InboxChat) => boolean } | undefined;
  archive: InboxArchive; relations?: InboxRelations | undefined; organization?: (bindingIds: string[], listKey?: string) => Promise<{ summary: InboxOrganization; match: (read: InboxAccountRead) => Pick<InboxChat, 'favourite' | 'listKeys' | 'blocked'>; labels?: (chatId: string, aliases: string[]) => Record<string, string[]> }> }): Promise<CrewInbox> {
  const base = await crewChats(db, { pool: deps.scope?.bindings, crewId: input.crewId, directory: true, peopleLimit: 20000, savedBy: input.savedBy, inboundTo: input.inboundTo,
    profileId: input.profileId, profileSource: input.profileSource });
  const ids = base.bots.map(bot => bot.bindingId);
  const crewOrder = (bindingId: string) => ids.indexOf(bindingId);
  const allChats = [...base.communities.flatMap(unit => unit.chats), ...base.groups];
  const groupIds = allChats.map(chat => chat.chatId);
  const [archived, privateChats, announce, dismantles, ignoredRows] = await Promise.all([
    deps.archive.chats(),
    ids.length ? db.waChat.findMany({ where: { runtimeBindingId: { in: ids }, context: 'PRIVATE' }, select: { runtimeBindingId: true, chatId: true } }) : [],
    groupIds.length ? db.groupCommunityMetadata.findMany({ where: { isCommunityAnnounce: true, group: { chatId: { in: groupIds }, runtimeBindingId: { in: ids } } },
      select: { group: { select: { chatId: true } } } }) : [],
    groupIds.length ? db.dismantledChat.findMany({ where: { chatId: { in: groupIds } },
      select: { chatId: true, formerParentChatId: true, formerUnitId: true, formerRelationOwner: true, dismantledAt: true } }) : [],
    ids.length ? db.groupRegistry.findMany({ where: { runtimeBindingId: { in: ids }, enrollmentStatus: EnrollmentStatus.IGNORED },
      select: { chatId: true, displayName: true, runtimeBindingId: true } }) : []
  ]);
  const archive = new Map(archived.map(chat => [chat.chatId, chat]));
  const used = new Set<string>();
  const announcements = new Set(announce.map(row => row.group.chatId));
  const privateWith = new Map<string, Set<string>>();
  for (const row of privateChats) privateWith.set(row.chatId, (privateWith.get(row.chatId) ?? new Set<string>()).add(row.runtimeBindingId));

  const activity = (chatIds: string[]) => {
    const rows = chatIds.flatMap(id => archive.get(id) ? [archive.get(id)!] : []);
    for (const id of chatIds) used.add(id);
    const latest = rows.map(row => row.lastMessageAt).filter((at): at is string => Boolean(at)).sort().at(-1) ?? null;
    return { lastMessageAt: latest, messageCount: rows.reduce((sum, row) => sum + row.messageCount, 0) };
  };
  const groupEntry = (chat: ConsoleChat, extra: Partial<InboxChat> = {}): InboxChat => {
    const bots: InboxBotPresence[] = ids.map(bindingId => {
      const cell = chat.cells[bindingId];
      return { bindingId, present: Boolean(cell?.present), canSend: cell?.canSend, acts: Boolean(cell?.acts), ...(cell?.departure ? { departure: cell.departure } : {}) };
    });
    const sender = [...bots].filter(bot => bot.present).sort((a, b) => Number(b.acts) - Number(a.acts) || crewOrder(a.bindingId) - crewOrder(b.bindingId))[0];
    const departure = departureOf(chat);
    return {
      id: chat.chatId, kind: 'group', title: chat.displayName, members: chat.members, ...activity([chat.chatId]), bots,
      ...(sender ? { defaultSender: sender.bindingId } : {}), fixture: chat.fixture.fixture, former: chat.former, dismantled: Boolean(chat.dismantled),
      ...(departure ? { departure } : {}), ignored: false, ...extra
    };
  };

  // Former children: dismantled with a recorded parent, or still in the unit after every crew bot left. A plugin may
  // read a dismantled one as still belonging, under its own label (Community Governor's "Retired").
  const dismantleOf = new Map(dismantles.map(row => [row.chatId, row]));
  const rootUnit = new Map(base.communities.flatMap(unit => unit.rootChatId ? [[unit.rootChatId, unit] as const] : []));
  const relations = deps.relations && dismantles.length ? await deps.relations(dismantles, base.communities.flatMap(unit => {
    const root = unit.chats.find(chat => chat.chatId === unit.rootChatId);
    const scopes = root ? Object.values(root.cells).flatMap(cell => cell.profile ? [{ id: cell.profile.id }] : []) : [];
    return unit.rootChatId ? [{ chatId: unit.rootChatId, scopes }] : [];
  })).catch(() => []) : [];
  const relationOf = new Map(relations.map(relation => [relation.chatId, relation]));
  const parentOf = (chatId: string): ConsoleUnit | undefined => {
    const fact = dismantleOf.get(chatId);
    const relation = relationOf.get(chatId);
    if (relation) return rootUnit.get(relation.formerParentId);
    if (!fact) return undefined;
    return (fact.formerParentChatId ? rootUnit.get(fact.formerParentChatId) : undefined)
      ?? base.communities.find(unit => unit.id === fact.formerUnitId);
  };

  const communities: InboxCommunity[] = base.communities.map(unit => {
    const root = unit.chats.find(chat => chat.chatId === unit.rootChatId);
    const rootEntry: InboxChat = root ? groupEntry(root, { kind: 'community', role: 'root', unitId: unit.id ?? undefined })
      : { id: unit.rootChatId ?? `unit:${unit.id}`, kind: 'community', title: unit.name, members: unit.members, ...activity(unit.rootChatId ? [unit.rootChatId] : []),
        bots: ids.map(bindingId => ({ bindingId, present: false, acts: false })), fixture: unit.fixture, former: false, dismantled: false, ignored: false,
        role: 'root', ...(unit.id ? { unitId: unit.id } : {}) };
    rootEntry.members = unit.members;
    const child = (chat: ConsoleChat) => groupEntry(chat, { parentId: rootEntry.id, parentName: unit.name, ...(unit.id ? { unitId: unit.id } : {}),
      role: announcements.has(chat.chatId) ? 'announcement' : chat.origin === 'GOVERNOR_ADOPTED' ? 'adopted' : 'linked' });
    const others = unit.chats.filter(chat => chat.chatId !== unit.rootChatId);
    const former: InboxCommunity['former'] = [];
    const addFormer = (label: string, pluginId: string | undefined, entry: InboxChat) => {
      const group = former.find(row => row.label === label && row.pluginId === pluginId) ?? (former.push({ label, ...(pluginId ? { pluginId } : {}), chats: [] }), former.at(-1)!);
      group.chats.push(entry);
    };
    for (const chat of others.filter(chat => chat.former)) addFormer(FORMER_LABEL, undefined, child(chat));
    for (const chat of base.groups.filter(chat => parentOf(chat.chatId) === unit)) {
      const relation = relationOf.get(chat.chatId);
      const entry = child(chat);
      if (relation) entry.annotations = [{ pluginId: relation.pluginId, label: relation.label, state: 'retired' } satisfies InboxAnnotation];
      addFormer(relation?.label ?? FORMER_LABEL, relation?.pluginId, entry);
    }
    return { root: rootEntry, ...(unit.id ? { unitId: unit.id } : {}), children: others.filter(chat => !chat.former).map(child), former };
  });
  const nested = new Set(communities.flatMap(block => [block.root.id, ...block.children.map(chat => chat.id), ...block.former.flatMap(row => row.chats.map(chat => chat.id))]));
  const groups: InboxChat[] = base.groups.filter(chat => !nested.has(chat.chatId)).map(chat => groupEntry(chat));
  const known = new Set([...nested, ...groups.map(chat => chat.id)]);
  for (const row of ignoredRows) if (!known.has(row.chatId)) {
    known.add(row.chatId);
    groups.push({ id: row.chatId, kind: 'group', title: row.displayName || row.chatId, ...activity([row.chatId]),
      bots: ids.map(bindingId => ({ bindingId, present: bindingId === row.runtimeBindingId, acts: false })),
      fixture: false, former: false, dismantled: false, ignored: true });
  }

  const people: InboxChat[] = base.people.rows.map(person => {
    const addresses = [person.chatId, ...person.aliases];
    const bots = ids.map(bindingId => {
      const cell = person.cells[bindingId];
      const present = addresses.some(address => privateWith.get(address)?.has(bindingId));
      return { bindingId, present, acts: Boolean(cell && !cell.standsAside && cell.contexts.length) };
    });
    const sender = [...bots].filter(bot => bot.present).sort((a, b) => Number(b.acts) - Number(a.acts) || crewOrder(a.bindingId) - crewOrder(b.bindingId))[0];
    const phone = addresses.map(phoneOf).find(Boolean);
    return { id: person.chatId, kind: 'personal', title: person.name, ...(phone ? { phone } : {}), ...activity(addresses), bots,
      ...(sender ? { defaultSender: sender.bindingId } : {}), fixture: false, former: false, dismantled: false, ignored: false,
      ...(person.aliases.length ? { aliases: person.aliases } : {}) };
  });
  // Archived chats nobody above claims: a private chat with a stranger or a group outside the directory.
  const archivedGroups = new Map<string, InboxChat>();
  for (const chat of archived) if (!used.has(chat.chatId) && !known.has(chat.chatId)) {
    used.add(chat.chatId);
    const entry: InboxChat = { id: chat.chatId, kind: chat.private ? 'personal' : 'group', title: chat.title || chat.chatId,
      ...(chat.private && phoneOf(chat.chatId) ? { phone: phoneOf(chat.chatId) } : {}), lastMessageAt: chat.lastMessageAt, messageCount: chat.messageCount,
      bots: ids.map(bindingId => ({ bindingId, present: chat.private && Boolean(privateWith.get(chat.chatId)?.has(bindingId)), acts: false })),
      fixture: false, former: !chat.private && chat.retired, dismantled: false, ...(!chat.private && chat.retired ? { departure: 'unknown' as const } : {}), ignored: false };
    if (!chat.private && !chat.retired) archivedGroups.set(entry.id, entry);
    (chat.private ? people : groups).push(entry);
  }
  if (ids.length && archivedGroups.size) {
    const archivedGroupIds = [...archivedGroups.keys()];
    const memberships = await db.$queryRaw<Array<{
      runtimeBindingId: string; chatId: string; enrollmentStatus: EnrollmentStatus; whatsAppDeparture: string | null; botIsMember: boolean | null;
    }>>`
      SELECT g."runtimeBindingId", g."chatId", g."enrollmentStatus", g."whatsAppDeparture",
        (SELECT s."botIsMember" FROM "GroupCapabilitySnapshot" s WHERE s."groupId" = g.id
         ORDER BY s."checkedAt" DESC, s.id DESC LIMIT 1) AS "botIsMember"
      FROM "GroupRegistry" g
      WHERE g."runtimeBindingId" = ANY(${ids}::text[]) AND g."chatId" = ANY(${archivedGroupIds}::text[])
    `;
    for (const row of memberships) {
      if ((row.enrollmentStatus !== EnrollmentStatus.DISCOVERED && row.enrollmentStatus !== EnrollmentStatus.ENROLLED) ||
          row.whatsAppDeparture !== null || row.botIsMember === false) continue;
      const bot = archivedGroups.get(row.chatId)?.bots.find(bot => bot.bindingId === row.runtimeBindingId);
      if (bot) bot.present = true;
    }
    for (const chat of archivedGroups.values()) {
      const sender = chat.bots.find(bot => bot.present);
      if (sender) chat.defaultSender = sender.bindingId;
    }
  }

  const threads=new Map<string,InboxArchiveChat[]>();
  for(const row of archived) if(row.threadBindingId && ids.includes(row.threadBindingId)){
    const list=threads.get(row.chatId) ?? [];
    list.push(row);
    threads.set(row.chatId,list);
  }
  const expanded: InboxChat[]=people.flatMap(person=>{
    const heads=[person.id,...(person.aliases??[])].flatMap(id=>threads.get(id)??[])
      .sort((a,b)=>(b.lastMessageAt??'').localeCompare(a.lastMessageAt??''));
    if(!heads.length) return [person];
    return heads.filter((h,i)=>heads.findIndex(x=>x.threadBindingId===h.threadBindingId)===i).map(h=>({
      ...person,
      messageCount: heads.reduce((sum, head) => sum + (head.threadBindingId === h.threadBindingId ? head.messageCount : 0), 0),
      threadBindingId:h.threadBindingId,defaultSender:h.threadBindingId,lastMessageAt:h.lastMessageAt,
      bots:person.bots.map(b=>({...b,present:b.bindingId===h.threadBindingId}))
    }));
  });
  const scope = deps.scope;
  if (scope) {
    // Limit both the page and its out-of-window focus before sorting, pagination or enrichment.
    const retain = <T>(list: T[], include: (item: T) => boolean) => {
      let write = 0;
      for (const item of list) if (include(item)) list[write++] = item;
      list.length = write;
    };
    retain(communities, block => scope.includes(block.root));
    for (const block of communities) {
      retain(block.children, scope.includes);
      for (const section of block.former) retain(section.chats, scope.includes);
      retain(block.former, section => section.chats.length > 0);
    }
    retain(groups, scope.includes);
    retain(expanded, scope.includes);
    for (const chat of expanded) {
      if (chat.threadBindingId && !scope.active.includes(chat.threadBindingId)) chat.historyOnly = true;
    }
    for (const chat of [...groups, ...communities.flatMap(c => [c.root, ...c.children])]) {
      chat.bots = chat.bots.filter(bot => scope.active.includes(bot.bindingId));
      if (chat.defaultSender && !scope.active.includes(chat.defaultSender)) delete chat.defaultSender;
    }
  }
  const items: InboxItem[] = [
    ...communities.map(community => ({ type: 'community' as const, community })),
    ...groups.map(chat => ({ type: 'chat' as const, chat })),
    ...expanded.map(chat => ({ type: 'chat' as const, chat }))
  ];
  const all = [...communities.flatMap(block => [block.root, ...block.children, ...block.former.flatMap(row => row.chats)]), ...groups, ...expanded];
  const employer = base.bots.find(bot => bot.standing === 'employer')?.bindingId ?? ids[0] ?? '';
  const reads = new Map<InboxChat, InboxAccountRead>();

  for (const chat of all) {
    if (!chat.id.includes('@')) continue;
    const { sendAs, reader } = resolveChatSender(base.bots, chat, employer, '', '');
    if (sendAs) chat.actionBindingId = sendAs;
    if (!reader) continue;
    const present=chat.bots.filter(b=>b.present&&!b.departure).map(b=>b.bindingId);
    const read = { chatId: chat.id, aliases: chat.aliases ?? [], bindingId: reader,
      ...(chat.kind==='group' && present.length>1 ? {readers:present}: {}) };
    reads.set(chat, read);

  }
  const includeUnread = input.filter === 'unread';
  async function byAccount(rows:InboxAccountRead[],load:InboxArchive['accountFacts'],unread:boolean) {
    if(!load) return;
    const result=new Map<string,InboxAccountFacts>();
    const rounds:InboxAccountRead[][]=[[]];
    const counts=new Map<string,number>();
    for(const r of rows){
      const index=counts.get(r.chatId)??0;
      (rounds[index]??=[]).push(r);
      counts.set(r.chatId,index+1);
    }
    for(const batch of rounds){
      const facts=await load(batch,unread);
      for(const r of batch) {
        const value=facts.get(r.chatId);
        if(value) result.set(r.bindingId+'|'+r.chatId,value);
      }
    }
    return result;
  }
  const factKey=(chat:InboxChat)=>reads.get(chat)?.bindingId+'|'+chat.id;
  const [listState, organization] = await Promise.all([
    byAccount([...reads.values()], deps.archive.listState, includeUnread),
    deps.organization?.(ids, input.listKey)
  ]);
  for (const [chat, read] of reads) Object.assign(chat, listState?.get(factKey(chat)), organization?.match(read));
  const filtered = sortInbox(separateArchivedInboxChats(filterInbox(items, input), input), input.sort ?? 'recent');
  const page = pageInbox(filtered, input);
  const pageRevision = page.nextCursor || input.cursor ? inboxPageRevision(filtered) : undefined;

  // Previews, pictures, mentions and delivery only for what is shown.
  const shownChats = page.items.flatMap(item => item.type === 'chat' ? [item.chat]
    : [item.community.root, ...item.community.children, ...item.community.former.flatMap(row => row.chats)]);
  const picked = input.chatId ? all.find(chat => (!input.focusBindingId || !chat.threadBindingId || chat.threadBindingId===input.focusBindingId) && (chat.id === input.chatId || chat.aliases?.includes(input.chatId!)))
    : input.unitId ? communities.find(block => block.unitId === input.unitId)?.root : undefined;
  const focusCommunity = picked ? communities.find(block => [block.root, ...block.children, ...block.former.flatMap(row => row.chats)].includes(picked)) : undefined;
  const alternate = input.focusBindingId;
  let focusChat = picked;
  if (picked && alternate && alternate !== picked.actionBindingId
      && resolveChatSender(base.bots, picked, employer, alternate, '').sendAs === alternate) {
    // The focused chat uses the selected account. The same row retains its default sender in the directory.
    const { archived, pinned, mutedUntil, blocked, favourite, unreadCount, markedUnread, mentioned, listKeys, ...chat } = picked;
    focusChat = { ...chat, actionBindingId: alternate };
    const read = { chatId: chat.id, aliases: chat.aliases ?? [], bindingId: alternate };
    reads.set(focusChat, read);
    Object.assign(focusChat, organization?.match(read));
  }
  const directory = focusChat?.kind === 'community' && focusCommunity
    ? [...focusCommunity.children, ...focusCommunity.former.flatMap(group => group.chats)] : [];
  const enrich = [...new Set([...shownChats, ...directory, ...(focusChat ? [focusChat] : [])])].filter(chat => chat.openable !== false);
  for (const chat of enrich) {
    const labels = organization?.labels?.(chat.id, chat.aliases ?? []);
    if (labels && Object.keys(labels).length) chat.businessLabelIds = labels;
  }
  const archiveIdOf = (chat: InboxChat) => (chat.threadBindingId ? [chat.id,...(chat.aliases??[])].flatMap(id=>threads.get(id)??[])
    .filter(h=>h.threadBindingId===chat.threadBindingId).sort((a,b)=>(b.lastMessageAt??'').localeCompare(a.lastMessageAt??''))[0]?.chatId : undefined) ?? [chat.id, ...(chat.aliases ?? [])]
    .filter(id => archive.has(id))
    .sort((a, b) => (archive.get(b)?.lastMessageAt ?? '').localeCompare(archive.get(a)?.lastMessageAt ?? ''))[0] ?? chat.id;
  const previewKey=(chat:InboxChat)=>chat.threadBindingId ? chat.threadBindingId+'|'+archiveIdOf(chat) : archiveIdOf(chat);
  for(const rows of threads.values()) for(const h of rows) archive.set(h.threadBindingId+'|'+h.chatId,h);
  const previewIds = [...new Set(enrich.filter(chat => chat.messageCount > 0).map(previewKey))];
  const avatarIds = [...new Set(enrich.map(archiveIdOf))];
  const batches = async <T>(values: string[], size: number, read: (ids: string[]) => Promise<Map<string, T>>) => {
    const result = new Map<string, T>();
    for (let start = 0; start < values.length; start += size) {
      for (const [id, value] of await read(values.slice(start, start + size))) result.set(id, value);
    }
    return result;
  };
  const scopedFocus = focusChat !== picked ? focusChat : undefined;
  const factReads = (chats: InboxChat[]) => chats.flatMap(chat => {
    const read = reads.get(chat);
    return read ? [{ ...read, searchDocumentId: archive.get(previewKey(chat))?.searchDocumentId }] : [];
  });
  const [previews, avatars, accountFacts, focusedFacts] = await Promise.all([
    batches(previewIds, 100, ids => deps.archive.previews(ids)),
    batches(avatarIds, 200, ids => deps.archive.avatars(ids)),
    byAccount(factReads(enrich.filter(chat => chat !== scopedFocus)), deps.archive.accountFacts,!includeUnread),
    scopedFocus ? byAccount(factReads([scopedFocus]),deps.archive.accountFacts,true) : undefined
  ]);
  for (const chat of enrich) {
    const id = archiveIdOf(chat);
    const preview = previews.get(previewKey(chat));
    const avatar = avatars.get(id) ?? avatars.get(chat.id);
    const alternateFacts = chat === scopedFocus;
    const { delivery, archived: enrichedArchived, ...facts } = (alternateFacts ? focusedFacts : accountFacts)?.get(factKey(chat)) ?? {};
    Object.assign(chat, facts, alternateFacts ? undefined : listState?.get(factKey(chat)));
    // Archive placement was decided from listState, which may predate this enrichment read.
    if ((!listState || alternateFacts) && enrichedArchived !== undefined) chat.archived = enrichedArchived;
    if (preview) chat.lastMessage = delivery ? { ...preview, delivery } : preview;
    if (avatar) chat.avatarDataUrl = avatar;
  }

  return {
    ...(organization ? { organization: organization.summary } : {}),
    crewId: input.crewId,
    bots: base.bots.filter(bot => !scope || scope.active.includes(bot.bindingId)).map(bot => ({ bindingId: bot.bindingId, name: bot.name, standing: bot.standing })),
    items: page.items,
    total: filtered.length,
    nextCursor: page.nextCursor,
    ...(pageRevision ? { pageRevision } : {}),
    counts: {
      people: expanded.length, communities: communities.length, groups: groups.length,
      fixtures: all.filter(chat => chat.fixture).length, former: all.filter(chat => chat.former).length
    },
    ...(focusChat ? { focus: { chat: focusChat, ...(focusCommunity ? { community: focusCommunity } : {}) } } : {})
  };
}
