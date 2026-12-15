export type ArchiveGroupKind = 'Announcement' | 'Child group' | 'Group' | 'Orphan child' | 'Private chat' | 'Archived chat' | 'Group without a Bot Profile' | 'Unmanaged group';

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
  scoped: boolean;
  category?: string | undefined;
  archivedMessageCount?: number | undefined;
  ledgerMessageCount?: number | undefined;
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
  entries?: ArchiveChatEntry[] | undefined;
  children?: ArchiveChatSection[] | undefined;
}

export type ArchiveChatSort = 'last-message-desc' | 'last-message-asc' | 'name-asc' | 'name-desc';

export const DEFAULT_ARCHIVE_CHAT_SORT: ArchiveChatSort = 'last-message-desc';

export function managedArchiveGroups(tree: GroupTreeState | null): ManagedArchiveGroup[] {
  if (!tree) {
    return [];
  }
  const rows = new Map<string, ManagedArchiveGroup>();
  const add = (group: GroupSummary | undefined, kind: string, section: string) => {
    if (!group?.chatId || !isGroupChatId(group.chatId) || !['DISCOVERED', 'ENROLLED'].includes(group.enrollmentStatus ?? '')) {
      return;
    }
    rows.set(group.chatId, {
      chatId: group.chatId,
      displayName: displayNameForGroup(group),
      kind,
      section,
      scopes: scopeLabels(group),
      scoped: scopeLabels(group).length > 0,
      category: scopeLabels(group).length > 0 ? 'scoped' : 'unscoped-managed'
    });
  };

  for (const node of tree.communities ?? []) {
    const communityName = displayNameForGroup(node.community);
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

export function archiveHistoryCandidates(
  candidates: unknown,
  tree: GroupTreeState | null
): ManagedArchiveGroup[] {
  const candidateRows = arrayFromUnknown(candidates)
    .map(recordFromUnknown)
    .map(historyCandidateFromRecord)
    .filter((entry): entry is ManagedArchiveGroup => Boolean(entry));
  const candidateChatIds = new Set(candidateRows.map((entry) => entry.chatId));
  const fallbackRows = managedArchiveGroups(tree)
    .filter((entry) => !candidateChatIds.has(entry.chatId));
  return [
    ...candidateRows,
    ...fallbackRows
  ].sort(compareManagedArchiveGroups);
}

export function archiveChatSections(
  tree: GroupTreeState,
  chats: Array<Record<string, unknown>>
): ArchiveChatSection[] {
  const chatById = indexedArchiveChats(chats);
  const usedChatIds = new Set<string>();
  const sections: ArchiveChatSection[] = [];
  const communitySections: ArchiveChatSection[] = [];

  for (const node of tree.communities ?? []) {
    if (node.community.chatId) {
      usedChatIds.add(node.community.chatId);
    }
    const communityEntries = [
      ...(node.announcementGroups ?? []).map((group) => archiveEntryForGroup(group, 'Announcement', chatById, usedChatIds)),
      ...(node.childGroups ?? []).map((group) => archiveEntryForGroup(group, 'Child group', chatById, usedChatIds))
    ].filter((entry): entry is ArchiveChatEntry => Boolean(entry));
    const activeEntries = communityEntries.filter((entry) => !isRetiredEntry(entry));
    const retiredEntries = communityEntries.filter(isRetiredEntry);
    const children: ArchiveChatSection[] = [];
    if (activeEntries.length > 0) {
      children.push({ key: `community:${node.community.chatId}:active`, title: 'Active', entries: activeEntries });
    }
    if (retiredEntries.length > 0) {
      children.push({ key: `community:${node.community.chatId}:retired`, title: 'Retired Children Groups', entries: retiredEntries });
    }
    if (children.length > 0) {
      communitySections.push({
        key: `community:${node.community.chatId}`,
        title: displayNameForGroup(node.community),
        children
      });
    }
  }
  if (communitySections.length > 0) {
    sections.push({ key: 'communities', title: 'Communities', children: communitySections });
  }

  const standaloneEntries = archiveEntriesForGroups(tree.standaloneGroups ?? [], 'Group', chatById, usedChatIds);
  const orphanEntries = archiveEntriesForGroups(tree.orphanChildGroups ?? [], 'Orphan child', chatById, usedChatIds);
  const otherTreeEntries = archiveEntriesForGroups(tree.groups ?? [], 'Group', chatById, usedChatIds);
  const nonCommunityTreeEntries = [...standaloneEntries, ...orphanEntries, ...otherTreeEntries];
  const activeStandaloneEntries = nonCommunityTreeEntries.filter((entry) => !isRetiredEntry(entry));
  const retiredStandaloneEntries = nonCommunityTreeEntries.filter(isRetiredEntry);
  if (activeStandaloneEntries.length > 0) {
    sections.push({ key: 'standalone', title: 'Standalone Groups', entries: activeStandaloneEntries.sort(compareArchiveEntries) });
  }

  const allRetiredStandaloneEntries = retiredStandaloneEntries.sort(compareArchiveEntries);
  if (allRetiredStandaloneEntries.length > 0) {
    sections.push({ key: 'retired-standalone', title: 'Retired Standalone Groups', entries: allRetiredStandaloneEntries });
  }

  const unmatchedChats = [...chatById.entries()]
    .filter(([chatId]) => !usedChatIds.has(chatId))
    .sort(([leftChatId, leftChat], [rightChatId, rightChat]) =>
      displayNameForArchivedChat(leftChat, leftChatId).localeCompare(displayNameForArchivedChat(rightChat, rightChatId)) ||
      leftChatId.localeCompare(rightChatId)
    );
  const privateEntries = unmatchedChats
    .filter(([chatId, chat]) => isPrivateArchiveChat(chatId, chat))
    .map(([chatId, chat]) => archiveEntryForUnmatchedChat(chatId, chat, 'Private chat'))
    .sort(compareArchiveEntries);
  sections.push({
    key: 'private',
    title: 'Private Messages',
    entries: privateEntries
  });

  const unclassifiedEntries = unmatchedChats
    .filter(([chatId, chat]) => !isPrivateArchiveChat(chatId, chat) && isGroupArchiveChat(chatId, chat))
    .map(([chatId, chat]) => archiveEntryForUnmatchedChat(chatId, chat, 'Archived chat'))
    .sort(compareArchiveEntries);
  if (unclassifiedEntries.length > 0) {
    sections.push({ key: 'unclassified', title: 'Unclassified Archived Group Chats', entries: unclassifiedEntries });
  }

  return sections;
}

export function archiveChatSelectOptions(sections: ArchiveChatSection[]): Array<{ value: string; label: string }> {
  return archiveChatSectionEntries(sections)
    .map((entry) => ({
      value: entry.chatId,
      label: `${entry.displayName} / ${entry.chatId}`
    }));
}

export function sortArchiveChatSections(
  sections: ArchiveChatSection[],
  sort: ArchiveChatSort = DEFAULT_ARCHIVE_CHAT_SORT
): ArchiveChatSection[] {
  return sections.map((section) => ({
    ...section,
    ...(section.entries
      ? { entries: [...section.entries].sort((left, right) => compareArchiveEntriesBy(sort, left, right)) }
      : {}),
    ...(section.children
      ? { children: sortArchiveChatSections(section.children, sort) }
      : {})
  }));
}

export function archiveChatSectionEntries(sections: ArchiveChatSection[]): ArchiveChatEntry[] {
  return sections.flatMap((section) => [
    ...(section.entries ?? []),
    ...archiveChatSectionEntries(section.children ?? [])
  ]);
}

export interface ArchiveDirectoryGroup {
  key: string;
  title: string;
  active: ArchiveChatEntry[];
  former: ArchiveChatEntry[];
}

/** Project the hierarchy into named, one-level list sections for the archive directory. */
export function archiveDirectoryGroups(sections: ArchiveChatSection[], sort: ArchiveChatSort): ArchiveDirectoryGroup[] {
  const result = new Map<string, ArchiveDirectoryGroup>();
  const append = (key: string, title: string, entries: ArchiveChatEntry[]) => {
    if (!entries.length) return;
    const group = result.get(key) ?? { key, title, active: [], former: [] };
    for (const entry of entries) (isRetiredEntry(entry) ? group.former : group.active).push(entry);
    result.set(key, group);
  };
  for (const section of sections) {
    if (section.key === 'communities') {
      for (const community of section.children ?? []) {
        append(community.key, community.title, archiveChatSectionEntries([community]));
      }
    } else {
      const standalone = section.key === 'standalone' || section.key === 'retired-standalone';
      append(standalone ? 'standalone' : section.key, standalone ? 'Standalone groups' : section.title, archiveChatSectionEntries([section]));
    }
  }
  for (const group of result.values()) {
    group.active.sort((left, right) => compareArchiveEntriesBy(sort, left, right));
    group.former.sort((left, right) => compareArchiveEntriesBy(sort, left, right));
  }
  return [...result.values()];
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
  if (!isGroupChatId(group.chatId)) {
    return null;
  }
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

function archiveEntryForUnmatchedChat(
  chatId: string,
  chat: Record<string, unknown>,
  kind: ArchiveGroupKind
): ArchiveChatEntry {
  return {
    key: chatId,
    chatId,
    displayName: displayNameForArchivedChat(chat, chatId),
    kind,
    chat,
    scopes: []
  };
}

function historyCandidateFromRecord(candidate: Record<string, unknown>): ManagedArchiveGroup | null {
  const chatId = stringFromUnknown(candidate.chatId).trim();
  if (!chatId) {
    return null;
  }
  const category = stringFromUnknown(candidate.category).trim();
  const context = stringFromUnknown(candidate.context).trim().toLowerCase();
  const scopes = scopeLabelsFromCandidate(candidate.scopes);
  const scoped = candidate.scoped === true || scopes.length > 0;
  return {
    chatId,
    displayName: displayNameForArchivedChat(candidate, chatId),
    kind: historyCandidateKind(category, context, scoped),
    section: historyCandidateSection(category, context, scoped),
    scopes,
    scoped,
    category,
    archivedMessageCount: numberFromUnknown(candidate.archivedMessageCount),
    ledgerMessageCount: numberFromUnknown(candidate.ledgerMessageCount)
  };
}

function isRetiredEntry(entry: ArchiveChatEntry): boolean {
  return entry.chat.retired === true || entry.group?.enrollmentStatus === 'LEFT';
}

function isGroupArchiveChat(chatId: string, chat: Record<string, unknown>): boolean {
  const context = stringFromUnknown(chat.context).trim().toLowerCase();
  return context === 'group' || isGroupChatId(chatId);
}

function isGroupChatId(chatId: string): boolean {
  return chatId.trim().toLowerCase().endsWith('@g.us');
}

function isPrivateArchiveChat(chatId: string, chat: Record<string, unknown>): boolean {
  const context = stringFromUnknown(chat.context).trim().toLowerCase();
  return context === 'private' || (!chatId.endsWith('@g.us') && !isGroupArchiveChat(chatId, chat));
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

function scopeLabelsFromCandidate(value: unknown): string[] {
  return arrayFromUnknown(value)
    .map(recordFromUnknown)
    .map((scope) => stringFromUnknown(scope.name).trim() || stringFromUnknown(scope.id).trim())
    .filter(Boolean);
}

function historyCandidateKind(category: string, context: string, scoped: boolean): string {
  if (context === 'private' || category === 'private') {
    return 'Private chat';
  }
  if (category === 'unmanaged-group') {
    return 'Unmanaged group';
  }
  if (!scoped) {
    return 'Group without a Bot Profile';
  }
  return 'Group';
}

function historyCandidateSection(category: string, context: string, scoped: boolean): string {
  if (context === 'private' || category === 'private') {
    return 'Private Messages';
  }
  if (category === 'unmanaged-group') {
    return 'Unmanaged Group Chats';
  }
  if (!scoped) {
    return 'Managed groups without a Bot Profile';
  }
  return 'Conversations covered by a Bot Profile';
}

function compareManagedArchiveGroups(left: ManagedArchiveGroup, right: ManagedArchiveGroup): number {
  return managedArchiveGroupSortOrder(left) - managedArchiveGroupSortOrder(right) ||
    left.section.localeCompare(right.section) ||
    left.displayName.localeCompare(right.displayName) ||
    left.chatId.localeCompare(right.chatId);
}

function managedArchiveGroupSortOrder(group: ManagedArchiveGroup): number {
  switch (group.category) {
    case 'scoped':
      return 0;
    case 'unscoped-managed':
      return 1;
    case 'unmanaged-group':
      return 2;
    case 'private':
      return 3;
    default:
      return group.scoped ? 0 : 1;
  }
}

function compareArchiveEntries(left: ArchiveChatEntry, right: ArchiveChatEntry): number {
  return left.displayName.localeCompare(right.displayName) || left.chatId.localeCompare(right.chatId);
}

export function compareArchiveEntriesBy(
  sort: ArchiveChatSort,
  left: ArchiveChatEntry,
  right: ArchiveChatEntry
): number {
  if (sort === 'name-asc') {
    return compareArchiveEntries(left, right);
  }
  if (sort === 'name-desc') {
    return right.displayName.localeCompare(left.displayName) || left.chatId.localeCompare(right.chatId);
  }

  const leftTimestamp = archiveChatTimestamp(left.chat.lastMessageAt);
  const rightTimestamp = archiveChatTimestamp(right.chat.lastMessageAt);
  if (leftTimestamp === null || rightTimestamp === null) {
    if (leftTimestamp === null && rightTimestamp !== null) {
      return 1;
    }
    if (leftTimestamp !== null && rightTimestamp === null) {
      return -1;
    }
  } else if (leftTimestamp !== rightTimestamp) {
    return sort === 'last-message-desc'
      ? rightTimestamp - leftTimestamp
      : leftTimestamp - rightTimestamp;
  }
  return compareArchiveEntries(left, right);
}

function archiveChatTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? timestamp : null;
}

function arrayFromUnknown(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function recordFromUnknown(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function numberFromUnknown(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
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
