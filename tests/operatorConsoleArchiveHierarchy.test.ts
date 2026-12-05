import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ARCHIVE_CHAT_SORT,
  archiveChatSectionEntries,
  archiveChatSections,
  archiveChatSelectOptions,
  archiveHistoryCandidates,
  managedArchiveGroups,
  sortArchiveChatSections,
  type GroupTreeState
} from '../src/platform/operatorConsole/client/src/pages/archive/archiveHierarchy';

describe('operator console archive hierarchy', () => {
  it('renders archived chats through the groups and communities tree', () => {
    const tree: GroupTreeState = {
      groups: [
        group('community@g.us', 'Launch Community', 'ENROLLED'),
        group('announce@g.us', 'Announcements', 'ENROLLED'),
        group('child@g.us', 'Ops Group', 'ENROLLED'),
        group('retired-child@g.us', 'Retired Ops Group', 'LEFT'),
        group('standalone@g.us', 'Standalone Ops', 'ENROLLED'),
        group('retired-standalone@g.us', 'Retired Standalone Ops', 'LEFT')
      ],
      communities: [{
        community: group('community@g.us', 'Launch Community', 'ENROLLED'),
        announcementGroups: [group('announce@g.us', 'Announcements', 'ENROLLED')],
        childGroups: [
          group('child@g.us', 'Ops Group', 'ENROLLED', ['Scope One']),
          group('retired-child@g.us', 'Retired Ops Group', 'LEFT')
        ]
      }],
      standaloneGroups: [
        group('standalone@g.us', 'Standalone Ops', 'ENROLLED'),
        group('retired-standalone@g.us', 'Retired Standalone Ops', 'LEFT')
      ],
      orphanChildGroups: []
    };

    const sections = archiveChatSections(tree, [
      chat('community@g.us', 'Archive Root Name', { context: 'group' }),
      chat('child@g.us', 'Archive Child Name'),
      chat('retired-child@g.us', 'Archive Retired Child Name', { retired: true }),
      chat('announce@g.us', 'Archive Announcement Name'),
      chat('standalone@g.us', 'Archive Standalone Name'),
      chat('retired-standalone@g.us', 'Archive Retired Standalone Name', { retired: true }),
      chat('missing@g.us', 'Archive Missing Name', { context: 'group' }),
      chat('alice@c.us', 'Alice Example', { context: 'private' })
    ]);

    expect(sections.map((section) => section.title)).toEqual([
      'Communities',
      'Standalone Groups',
      'Retired Standalone Groups',
      'Private Messages',
      'Unclassified Archived Group Chats'
    ]);
    const community = sections[0]?.children?.[0];
    expect(community?.title).toBe('Launch Community');
    expect(community?.children?.map((section) => section.title)).toEqual(['Active', 'Retired Children Groups']);
    expect(community?.children?.[0]?.entries?.map((entry) => [entry.kind, entry.displayName])).toEqual([
      ['Announcement', 'Announcements'],
      ['Child group', 'Ops Group']
    ]);
    expect(community?.children?.[1]?.entries?.[0]).toMatchObject({ kind: 'Child group', displayName: 'Retired Ops Group' });
    expect(sections[1]?.entries?.[0]).toMatchObject({ kind: 'Group', displayName: 'Standalone Ops' });
    expect(sections[2]?.entries?.map((entry) => entry.displayName)).toEqual([
      'Retired Standalone Ops'
    ]);
    expect(sections[3]?.entries?.[0]).toMatchObject({
      kind: 'Private chat',
      displayName: 'Alice Example',
      chatId: 'alice@c.us'
    });
    expect(sections[4]?.entries?.[0]).toMatchObject({
      kind: 'Archived chat',
      displayName: 'Archive Missing Name',
      chatId: 'missing@g.us'
    });
    expect(archiveChatSelectOptions(sections)).toContainEqual({
      value: 'child@g.us',
      label: 'Ops Group / child@g.us'
    });
    expect(archiveChatSectionEntries(sections).map((entry) => entry.chatId)).toEqual([
      'announce@g.us',
      'child@g.us',
      'retired-child@g.us',
      'standalone@g.us',
      'retired-standalone@g.us',
      'alice@c.us',
      'missing@g.us'
    ]);
    expect(archiveChatSectionEntries(sections).map((entry) => entry.chatId)).not.toContain('community@g.us');
  });

  it('does not let an invalid group-registry LID classify a private archive as a group', () => {
    const invalidGroup = group('member@lid', 'member@lid', 'DISCOVERED');
    const sections = archiveChatSections({
      groups: [invalidGroup],
      standaloneGroups: [invalidGroup]
    }, [
      chat('member@lid', 'Member Example', { context: 'private' })
    ]);

    expect(archiveChatSectionEntries(sections)).toEqual([
      expect.objectContaining({
        kind: 'Private chat',
        chatId: 'member@lid',
        displayName: 'Member Example'
      })
    ]);
  });

  it('ignores archive-supplied community fields for matched group placement', () => {
    const tree: GroupTreeState = {
      groups: [group('community@g.us', 'Groups Source Community', 'ENROLLED'), group('child@g.us', 'Groups Source Child', 'ENROLLED')],
      communities: [{
        community: group('community@g.us', 'Groups Source Community', 'ENROLLED'),
        childGroups: [group('child@g.us', 'Groups Source Child', 'ENROLLED')]
      }],
      standaloneGroups: [],
      orphanChildGroups: []
    };

    const sections = archiveChatSections(tree, [{
      chatId: 'child@g.us',
      chatDisplayName: 'Archive Child Name',
      communityDisplayName: 'Legacy Archive Community',
      communityName: 'Legacy Archive Community',
      communityChatId: 'legacy-community@g.us',
      communityId: 'legacy-community'
    }]);

    const communitySection = sections.find((section) => section.key === 'communities');
    expect(sections.map((section) => section.title)).toEqual(['Communities', 'Private Messages']);
    expect(communitySection?.children?.[0]?.title).toBe('Groups Source Community');
    expect(communitySection?.children?.[0]?.children?.[0]?.entries?.[0]).toMatchObject({
      kind: 'Child group',
      displayName: 'Groups Source Child',
      chatId: 'child@g.us'
    });
    expect(JSON.stringify(sections.map((section) => ({
      title: section.title,
      entries: archiveChatSectionEntries([section]).map((entry) => ({
        kind: entry.kind,
        displayName: entry.displayName,
        chatId: entry.chatId
      }))
    })))).not.toContain('Legacy Archive Community');
  });

  it('keeps private messages discoverable when no private chats are archived yet', () => {
    const sections = archiveChatSections({
      groups: [group('group@g.us', 'Ops Group', 'ENROLLED')],
      standaloneGroups: [group('group@g.us', 'Ops Group', 'ENROLLED')]
    }, [
      chat('group@g.us', 'Ops Group', { context: 'group' })
    ]);

    expect(sections.map((section) => section.title)).toEqual([
      'Standalone Groups',
      'Private Messages'
    ]);
    expect(sections[1]).toMatchObject({
      key: 'private',
      entries: []
    });
  });

  it('does not manufacture archived cards without archive documents', () => {
    const sections = archiveChatSections({
      groups: [],
      standaloneGroups: []
    }, []);

    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({
      key: 'private',
      title: 'Private Messages',
      entries: []
    });
  });

  it('sorts archived chats by recent activity by default and keeps missing dates last', () => {
    const sections = archiveChatSections({ groups: [], standaloneGroups: [] }, [
      chat('older@c.us', 'Older', { context: 'private', lastMessageAt: '2026-08-01T10:00:00.000Z' }),
      chat('missing@c.us', 'Missing date', { context: 'private', lastMessageAt: null }),
      chat('newer-z@c.us', 'Zulu tie', { context: 'private', lastMessageAt: '2026-08-12T10:00:00.000Z' }),
      chat('newer-a@c.us', 'Alpha tie', { context: 'private', lastMessageAt: '2026-08-12T10:00:00.000Z' }),
      chat('invalid@c.us', 'Invalid date', { context: 'private', lastMessageAt: 'not-a-date' })
    ]);

    const sorted = sortArchiveChatSections(sections);

    expect(DEFAULT_ARCHIVE_CHAT_SORT).toBe('last-message-desc');
    expect(archiveChatSectionEntries(sorted).map((entry) => entry.chatId)).toEqual([
      'newer-a@c.us',
      'newer-z@c.us',
      'older@c.us',
      'invalid@c.us',
      'missing@c.us'
    ]);
  });

  it('supports oldest-first and name sorting without mutating the hierarchy', () => {
    const sections = archiveChatSections({ groups: [], standaloneGroups: [] }, [
      chat('zulu@c.us', 'Zulu', { context: 'private', lastMessageAt: '2026-08-12T10:00:00.000Z' }),
      chat('alpha@c.us', 'Alpha', { context: 'private', lastMessageAt: '2026-08-01T10:00:00.000Z' }),
      chat('missing@c.us', 'Missing', { context: 'private', lastMessageAt: null })
    ]);
    const originalOrder = archiveChatSectionEntries(sections).map((entry) => entry.chatId);

    expect(archiveChatSectionEntries(sortArchiveChatSections(sections, 'last-message-asc')).map((entry) => entry.chatId)).toEqual([
      'alpha@c.us',
      'zulu@c.us',
      'missing@c.us'
    ]);
    expect(archiveChatSectionEntries(sortArchiveChatSections(sections, 'name-asc')).map((entry) => entry.chatId)).toEqual([
      'alpha@c.us',
      'missing@c.us',
      'zulu@c.us'
    ]);
    expect(archiveChatSectionEntries(sortArchiveChatSections(sections, 'name-desc')).map((entry) => entry.chatId)).toEqual([
      'zulu@c.us',
      'missing@c.us',
      'alpha@c.us'
    ]);
    expect(archiveChatSectionEntries(sections).map((entry) => entry.chatId)).toEqual(originalOrder);
  });

  it('keeps fallback backfill selections limited to discovered and enrolled groups from the same tree', () => {
    const rows = managedArchiveGroups({
      groups: [
        group('discovered@g.us', 'Discovered', 'DISCOVERED'),
        group('100000000000021@lid', 'Not a group', 'DISCOVERED')
      ],
      communities: [{
        community: group('community@g.us', 'Community', 'ENROLLED'),
        childGroups: [group('child@g.us', 'Child', 'ENROLLED'), group('left@g.us', 'Left Child', 'LEFT')]
      }],
      standaloneGroups: [group('standalone@g.us', 'Standalone', 'ENROLLED')]
    });

    expect(rows.map((row) => [row.section, row.displayName, row.chatId])).toEqual([
      ['Community', 'Child', 'child@g.us'],
      ['Managed Groups', 'Discovered', 'discovered@g.us'],
      ['Standalone Groups', 'Standalone', 'standalone@g.us']
    ]);
  });

  it('separates scoped and unscoped history candidates for backfill selection', () => {
    const rows = archiveHistoryCandidates([
      {
        chatId: 'scoped@g.us',
        chatDisplayName: 'Scoped Group',
        context: 'group',
        category: 'scoped',
        scoped: true,
        scopes: [{ id: 'scope-1', name: 'Scope One' }],
        ledgerMessageCount: 10,
        archivedMessageCount: 2
      },
      {
        chatId: 'unmanaged@g.us',
        chatDisplayName: 'Unmanaged Group',
        context: 'group',
        category: 'unmanaged-group',
        scoped: false,
        scopes: [],
        ledgerMessageCount: 4,
        archivedMessageCount: 0
      },
      {
        chatId: 'alice@c.us',
        chatDisplayName: 'Alice',
        context: 'private',
        category: 'private',
        scoped: false,
        scopes: [],
        ledgerMessageCount: 1,
        archivedMessageCount: 0
      }
    ], null);

    expect(rows.map((row) => [row.section, row.displayName, row.scoped, row.kind, row.ledgerMessageCount])).toEqual([
      ['Conversations covered by Shared Settings', 'Scoped Group', true, 'Group', 10],
      ['Unmanaged Group Chats', 'Unmanaged Group', false, 'Unmanaged group', 4],
      ['Private Messages', 'Alice', false, 'Private chat', 1]
    ]);
  });
});

function group(chatId: string, displayName: string, enrollmentStatus: string, scopes: string[] = []) {
  return {
    chatId,
    displayName,
    enrollmentStatus,
    scopes: scopes.map((name) => ({ id: name.toLowerCase().replace(/\s+/g, '-'), name }))
  };
}

function chat(chatId: string, chatDisplayName: string, extra: Record<string, unknown> = {}) {
  return {
    chatId,
    chatDisplayName,
    archivedMessageCount: 3,
    ...extra
  };
}
