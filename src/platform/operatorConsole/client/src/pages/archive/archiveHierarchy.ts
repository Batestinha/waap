export type ArchiveGroupKind = 'Community' | 'Announcement' | 'Child group' | 'Group' | 'Orphan child' | 'Archived chat';

export interface GroupTreeState {
  groups?: GroupSummary[] | undefined;
  communities?: CommunityNode[] | undefined;
  standaloneGroups?: GroupSummary[] | undefined;
  orphanChildGroups?: GroupSummary[] | undefined;
}

export interface CommunityNode {
  community: GroupSummary;
  announcementGroups?: GroupSummary[] | undefined;
  childGroups?: GroupSummary[] | undefined;
}

export interface GroupSummary {
  chatId: string;
  displayName?: string | undefined;
  enrollmentStatus?: string | undefined;
  managementMode?: string | undefined;
  scopes?: Array<{ id?: string | undefined; name?: string | undefined; kind?: string | undefined }> | undefined;
}

export interface ManagedArchiveGroup {
  chatId: string;
  displayName: string;
  kind: string;
  section: string;
  scopes: string[];
}

export interface ArchiveChatEntry {
  key: string;
  chatId: string;
  displayName: string;
  kind: ArchiveGroupKind;
  chat: Record<string, unknown>;
  scopes: string[];
  group?: GroupSummary | undefined;
}

export interface ArchiveChatSection {
  key: string;
  title: string;
  entries: ArchiveChatEntry[];
}

export function managedArchiveGroups(tree: GroupTreeState | null): ManagedArchiveGroup[] {
  if (!tree) {
    return [];
  }
  const rows = new Map<string, ManagedArchiveGroup>();
  const add = (group: GroupSummary | undefined, kind: string, section: string) => {
    if (!group?.chatId || group.enrollmentStatus !== 'ENROLLED') {
      return;
    }
    rows.set(group.chatId, {
      chatId: group.chatId,
      displayName: displayNameForGroup(group),
      kind,
      section,
      scopes: scopeLabels(group)
    });
  };

  for (const node of tree.communities ?? []) {
    const communityName = displayNameForGroup(node.community);
    add(node.community, 'Community', communityName);
    for (const group of node.announcementGroups ?? []) {
      add(group, 'Announcement', communityName);
    }
    for (const group of node.childGroups ?? []) {
      add(group, 'Group', communityName);
    }
  }
  for (const group of tree.standaloneGroups ?? []) {
    add(group, 'Group', 'Standalone Groups');
  }
  for (const group of tree.orphanChildGroups ?? []) {
    add(group, 'Group', 'Orphaned Community Children');
  }
  for (const group of tree.groups ?? []) {
    if (!rows.has(group.chatId)) {
      add(group, 'Group', 'Managed Groups');
    }
  }

  return [...rows.values()].sort((left, right) =>
    left.section.localeCompare(right.section) ||
    left.displayName.localeCompare(right.displayName) ||
    left.chatId.localeCompare(right.chatId)
  );
}

export function archiveChatSections(tree: GroupTreeState, chats: Array<Record<string, unknown>>): ArchiveChatSection[] {
  const chatById = indexedArchiveChats(chats);
  const usedChatIds = new Set<string>();
  const sections: ArchiveChatSection[] = [];

  for (const node of tree.communities ?? []) {
    const entries = [
      archiveEntryForGroup(node.community, 'Community', chatById, usedChatIds),
      ...(node.announcementGroups ?? []).map((group) => archiveEntryForGroup(group, 'Announcement', chatById, usedChatIds)),
      ...(node.childGroups ?? []).map((group) => archiveEntryForGroup(group, 'Child group', chatById, usedChatIds))
    ].filter((entry): entry is ArchiveChatEntry => Boolean(entry));
    if (entries.length > 0) {
      sections.push({
        key: `community:${node.community.chatId}`,
        title: displayNameForGroup(node.community),
        entries
      });
    }
  }

  const standaloneEntries = archiveEntriesForGroups(tree.standaloneGroups ?? [], 'Group', chatById, usedChatIds);
  if (standaloneEntries.length > 0) {
    sections.push({ key: 'standalone', title: 'Standalone Groups', entries: standaloneEntries });
  }

  const orphanEntries = archiveEntriesForGroups(tree.orphanChildGroups ?? [], 'Orphan child', chatById, usedChatIds);
  if (orphanEntries.length > 0) {
    sections.push({ key: 'orphan', title: 'Orphaned Community Children', entries: orphanEntries });
  }

  const otherTreeEntries = archiveEntriesForGroups(tree.groups ?? [], 'Group', chatById, usedChatIds);
  if (otherTreeEntries.length > 0) {
    sections.push({ key: 'other-groups', title: 'Other Groups', entries: otherTreeEntries });
  }

  const unmatchedEntries = [...chatById.entries()]
    .filter(([chatId]) => !usedChatIds.has(chatId))
    .map(([chatId, chat]) => archiveEntryForUnmatchedChat(chatId, chat))
    .sort(compareArchiveEntries);
  if (unmatchedEntries.length > 0) {
    sections.push({ key: 'unmatched', title: 'Not in Groups & Communities', entries: unmatchedEntries });
  }

  return sections;
}

export function archiveChatSelectOptions(sections: ArchiveChatSection[]): Array<{ value: string; label: string }> {
  return sections
    .flatMap((section) => section.entries)
    .map((entry) => ({
      value: entry.chatId,
      label: `${entry.displayName} / ${entry.chatId}`
    }));
}

function archiveEntriesForGroups(
  groups: GroupSummary[],
  kind: ArchiveGroupKind,
  chatById: Map<string, Record<string, unknown>>,
  usedChatIds: Set<string>
): ArchiveChatEntry[] {
  return groups
    .map((group) => archiveEntryForGroup(group, kind, chatById, usedChatIds))
    .filter((entry): entry is ArchiveChatEntry => Boolean(entry))
    .sort(compareArchiveEntries);
}

function archiveEntryForGroup(
  group: GroupSummary,
  kind: ArchiveGroupKind,
  chatById: Map<string, Record<string, unknown>>,
  usedChatIds: Set<string>
): ArchiveChatEntry | null {
  const chat = chatById.get(group.chatId);
  if (!chat || usedChatIds.has(group.chatId)) {
    return null;
  }
  usedChatIds.add(group.chatId);
  return {
    key: group.chatId,
    chatId: group.chatId,
    displayName: displayNameForGroup(group),
    kind,
    chat,
    scopes: scopeLabels(group),
    group
  };
}

function archiveEntryForUnmatchedChat(chatId: string, chat: Record<string, unknown>): ArchiveChatEntry {
  return {
    key: chatId,
    chatId,
    displayName: displayNameForArchivedChat(chat, chatId),
    kind: 'Archived chat',
    chat,
    scopes: []
  };
}

function indexedArchiveChats(chats: Array<Record<string, unknown>>): Map<string, Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown>>();
  for (const chat of chats) {
    const chatId = stringFromUnknown(chat.chatId).trim();
    if (chatId) {
      rows.set(chatId, chat);
    }
  }
  return rows;
}

function displayNameForGroup(group: GroupSummary): string {
  return group.displayName?.trim() || group.chatId;
}

function displayNameForArchivedChat(chat: Record<string, unknown>, chatId: string): string {
  return stringFromUnknown(
    chat.chatDisplayName ??
    chat.groupDisplayName ??
    chat.displayName ??
    chat.name ??
    chat.title
  ).trim() || chatId || 'Archived chat';
}

function scopeLabels(group: GroupSummary): string[] {
  return (group.scopes ?? [])
    .map((scope) => scope.name?.trim() || scope.id?.trim() || '')
    .filter(Boolean);
}

function compareArchiveEntries(left: ArchiveChatEntry, right: ArchiveChatEntry): number {
  return left.displayName.localeCompare(right.displayName) || left.chatId.localeCompare(right.chatId);
}

function stringFromUnknown(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}
