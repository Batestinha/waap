/**
 * `crew.inbox` (USER 12-11): the Chats composer's list. One crew-wide list that is the inbox and the contact list at once:
 * communities with their groups nested under the root, standalone groups and every person the crew knows, with or without
 * messages. The server filters, sorts and pages it; the console only renders. Pure: shared by the server and the client.
 */

export type InboxSort = 'recent' | 'az' | 'za' | 'messages' | 'size' | 'oldest';
export type InboxFilter = 'all' | 'people' | 'community' | 'standalone';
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
  /** It answers there: it has a profile in the chat and does not stand aside. */
  acts: boolean;
  departure?: InboxDeparture | undefined;
}

/** A plugin's mark on a row (SDK chat surfaces, release R2). */
export interface InboxAnnotation { pluginId: string; label: string; state?: string | undefined; tone?: 'neutral' | 'info' | 'warning' | 'critical' | undefined }

export interface InboxChat {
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
}

export interface InboxCommunity {
  root: InboxChat;
  unitId?: string | undefined;
  children: InboxChat[];
  /** Groups that left the community, grouped by why: "Former groups", or a plugin's own label ("Retired"). */
  former: Array<{ label: string; pluginId?: string | undefined; chats: InboxChat[] }>;
}

export type InboxItem = { type: 'community'; community: InboxCommunity } | { type: 'chat'; chat: InboxChat };

export interface InboxBot { bindingId: string; name: string; standing: 'employer' | 'worker' | 'solo'; avatarDataUrl?: string | undefined }

export interface CrewInbox {
  crewId: string;
  bots: InboxBot[];
  items: InboxItem[];
  total: number;
  nextCursor: string | null;
  counts: { people: number; communities: number; groups: number; fixtures: number; former: number };
  /** The chat named by `chatId` (or the root of `unitId`), even when it is on another page or filtered out. */
  focus?: { chat: InboxChat; community?: InboxCommunity | undefined } | undefined;
}

export interface CrewInboxQuery {
  crewId: string;
  query?: string | undefined;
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

export function sortChats(chats: InboxChat[], sort: InboxSort): InboxChat[] {
  return [...chats].sort((a, b) => compare(chatKey(a), chatKey(b), sort) || a.id.localeCompare(b.id));
}

/** Sorts top-level rows and, inside each community, its groups by the same key. Announcements stay first. */
export function sortInbox(items: InboxItem[], sort: InboxSort): InboxItem[] {
  const keyed = items.map(item => {
    if (item.type === 'chat') return { item, key: chatKey(item.chat), id: item.chat.id };
    const children = sortChats(item.community.children, sort)
      .sort((a, b) => Number(b.role === 'announcement') - Number(a.role === 'announcement'));
    const former = item.community.former.map(group => ({ ...group, chats: sortChats(group.chats, sort) }));
    const community = { ...item.community, children, former };
    return { item: { type: 'community' as const, community }, key: blockKey(community, sort), id: community.root.id };
  });
  return keyed.sort((a, b) => compare(a.key, b.key, sort) || a.id.localeCompare(b.id)).map(row => row.item);
}

/** Opaque page cursor: an offset into the filtered, sorted list. */
export function encodeInboxCursor(offset: number): string { return `o${offset}`; }
export function decodeInboxCursor(cursor: string | undefined): number {
  const match = /^o(\d{1,7})$/.exec(cursor ?? '');
  return match ? Number(match[1]) : 0;
}

export function pageInbox(items: InboxItem[], query: Pick<CrewInboxQuery, 'cursor' | 'pageSize'>): { items: InboxItem[]; nextCursor: string | null } {
  const size = Math.max(1, Math.min(query.pageSize ?? INBOX_PAGE_SIZE, INBOX_MAX_PAGE_SIZE));
  const offset = decodeInboxCursor(query.cursor);
  const page = items.slice(offset, offset + size);
  return { items: page, nextCursor: offset + size < items.length ? encodeInboxCursor(offset + size) : null };
}

function stateOf(chat: InboxChat): InboxState | undefined {
  if (chat.ignored) return 'ignored';
  if (chat.dismantled) return 'dismantled';
  return chat.departure;
}

/** Text, kind, test/production, current/former and state filters. People filters (saved by, wrote to, profiles) are the server's. */
export function filterInbox(items: InboxItem[], query: CrewInboxQuery): InboxItem[] {
  const needle = (query.query ?? '').trim().toLocaleLowerCase();
  const filter = query.filter ?? 'all';
  const fixtures = query.fixtures ?? 'both';
  const when = query.when ?? 'both';
  const chatMatches = (chat: InboxChat) => {
    if (fixtures !== 'both' && (fixtures === 'fixture') !== chat.fixture) return false;
    if (when !== 'both' && (when === 'former') !== chat.former) return false;
    const state = stateOf(chat);
    if (query.state ? state !== query.state : state === 'ignored') return false;
    return !needle || [chat.title, chat.phone ?? '', chat.id, ...(chat.aliases ?? [])].some(text => text.toLocaleLowerCase().includes(needle));
  };
  return items.flatMap((item): InboxItem[] => {
    if (item.type === 'chat') {
      const chat = item.chat;
      const kindOk = filter === 'all' || (filter === 'people' ? chat.kind === 'personal' : filter === 'standalone' ? chat.kind !== 'personal' : false);
      return kindOk && chatMatches(chat) ? [item] : [];
    }
    if (filter === 'people' || filter === 'standalone') return [];
    const community = item.community;
    const children = community.children.filter(chatMatches);
    const former = community.former.map(group => ({ ...group, chats: group.chats.filter(chatMatches) })).filter(group => group.chats.length);
    const rootOk = chatMatches(community.root);
    // A community shows when its main group or any of its groups match; only the matching groups show under it.
    if (!rootOk && !children.length && !former.length) return [];
    const unfiltered = !needle && !query.state && fixtures === 'both' && when === 'both';
    return [{ type: 'community', community: unfiltered ? community : { ...community, children, former } }];
  });
}

export function resolveChatSender(bots: InboxBot[], chat: Pick<InboxChat, 'kind' | 'bots' | 'former' | 'defaultSender'> | null,
  employer: string, requested: string, remembered: string) {
  const senders = !chat || chat.former ? [] : bots.filter(bot => chat.kind === 'personal' ||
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
