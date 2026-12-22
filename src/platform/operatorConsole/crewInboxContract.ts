/**
 * `crew.inbox` (USER 12-11): the Chats composer's list. One crew-wide list that is the inbox and the contact list at once:
 * communities with their groups nested under the root, standalone groups and every person the crew knows, with or without
 * messages. The server filters, sorts and pages it; the console only renders. Pure: shared by the server and the client.
 */

export type InboxSort = 'recent' | 'az' | 'za' | 'messages' | 'size' | 'oldest';
export type InboxFilter = 'all' | 'people' | 'community' | 'standalone' | 'unread' | 'favourites';
export type InboxFixtures = 'production' | 'fixture' | 'both';
export type InboxWhen = 'current' | 'former' | 'both';
export type InboxState = 'left' | 'removed' | 'dismantled' | 'unknown' | 'ignored';
export type InboxDeparture = 'left' | 'removed' | 'dismantled' | 'unknown';

export const INBOX_SORTS: ReadonlyArray<{ id: InboxSort; label: string }> = [
  { id: 'recent', label: 'Recent activity' },
  { id: 'az', label: 'Name A–Z' },
  { id: 'za', label: 'Name Z–A' },
  { id: 'messages', label: 'Most messages' },
  { id: 'size', label: 'Most members' },
  { id: 'oldest', label: 'Oldest activity' }
];
export const INBOX_PAGE_SIZE = 100;
export const INBOX_MAX_PAGE_SIZE = 500;

/** The same shape as the archive's last message preview. */
export interface InboxMessagePreview {
  sentAt: string;
  authorName: string;
  text: string;
  type: string;
  delivery?: 'sent' | 'delivered' | 'read';
}

/** One crew bot in one chat. For a person, `present` means the bot has a private chat with them. */
export interface InboxBotPresence {
  bindingId: string;
  present: boolean;
  canSend?: boolean | undefined;
  /** It answers there: it has a profile in the chat and does not stand aside. */
  acts: boolean;
  departure?: InboxDeparture | undefined;
}

/** A plugin's mark on a row (SDK chat surfaces, release R2). */
export interface InboxAnnotation { pluginId: string; label: string; state?: string | undefined; tone?: 'neutral' | 'info' | 'warning' | 'critical' | undefined }

export interface BusinessLabel { id: string; name: string; color: number | null }

export function rowId(chat:InboxChat) {
  return chat.threadBindingId ? chat.threadBindingId+'|'+chat.id : chat.id;
}
export interface InboxChat {
  shared?: boolean;
  historyOnly?: boolean;
  section?: import('../pluginRuntime/communityDirectory').DirectorySection | undefined;
  threadBindingId?: string | undefined;
  id: string;
  kind: 'personal' | 'group' | 'community';
  title: string;
  avatarDataUrl?: string | undefined;
  /** People: their phone number, when known. */
  phone?: string | undefined;
  /** Groups and communities: their members. */
  members?: number | undefined;
  lastMessage?: InboxMessagePreview | undefined;
  lastMessageAt: string | null;
  messageCount: number;
  /** Null until the selected account has supplied a read marker. 100 is displayed as 99+. */
  unreadCount?: number | null;
  markedUnread?: boolean;
  mentioned?: boolean;
  pinned?: boolean;
  mutedUntil?: string | null;
  archived?: boolean;
  favourite?: boolean;
  blocked?: boolean;
  listKeys?: string[];
  businessLabelIds?: Record<string, string[]>;
  openable?: false;
  /** Account used for this row’s native actions. */
  actionBindingId?: string;
  /** A community chat's place in it. */
  role?: 'root' | 'announcement' | 'general' | 'linked' | 'adopted' | undefined;
  bots: InboxBotPresence[];
  /** Who sends here unless the operator picks another bot. */
  defaultSender?: string | undefined;
  fixture: boolean;
  former: boolean;
  dismantled: boolean;
  departure?: InboxDeparture | undefined;
  ignored: boolean;
  unitId?: string | undefined;
  parentId?: string | undefined;
  parentName?: string | undefined;
  aliases?: string[] | undefined;
  annotations?: InboxAnnotation[] | undefined;
  drafts?: Array<{ runtimeBindingId: string; chatId: string; text: string; updatedAt: number }>;
}

export interface InboxCommunity {
  root: InboxChat;
  unitId?: string | undefined;
  children: InboxChat[];
  /** Groups that left the community, grouped by why: "Former groups", or a plugin's own label ("Retired"). */
  former: Array<{ label: string; pluginId?: string | undefined; chats: InboxChat[] }>;
}

export type InboxItem = { type: 'community'; community: InboxCommunity } | { type: 'chat'; chat: InboxChat };

export function inboxItemChat(item: InboxItem): InboxChat {
  return item.type === 'chat' ? item.chat : item.community.root;
}

export interface InboxBot { bindingId: string; name: string; standing: 'employer' | 'worker' | 'solo'; avatarDataUrl?: string | undefined }

export interface InboxOrganization {
  favouritesAvailable: boolean;
  listsAvailable: boolean;
  businessLabels?: Record<string, BusinessLabel[]>;
  lists: Array<{ key: string; name: string; bindingId: string }>;
}

export interface CrewInbox {
  crewId: string;
  bots: InboxBot[];
  items: InboxItem[];
  organization?: InboxOrganization;
  total: number;
  nextCursor: string | null;
  /** Identifies the filtered row order and archive placement across requests for one window. */
  pageRevision?: string;
  counts: { people: number; communities: number; groups: number; fixtures: number; former: number };
  /** The chat named by `chatId` (or the root of `unitId`), even when it is on another page or filtered out. */
  focus?: { chat: InboxChat; community?: InboxCommunity | undefined } | undefined;
}

export interface CrewInboxQuery {
  exclusiveBindingId?: string | undefined;
  crewId: string;
  query?: string | undefined;
  listKey?: string | undefined;
  filter?: InboxFilter | undefined;
  sort?: InboxSort | undefined;
  fixtures?: InboxFixtures | undefined;
  when?: InboxWhen | undefined;
  state?: InboxState | undefined;
  savedBy?: string | undefined;
  inboundTo?: string | undefined;
  profileId?: string | undefined;
  profileSource?: 'direct' | 'inherited' | undefined;
  cursor?: string | undefined;
  pageSize?: number | undefined;
  chatId?: string | undefined;
  unitId?: string | undefined;
  focusBindingId?: string | undefined;
}

/** What a sort compares, for a chat or a whole community block. */
interface SortKey { name: string; at: string | null; count: number; size: number; hasRecords: boolean }

function chatKey(chat: InboxChat): SortKey {
  return { name: chat.title.toLocaleLowerCase(), at: chat.lastMessageAt, count: chat.messageCount, size: chat.members ?? 0,
    hasRecords: Boolean(chat.lastMessageAt || chat.messageCount) };
}

function blockKey(community: InboxCommunity, sort: InboxSort): SortKey {
  const chats = [community.root, ...community.children];
  const times = chats.map(chat => chat.lastMessageAt).filter((at): at is string => Boolean(at)).sort();
  return {
    name: community.root.title.toLocaleLowerCase(),
    at: (sort === 'oldest' ? times[0] : times.at(-1)) ?? null,
    count: chats.reduce((sum, chat) => sum + chat.messageCount, 0),
    size: community.root.members ?? Math.max(0, ...chats.map(chat => chat.members ?? 0)),
    hasRecords: times.length > 0 || chats.some(chat => chat.messageCount > 0)
  };
}

function compare(a: SortKey, b: SortKey, sort: InboxSort): number {
  const byName = a.name.localeCompare(b.name);
  if (sort === 'az') return byName;
  if (sort === 'za') return -byName;
  // Activity sorts: chats without any record go last, by name (USER 12-11: the list is the contact list too).
  if (a.hasRecords !== b.hasRecords) return a.hasRecords ? -1 : 1;
  if (sort === 'messages') return b.count - a.count || byName;
  if (sort === 'size') return b.size - a.size || byName;
  const at = (a.at ?? '').localeCompare(b.at ?? '');
  return (sort === 'oldest' ? at : -at) || byName;
}

function compareState(a: InboxChat, b: InboxChat, sort: InboxSort): number {
  return Number(Boolean(a.archived)) - Number(Boolean(b.archived))
    || (sort === 'recent' ? Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) : 0);
}

/** Move archived conversations out of active community blocks before assigning page slots. */
export function separateArchivedInboxChats(items: InboxItem[], query: CrewInboxQuery): InboxItem[] {
  const matches = inboxChatMatcher(query);
  const chatMatches=(chat:InboxChat)=>{
    if(!matches(chat)) return false;
    if(!query.exclusiveBindingId) return true;
    if(chat.kind==='personal') return !chat.threadBindingId || chat.threadBindingId===query.exclusiveBindingId;
    const present=chat.bots.filter(b=>b.present && !b.departure);
    return present.length===1 && present[0]?.bindingId===query.exclusiveBindingId;
  };
  const filtered = !!query.exclusiveBindingId || hasCommunityChatFilters(query);
  return items.flatMap((item): InboxItem[] => {
    if (item.type === 'chat') return [item];
    const { root, children, former } = item.community;
    const activeChildren = children.filter(chat => !chat.archived);
    const activeFormer = former.map(group => ({ ...group, chats: group.chats.filter(chat => !chat.archived) }))
      .filter(group => group.chats.length);
    const archived = [...(root.archived && (!filtered || chatMatches(root)) ? [root] : []), ...children.filter(chat => chat.archived),
      ...former.flatMap(group => group.chats.filter(chat => chat.archived))];
    const heading: InboxChat = { id: `heading:${root.id}`, kind: root.kind, title: root.title, bots: [],
      lastMessageAt: null, messageCount: 0, fixture: root.fixture, former: false, dismantled: false, ignored: false, openable: false };
    const hasActiveChildren = activeChildren.length > 0 || activeFormer.length > 0;
    const showRoot = !root.archived && (!filtered || chatMatches(root) || hasActiveChildren && inboxStateMatches(root, query));
    return [
      ...(showRoot || hasActiveChildren
        ? [{ type: 'community' as const, community: { ...item.community, root: showRoot ? root : heading, children: activeChildren, former: activeFormer } }]
        : []),
      ...archived.map(chat => ({ type: 'chat' as const, chat }))
    ];
  });
}

export function sortChats(chats: InboxChat[], sort: InboxSort): InboxChat[] {
  return [...chats].sort((a, b) => compareState(a, b, sort) || compare(chatKey(a), chatKey(b), sort) || a.id.localeCompare(b.id));
}

/** Sorts top-level rows and, inside each community, its groups by the same key.  */
export function sortInbox(items: InboxItem[], sort: InboxSort): InboxItem[] {
  const keyed = items.map(item => {
    if (item.type === 'chat') return { item, key: chatKey(item.chat), chat: item.chat, id: rowId(item.chat) };
    const children = sortChats(item.community.children, sort);
    const former = item.community.former.map(group => ({ ...group, chats: sortChats(group.chats, sort) }));
    const community = { ...item.community, children, former };
    return { item: { type: 'community' as const, community }, key: blockKey(community, sort), chat: community.root, id: community.root.id };
  });
  return keyed.sort((a, b) => compareState(a.chat, b.chat, sort) || compare(a.key, b.key, sort) || a.id.localeCompare(b.id)).map(row => row.item);
}

/** Opaque page cursor: an offset into the filtered, sorted active rows. */
export function encodeInboxCursor(offset: number): string { return `o${offset}`; }
export function decodeInboxCursor(cursor: string | undefined): number {
  const match = /^o(\d{1,7})$/.exec(cursor ?? '');
  return match ? Number(match[1]) : 0;
}

export function pageInbox(items: InboxItem[], query: Pick<CrewInboxQuery, 'cursor' | 'pageSize'>): { items: InboxItem[]; nextCursor: string | null } {
  const size = Math.max(1, Math.min(query.pageSize ?? INBOX_PAGE_SIZE, INBOX_MAX_PAGE_SIZE));
  const offset = decodeInboxCursor(query.cursor);
  const active = items.filter(item => !inboxItemChat(item).archived);
  const page = active.slice(offset, offset + size);
  return {
    items: offset === 0 ? page.concat(items.filter(item => inboxItemChat(item).archived)) : page,
    nextCursor: offset + size < active.length ? encodeInboxCursor(offset + size) : null
  };
}

function stateOf(chat: InboxChat): InboxState | undefined {
  if (chat.ignored) return 'ignored';
  if (chat.dismantled) return 'dismantled';
  return chat.departure;
}

function inboxStateMatches(chat: InboxChat, query: CrewInboxQuery): boolean {
  if (query.filter === 'unread' && (chat.former || !((chat.unreadCount ?? 0) > 0 || chat.markedUnread))) return false;
  if (query.filter === 'favourites' && !chat.favourite) return false;
  return !query.listKey || Boolean(chat.listKeys?.includes(query.listKey));
}

function hasCommunityChatFilters(query: CrewInboxQuery): boolean {
  return Boolean(query.query?.trim() || query.state || query.listKey || query.filter === 'unread' || query.filter === 'favourites'
    || query.fixtures && query.fixtures !== 'both' || query.when && query.when !== 'both');
}

function inboxChatMatcher(query: CrewInboxQuery) {
  const needle = (query.query ?? '').trim().toLocaleLowerCase();
  const fixtures = query.fixtures ?? 'both';
  const when = query.when ?? 'both';
  return (chat: InboxChat) => {
    if (fixtures !== 'both' && (fixtures === 'fixture') !== chat.fixture) return false;
    if (when !== 'both' && (when === 'former') !== chat.former) return false;
    const state = stateOf(chat);
    if (query.state ? state !== query.state : state === 'ignored') return false;
    return inboxStateMatches(chat, query) && (!needle || [chat.title, chat.phone ?? '', chat.id, ...(chat.aliases ?? [])]
      .some(text => text.toLocaleLowerCase().includes(needle)));
  };
}

/** Text, kind, test/production, current/former and state filters. People filters (saved by, wrote to, profiles) are the server's. */
export function filterInbox(items: InboxItem[], query: CrewInboxQuery): InboxItem[] {
  const filter = query.filter ?? 'all';
  const matches = inboxChatMatcher(query);
  const chatMatches=(chat:InboxChat)=>{
    if(!matches(chat)) return false;
    if(!query.exclusiveBindingId) return true;
    if(chat.kind==='personal') return !chat.threadBindingId || chat.threadBindingId===query.exclusiveBindingId;
    const present=chat.bots.filter(b=>b.present && !b.departure);
    return present.length===1 && present[0]?.bindingId===query.exclusiveBindingId;
  };
  const filtered = !!query.exclusiveBindingId || hasCommunityChatFilters(query);
  return items.flatMap((item): InboxItem[] => {
    if (item.type === 'chat') {
      const chat = item.chat;
      const kindOk = ['all', 'unread', 'favourites'].includes(filter) || (filter === 'people' ? chat.kind === 'personal' : filter === 'standalone' ? chat.kind !== 'personal' : false);
      return kindOk && chatMatches(chat) ? [item] : [];
    }
    if (filter === 'people' || filter === 'standalone') return [];
    const community = item.community;
    const children = community.children.filter(chatMatches);
    const former = community.former.map(group => ({ ...group, chats: group.chats.filter(chatMatches) })).filter(group => group.chats.length);
    const rootOk = !query.exclusiveBindingId && chatMatches(community.root);
    // A community shows when its main group or any of its groups match; only the matching groups show under it.
    if (!rootOk && !children.length && !former.length) return [];
    return [{ type: 'community', community: filtered ? { ...community, children, former } : community }];
  });
}

export function resolveChatSender(bots: InboxBot[], chat: Pick<InboxChat, 'kind' | 'bots' | 'former' | 'defaultSender' | 'threadBindingId'> | null,
  employer: string, requested: string, remembered: string) {
  const senders = !chat || chat.former ? [] : bots.filter(bot => chat.kind === 'personal' ? (!chat.threadBindingId || bot.bindingId===chat.threadBindingId) :
    chat.bots.some(row => row.bindingId === bot.bindingId && row.present && !row.departure));
  const preferred = [requested, remembered, chat?.defaultSender, employer];
  const sendAs = preferred.find(id => id && senders.some(bot => bot.bindingId === id)) ?? senders[0]?.bindingId ?? '';
  const fallback = requested || remembered || employer;
  const previous = bots.find(bot => bot.bindingId === fallback);
  const reason = !sendAs || sendAs === fallback ? '' : !previous ? 'Preferred sender unavailable.'
    : !senders.includes(previous) ? `${previous.name} is not in this group.`
    : 'This chat uses a different sender.';
  return { senders, sendAs, reason, reader: sendAs || chat?.bots.find(row => row.departure)?.bindingId || employer };
}
