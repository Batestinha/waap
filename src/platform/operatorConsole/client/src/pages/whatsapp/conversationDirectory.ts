import {
  ConversationAvatar, ChatList as SharedChatList, archiveCopy, whatsAppPlainText,
  ConversationSplitPane, useChatAvatarRefresh, useConversationSplit, type ChatAvatarUpdate,
  type ArchiveReactionRequest, type ArchiveSelectionChange, type ArchiveTranscriptActions,
  type ChatListBlock, type ChatListEntry, type ChatListRowAction, type ChatListTag, type LastMessagePreview
} from "@topomare/archive-ui";
/** The shared conversation list (the members' archive draws the same rows), for the Chats composer's adapter. */
export {
  ConversationAvatar, SharedChatList, archiveCopy, whatsAppPlainText,
  ConversationSplitPane, useChatAvatarRefresh, useConversationSplit, type ChatAvatarUpdate,
  type ArchiveReactionRequest, type ArchiveSelectionChange, type ArchiveTranscriptActions,
  type ChatListBlock, type ChatListEntry, type ChatListRowAction, type ChatListTag
};
export interface ConversationEntry {
  id: string;
  title: string;
  kind: 'personal' | 'group' | 'community';
  parentId?: string | undefined;
  parentName?: string | undefined;
  avatarDataUrl?: string | undefined;
  lastMessage?: LastMessagePreview | undefined;
  messageCount: number;
  lastMessageAt: string | null;
  dismantled?: boolean | undefined;
  historical?: { parentId: string; label: string } | undefined;
  ignored?: boolean | undefined;
  departure?: 'left' | 'removed' | 'unknown' | undefined;
  searchText: string;
  /** Correlations supplied by the persisted identity authority, never inferred from labels. */
  aliases?: string[] | undefined;
}

/** Legacy retirements have an enrollment decision but no WhatsApp event explaining the departure. */
export function groupDeparture(group: {
  enrollmentStatus: string;
  whatsAppDeparture?: 'LEFT' | 'REMOVED' | 'UNKNOWN' | undefined;
  membershipObservedAt?: string | undefined;
}): ConversationEntry['departure'] {
  if (group.whatsAppDeparture === 'LEFT') return 'left';
  if (group.whatsAppDeparture === 'REMOVED') return 'removed';
  if (group.whatsAppDeparture === 'UNKNOWN' || (!group.membershipObservedAt && group.enrollmentStatus === 'LEFT')) return 'unknown';
  return undefined;
}

/** A chat title for people: WhatsApp addresses become phone numbers or a plain placeholder. */
export function readableChatTitle(title: string, id: string): string {
  const text = title.trim();
  if (text && text !== id && !/^[^\s@]+@(s\.whatsapp\.net|c\.us|lid|g\.us)$/.test(text)) return text;
  const [user = '', server = ''] = (text || id).split('@');
  if (server === 's.whatsapp.net' || server === 'c.us') return `+${user.split(':')[0]}`;
  if (server === 'g.us') return 'Unnamed group';
  if (server === 'lid') return 'Unknown contact';
  return text || id;
}

export function conversationMatchesFilter(entry: ConversationEntry, filter: string): boolean {
  if (filter === 'dismantled') return Boolean(entry.dismantled);
  if (filter === 'ignored') return Boolean(entry.ignored);
  if (filter === 'left' || filter === 'removed' || filter === 'unknown') {
    return entry.departure === filter;
  }
  if (entry.ignored) return false;
  if (filter === 'all') return true;
  if (filter === 'community') return entry.kind === 'community' || Boolean(entry.parentId);
  if (filter === 'standalone') return entry.kind === 'group' && !entry.parentId;
  return entry.kind === filter;
}

/** Merge physical chats by address. A subgroup remains a chat, never a new scope. */
export function conversationDirectory(sources: ReadonlyArray<ReadonlyArray<ConversationEntry>>): ConversationEntry[] {
  const addresses = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const source of sources) for (const entry of source) {
    if (entry.id.endsWith('@g.us')) continue;
    for (const alias of entry.aliases ?? []) {
      if (alias.endsWith('@g.us')) continue;
      const previous = addresses.get(alias);
      if (previous && previous !== entry.id) conflicts.add(alias);
      else addresses.set(alias, entry.id);
    }
  }
  const found = new Map<string, ConversationEntry>();
  for (const source of sources) for (const candidate of source) {
    // Retained discovery rows can contain private addresses. Their WhatsApp
    // address, rather than an old registry category, determines the chat kind.
    const id = candidate.id.endsWith('@g.us') || conflicts.has(candidate.id) ? candidate.id : addresses.get(candidate.id) ?? candidate.id;
    const item = { ...candidate, id, title: candidate.title === candidate.id ? id : candidate.title,
      kind: candidate.id.endsWith('@g.us') ? candidate.kind === 'community' ? 'community' as const : 'group' as const : 'personal' as const };
    const previous = found.get(item.id);
    found.set(item.id, previous ? {
      ...previous, ...item,
      title: item.title === item.id ? previous.title : item.title,
      messageCount: Math.max(previous.messageCount, item.messageCount),
      avatarDataUrl: item.avatarDataUrl ?? previous.avatarDataUrl,
      lastMessage: !item.lastMessage || (previous.lastMessage && previous.lastMessage.sentAt > item.lastMessage.sentAt) ? previous.lastMessage : item.lastMessage,
      lastMessageAt: [previous.lastMessageAt, item.lastMessageAt].filter((date): date is string => Boolean(date)).sort().at(-1) ?? null,
      searchText: `${previous.searchText} ${item.searchText}`
    } : item);
  }
  return [...found.values()].sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '') || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

export function conversationSections(visible: ConversationEntry[], directory = visible) {
  type Section = { id: string; title: string; entry: ConversationEntry; children: ConversationEntry[]; historical: Map<string, ConversationEntry[]> };
  const sections = new Map<string, Section>();
  for (const item of visible) {
    const parentId = item.dismantled ? item.historical?.parentId : item.parentId;
    const id = parentId ?? item.id;
    let section = sections.get(id);
    if (!section) {
      const entry = directory.find(candidate => candidate.id === id) ?? { ...item, id, title: item.parentName ?? 'Community',
        kind: 'community' as const, lastMessage: undefined, messageCount: 0, lastMessageAt: null, parentId: undefined, parentName: undefined };
      section = { id, title: entry.title, entry, children: [], historical: new Map() };
      sections.set(id, section);
    }
    if (parentId && item.dismantled && item.historical) {
      const rows = section.historical.get(item.historical.label) ?? [];
      rows.push(item);
      section.historical.set(item.historical.label, rows);
    } else if (parentId) section.children.push(item);
  }
  const latest = (section: Section) => [section.entry, ...section.children, ...[...section.historical.values()].flat()]
    .map(item => item.lastMessageAt ?? '').sort().at(-1) ?? '';
  return [...sections.values()].sort((a, b) => latest(b).localeCompare(latest(a)) || a.title.localeCompare(b.title));
}

export function conversationAddress(text: string) {
  const value = text.trim();
  if (/^\d+@lid$/i.test(value)) return value.toLowerCase();
  if (/^[1-9]\d{5,14}@(s\.whatsapp\.net|c\.us)$/i.test(value)) return value.toLowerCase();
  if (!/^\+?[\d(). -]+$/.test(value)) return '';
  const phone = value.replace(/\D/g, '');
  return /^[1-9]\d{5,14}$/.test(phone) ? `${phone}@s.whatsapp.net` : '';
}
