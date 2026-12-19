import { expect, it } from 'vitest';
import type { InboxChat } from '../../../../crewInboxContract';
import { chatListEntry } from './ChatList';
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
