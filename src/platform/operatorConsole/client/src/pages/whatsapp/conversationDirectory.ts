export interface ConversationEntry {
  id: string;
  title: string;
  kind: 'personal' | 'group' | 'community';
  parentId?: string | undefined;
  parentName?: string | undefined;
  messageCount: number;
  lastMessageAt: string | null;
  retired?: boolean | undefined;
  searchText: string;
}

/** Merge physical chats by address. A subgroup remains a chat, never a new scope. */
export function conversationDirectory(sources: ReadonlyArray<ReadonlyArray<ConversationEntry>>): ConversationEntry[] {
  const found = new Map<string, ConversationEntry>();
  for (const source of sources) for (const item of source) {
    const previous = found.get(item.id);
    found.set(item.id, previous ? {
      ...previous, ...item,
      title: item.title === item.id ? previous.title : item.title,
      messageCount: Math.max(previous.messageCount, item.messageCount),
      lastMessageAt: [previous.lastMessageAt, item.lastMessageAt].filter((date): date is string => Boolean(date)).sort().at(-1) ?? null,
      searchText: `${previous.searchText} ${item.searchText}`
    } : item);
  }
  return [...found.values()].sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '') || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}
