import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatListRowAction } from '@topomare/archive-ui';
import type { InboxChat } from '../../../../crewInboxContract';
import type { RuntimeContextBot } from '../../types';
import { conversationCapabilities } from './conversationCapabilities';
import { useChatRowActions } from './useChatRowActions';

const { request, confirm, error, success } = vi.hoisted(() => ({
  request: vi.fn(), confirm: vi.fn(), error: vi.fn(), success: vi.fn()
}));
vi.mock('#ui', () => ({ useFeedback: () => ({ dialogs: { confirm }, toast: { error, success } }) }));
vi.mock('../../api/client', () => ({ api: request, errorMessage: (error: Error) => error.message, withQueryParams: (path: string) => path }));

const direct: InboxChat = {
  id: '351910000001@lid', kind: 'personal', title: 'Ana', lastMessageAt: null, messageCount: 0,
  bots: [], fixture: false, former: false, dismantled: false, ignored: false, actionBindingId: 'default'
};
const group: InboxChat = { ...direct, kind: 'group', id: '123@g.us',
  bots: [{ bindingId: 'default', present: true, acts: false }, { bindingId: 'other', present: true, acts: true }] };

function actions(chat: InboxChat, overrides: Partial<Parameters<typeof useChatRowActions>[0]> = {}, header = false) {
  let menu: ChatListRowAction[] = [];
  function Fixture() {
    menu = useChatRowActions({ canChangeChats: true, runtimes: [], onSnapshotChanged: vi.fn(), ...overrides })(chat, { header });
    return null;
  }
  renderToStaticMarkup(React.createElement(Fixture));
  return menu;
}

function click(action: ChatListRowAction | undefined) {
  action?.onClick?.({} as Parameters<NonNullable<ChatListRowAction['onClick']>>[0]);
}

describe('Chats row actions', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());
  beforeEach(() => {
    vi.resetAllMocks();
    request.mockResolvedValue({ completed: true });
  });

  it('shows applicable actions for people, member groups, community roots and former chats', () => {
    expect(actions(direct).map(action => action.key)).toEqual([
      'unread', 'pin', 'mute', 'archive', 'favourite', 'block', 'clear', 'delete'
    ]);
    expect(actions(group).map(action => action.key)).toEqual([
      'unread', 'pin', 'mute', 'archive', 'favourite', 'leave', 'clear', 'delete'
    ]);
    expect(actions({ ...group, kind: 'community' }).map(action => action.key)).not.toContain('leave');
    expect(actions({ ...group, bots: [{ bindingId: 'other', present: true, acts: true }] }).map(action => action.key)).not.toContain('leave');
    expect(actions({ ...group, former: true })).toEqual([]);
    expect(actions({ ...direct, blocked: true }).find(action => action.key === 'block')?.label).toBe('Unblock contact');
    expect(actions(direct).find(action => action.key === 'mute')?.children?.map(action => action.label))
      .toEqual(['8 hours', '1 week', 'Always']);
  });

  it.each([
    { unreadCount: null, keys: ['unread'] },
    { unreadCount: null, markedUnread: false, keys: ['unread'] },
    { unreadCount: null, markedUnread: true, keys: ['read'] },
    { unreadCount: 0, keys: ['unread'] },
    { unreadCount: 2, keys: ['read'] }
  ])('offers the read actions for count $unreadCount and mark $markedUnread', ({ keys, ...state }) => {
    expect(actions({ ...direct, ...state }).filter(action => action.key === 'read' || action.key === 'unread')
      .map(action => action.key)).toEqual(keys);
    expect(request).not.toHaveBeenCalled();
  });

  it('disables operations with a reason when read-only, without a sender, disconnected, or missing favourite state', () => {
    const readOnly = actions(group, { canChangeChats: false });
    expect(readOnly.every(action => action.disabledReason?.includes('permission'))).toBe(true);
    click(readOnly.find(action => action.key === 'pin'));
    expect(request).not.toHaveBeenCalled();
    const { actionBindingId: _sender, ...noSender } = direct;
    expect(actions(noSender)[0]?.disabledReason).toMatch(/No crew account/);
    const disconnected = { runtimeBindingId: 'default', running: true, whatsAppSessionState: 'DISCONNECTED' } as RuntimeContextBot;
    expect(actions(group, { runtimes: [disconnected] })[0]?.disabledReason).toMatch(/disconnected/);
    expect(actions(direct).find(action => action.key === 'favourite')?.disabledReason).toMatch(/Favorite status is unavailable/);
    expect(actions({ ...direct, favourite: false }).find(action => action.key === 'favourite')?.disabledReason).toBeUndefined();
  });

  it('uses the default sender’s cached provider availability without loading capabilities for each row', async () => {
    const chat = { ...group, id: '456@g.us', favourite: true };
    request.mockResolvedValueOnce({ chatActions: false, nativeMethods: [], chatControls: [], group: { botIsMember: false } });
    await conversationCapabilities('default', chat.id);
    request.mockClear();
    const menu = actions(chat);
    expect(menu.find(action => action.key === 'leave')?.disabledReason).toMatch(/no longer in this group/);
    expect(menu.find(action => action.key === 'delete')?.disabledReason).toMatch(/cannot delete/);
    expect(menu.find(action => action.key === 'favourite')?.disabledReason).toMatch(/unavailable/);
    expect(menu.find(action => action.key === 'pin')?.disabledReason).toMatch(/conversation operations/);
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['clear', 'delete', 'leave'])('waits for confirmation before %s on the default sender', async kind => {
    const onSnapshotChanged = vi.fn();
    click(actions(group, { onSnapshotChanged }).find(action => action.key === kind));
    expect(confirm).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    expect(onSnapshotChanged).not.toHaveBeenCalled();
    await confirm.mock.calls[0]![0].confirm.onPress();
    const [url, options] = request.mock.calls[0]!;
    expect(options.bodyJson.runtimeBindingId).toBe('default');
    if (kind === 'leave') expect(url).toBe('/api/v1/groups/123%40g.us/leave');
    else expect(options.bodyJson).toMatchObject({ chatId: group.id, confirm: true, operation: { kind } });
    expect(onSnapshotChanged).toHaveBeenCalledOnce();
  });

  it('keeps contact and group management out of the header shortcuts', () => {
    for (const chat of [direct, group]) {
      expect(actions(chat, {}, true).map(action => action.key)).toEqual(['unread', 'pin', 'mute', 'archive', 'favourite']);
    }
  });

  it('keeps ordinary group exit out of announcement menus', () => {
    expect(actions({ ...group, role: 'announcement' }).some(action => action.key === 'leave')).toBe(false);
    expect(actions({ ...group, role: 'linked' }).some(action => action.key === 'leave')).toBe(true);
  });

  it('refreshes after a failed exit and passes the error back to the confirmation dialog', async () => {
    const onSnapshotChanged = vi.fn();
    const failure = new Error('Exit failed.');
    request.mockRejectedValueOnce(failure);
    click(actions(group, { onSnapshotChanged }).find(action => action.key === 'leave'));
    await expect(confirm.mock.calls[0]![0].confirm.onPress()).rejects.toBe(failure);
    expect(error).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    expect(onSnapshotChanged).toHaveBeenCalledOnce();
  });

  it('checks contact availability before confirming the existing block operation', async () => {
    const onSnapshotChanged = vi.fn();
    request.mockResolvedValueOnce({ blocked: false, name: 'Ana' });
    click(actions(direct, { onSnapshotChanged }).find(action => action.key === 'block'));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/v1/whatsapp/contact-actions',
      expect.objectContaining({ bodyJson: expect.objectContaining({ operation: { kind: 'inspect' } }) }));
    expect(confirm.mock.calls[0]![0].title).toBe('Block Ana?');
    expect(onSnapshotChanged).not.toHaveBeenCalled();
    await confirm.mock.calls[0]![0].confirm.onPress();
    expect(request.mock.lastCall?.[1].bodyJson).toMatchObject({ runtimeBindingId: 'default', confirm: true, operation: { kind: 'block' } });
    expect(onSnapshotChanged).toHaveBeenCalledOnce();
  });

  it.each(['archive', 'pin', 'mute', 'read', 'unread', 'favourite'])('refreshes after a successful %s action', async kind => {
    const onSnapshotChanged = vi.fn();
    const action = actions({ ...direct, favourite: false, unreadCount: kind === 'read' ? 1 : 0 }, { onSnapshotChanged }).find(action => action.key === kind);
    click(kind === 'mute' ? action?.children?.[0] : action);
    expect(request).toHaveBeenCalledOnce();
    expect(onSnapshotChanged).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(success).toHaveBeenCalledOnce());
    expect(onSnapshotChanged).toHaveBeenCalledOnce();
  });

  it('uses the observed row state after a failed mutation and sends read only when requested', async () => {
    const onSnapshotChanged = vi.fn();
    const observed = { ...group, pinned: true, archived: true, unreadCount: 3, mutedUntil: '2099-01-01T00:00:00.000Z' };
    const menu = actions(observed, { onSnapshotChanged });
    expect(menu.map(action => action.key).slice(0, 4)).toEqual(['read', 'unpin', 'unmute', 'unarchive']);
    request.mockRejectedValueOnce(new Error('provider unavailable'));
    click(menu.find(action => action.key === 'unpin'));
    click(menu.find(action => action.key === 'unpin'));
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('provider unavailable')));
    expect(onSnapshotChanged).toHaveBeenCalledOnce();
    expect(actions(observed).map(action => action.key)).toContain('unpin');
    expect(request.mock.calls.map(([, options]) => options.bodyJson.operation.kind)).toEqual(['unpin','unpin']);
    click(actions(observed).find(action => action.key === 'read'));
    expect(request.mock.lastCall?.[1].bodyJson.operation.kind).toBe('read');
  });
});
