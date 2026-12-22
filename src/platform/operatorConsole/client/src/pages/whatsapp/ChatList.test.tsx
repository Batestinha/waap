import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { CrewInbox, InboxChat } from '../../../../crewInboxContract';
import { ChatList, chatListEntry, directoryRows } from './ChatList';
import { sessionDrafts } from '../../app/sessionDrafts';

const chat: InboxChat = {
  id: '123@g.us', kind: 'group', title: 'Book club', lastMessageAt: null, messageCount: 0,
  bots: [], fixture: false, former: false, dismantled: false, ignored: false
};

it('leaves browser unread available until the account reports a count or manual mark', () => {
  expect(chatListEntry({ ...chat, unreadCount: null })).toMatchObject({ unreadCount: undefined, markedUnread: undefined });
  expect(chatListEntry({ ...chat, unreadCount: null, markedUnread: false })).toMatchObject({ unreadCount: undefined, markedUnread: undefined });
  expect(chatListEntry({ ...chat, unreadCount: 0, markedUnread: false })).toMatchObject({ unreadCount: 0, markedUnread: false });
  expect(chatListEntry({ ...chat, unreadCount: null, markedUnread: true })).toMatchObject({ unreadCount: undefined, markedUnread: true });
  expect(chatListEntry({ ...chat, former: true, unreadCount: 7, markedUnread: true, mentioned: true }))
    .toMatchObject({ unreadCount: 0, markedUnread: false, mentioned: false });
});

it('shows a stored draft for an alternate sender and hides it after a local clear', () => {
  const row: InboxChat = { ...chat, actionBindingId: 'primary',
    drafts: [{ runtimeBindingId: 'alternate', chatId: chat.id, text: 'Stored draft', updatedAt: 12 }] };
  try {
    expect(chatListEntry(row).draft).toBe('Stored draft');
    sessionDrafts.markComposer(`alternate:${chat.id}`, '', 12);
    expect(chatListEntry(row).draft).toBeUndefined();
    expect(chatListEntry({ ...row, drafts: [{ ...row.drafts![0]!, text: 'Newer draft', updatedAt: 13 }] }).draft).toBe('Newer draft');
  } finally { sessionDrafts.clear(); }
});

const rendered = vi.hoisted(() => vi.fn());
vi.mock('./conversationDirectory', () => ({
  readableChatTitle: (title: string) => title,
  SharedChatList: (props: unknown) => { rendered(props); return null; }
}));

afterEach(() => {
  vi.unstubAllGlobals();
  rendered.mockClear();
});

it('keeps the open chat in the archived fold alone and restores the active row on unarchive', () => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('navigator', { language: 'en' });
  const phone = '351900000001@c.us';
  const person: InboxChat = { ...chat, id: '123@lid', aliases: [phone], kind: 'personal', title: 'Ana' };
  const focused = { ...person, id: phone, aliases: [] };
  function draw(archived: boolean) {
    const inbox: CrewInbox = { crewId: 'crew', items: [{ type: 'chat', chat: { ...person, archived } }],
      bots: [], total: 1, nextCursor: null, counts: { people: 1, communities: 0, groups: 0, fixtures: 0, former: 0 } };
    return renderToStaticMarkup(<ChatList crewId="crew" inbox={inbox} loading={false} error={null}
      selectedId={person.id} focusedChat={focused} query="" onQuery={() => {}} filterChips={[]} filtersOpen={false}
      onFiltersOpen={() => {}} profileState={{ data: null, loading: false, error: '', reload: () => {} }} profiles={[]}
      filters={{ filter: 'all', sort: 'recent', fixtures: 'both', when: 'both', state: '', listKey: '', savedBy: '',
        inboundTo: '', profileSource: '', profileId: '' }}
      onFilters={() => {}} onSelect={() => {}} typing={() => undefined} rowActions={() => []}
      onMore={() => {}} moreBusy={false} />);
  }
  for (const archived of [true, false]) {
    expect(draw(archived)).not.toContain('outside the loaded results');
    expect(rendered).toHaveBeenLastCalledWith(expect.objectContaining({
      selectedId: person.id, blocks: [{ type: 'chat', chat: expect.objectContaining({ id: person.id, archived }) }]
    }));
  }
});

it('merges current and live links once, keeps former rows separate and searches inside categories', () => {
  const section = { id: 'trips', label: 'Excursions', order: 1 };
  const block = { root: { ...chat, id: 'root', kind: 'community' as const }, children: [{ ...chat, section }],
    former: [{ label: 'Former groups', chats: [{ ...chat, id: 'old', former: true }] }] };
  const links = [{ chatId: chat.id, displayName: 'Weekend' }, { chatId: 'old', displayName: 'Old' },
    { chatId: 'new', displayName: 'Day trips', section }];
  const rows = directoryRows(block, links, 'az', '');
  expect(rows.children.map(row => row.id)).toEqual(['new', chat.id]);
  expect(rows.children[0]?.openable).toBe(false);
  expect(rows.former[0]?.chats.map(row => row.id)).toEqual(['old']);
  expect(directoryRows(block, links, 'az', 'excursion').children).toHaveLength(2);
  expect(directoryRows(block, links, 'az', 'weekend').former).toEqual([]);
});
