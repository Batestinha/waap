import { describe, expect, it } from 'vitest';
import {
  archiveChatSections,
  archiveChatSelectOptions,
  managedArchiveGroups,
  type GroupTreeState
} from '../src/platform/operatorConsole/client/src/pages/archive/archiveHierarchy';

describe('operator console archive hierarchy', () => {
  it('renders archived chats through the groups and communities tree', () => {
    const tree: GroupTreeState = {
      groups: [
        group('community@g.us', 'Launch Community', 'ENROLLED'),
        group('announce@g.us', 'Announcements', 'ENROLLED'),
        group('child@g.us', 'Ops Group', 'ENROLLED'),
        group('standalone@g.us', 'Standalone Ops', 'LEFT'),
        group('orphan@g.us', 'Orphan Ops', 'ENROLLED')
      ],
      communities: [{
        community: group('community@g.us', 'Launch Community', 'ENROLLED'),
        announcementGroups: [group('announce@g.us', 'Announcements', 'ENROLLED')],
        childGroups: [group('child@g.us', 'Ops Group', 'ENROLLED', ['Scope One'])]
      }],
      standaloneGroups: [group('standalone@g.us', 'Standalone Ops', 'LEFT')],
      orphanChildGroups: [group('orphan@g.us', 'Orphan Ops', 'ENROLLED')]
    };

    const sections = archiveChatSections(tree, [
      chat('child@g.us', 'Archive Child Name'),
      chat('announce@g.us', 'Archive Announcement Name'),
      chat('standalone@g.us', 'Archive Standalone Name', { retired: true }),
      chat('orphan@g.us', 'Archive Orphan Name'),
      chat('missing@g.us', 'Archive Missing Name')
    ]);

    expect(sections.map((section) => section.title)).toEqual([
      'Launch Community',
      'Standalone Groups',
      'Orphaned Community Children',
      'Not in Groups & Communities'
    ]);
    expect(sections[0]?.entries.map((entry) => [entry.kind, entry.displayName])).toEqual([
      ['Announcement', 'Announcements'],
      ['Child group', 'Ops Group']
    ]);
    expect(sections[1]?.entries[0]).toMatchObject({ kind: 'Group', displayName: 'Standalone Ops' });
    expect(sections[2]?.entries[0]).toMatchObject({ kind: 'Orphan child', displayName: 'Orphan Ops' });
    expect(sections[3]?.entries[0]).toMatchObject({ kind: 'Archived chat', displayName: 'Archive Missing Name' });
    expect(archiveChatSelectOptions(sections)).toContainEqual({
      value: 'child@g.us',
      label: 'Ops Group / child@g.us'
    });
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

    expect(sections).toHaveLength(1);
    expect(sections[0]?.title).toBe('Groups Source Community');
    expect(sections[0]?.entries[0]).toMatchObject({
      kind: 'Child group',
      displayName: 'Groups Source Child',
      chatId: 'child@g.us'
    });
    expect(JSON.stringify(sections.map((section) => ({
      title: section.title,
      entries: section.entries.map((entry) => ({
        kind: entry.kind,
        displayName: entry.displayName,
        chatId: entry.chatId
      }))
    })))).not.toContain('Legacy Archive Community');
  });

  it('keeps backfill selections limited to enrolled groups from the same tree', () => {
    const rows = managedArchiveGroups({
      communities: [{
        community: group('community@g.us', 'Community', 'ENROLLED'),
        childGroups: [group('child@g.us', 'Child', 'ENROLLED'), group('left@g.us', 'Left Child', 'LEFT')]
      }],
      standaloneGroups: [group('standalone@g.us', 'Standalone', 'ENROLLED')]
    });

    expect(rows.map((row) => [row.section, row.displayName, row.chatId])).toEqual([
      ['Community', 'Child', 'child@g.us'],
      ['Community', 'Community', 'community@g.us'],
      ['Standalone Groups', 'Standalone', 'standalone@g.us']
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
