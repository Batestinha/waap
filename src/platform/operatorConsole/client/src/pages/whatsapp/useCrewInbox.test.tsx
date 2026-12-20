import { describe, expect, it } from 'vitest';
import { encodeInboxCursor, pageInbox, type CrewInbox, type InboxItem } from '../../../../crewInboxContract';
import { readInboxWindow } from './useCrewInbox';

const item = (id: number, archived = false): Extract<InboxItem, { type: 'chat' }> => ({
  type: 'chat', chat: { id: `${id}@g.us`, kind: 'group', title: String(id), archived, lastMessageAt: null, messageCount: 0,
    bots: [], fixture: false, former: false, dismantled: false, ignored: false }
});
const rowId = (row: InboxItem) => row.type === 'chat' ? row.chat.id : row.community.root.id;
const ids = (inbox: CrewInbox) => inbox.items.map(rowId);
const serve = (read: () => InboxItem[], sizes: number[] = [], withRevision = false) => async (pageSize: number, cursor?: string): Promise<CrewInbox> => {
  sizes.push(pageSize);
  const rows = read();
  const pageRevision = JSON.stringify(rows.map(row => [rowId(row), row.type === 'chat' && row.chat.archived]));
  return {
    ...pageInbox(rows, { pageSize, cursor }), crewId: 'crew', total: rows.length, bots: [],
    counts: { people: 0, communities: 0, groups: rows.length, fixtures: 0, former: 0 },
    ...(withRevision ? { pageRevision } : {})
  };
};

describe('reloading the loaded part of the chat list', () => {
  it('keeps every loaded page and shows the chat that moved to the top', async () => {
    let items = Array.from({ length: 450 }, (_, id) => item(id));
    const before = await readInboxWindow(300, serve(() => items));
    expect(ids(before)).toHaveLength(300);
    items = [items[280]!, ...items.filter((_, id) => id !== 280)];
    const after = await readInboxWindow(300, serve(() => items));
    expect(ids(after)).toHaveLength(300);
    expect(ids(after)[0]).toBe('280@g.us');
    expect(new Set(ids(after)).size).toBe(300);
    expect(after.nextCursor).toBe(encodeInboxCursor(300));
  });

  it('reads beyond the server page limit in steps', async () => {
    const items = Array.from({ length: 1300 }, (_, id) => item(id));
    const sizes: number[] = [];
    const result = await readInboxWindow(1200, serve(() => items, sizes));
    expect(sizes).toEqual([500, 500, 200]);
    expect(ids(result)).toEqual(items.slice(0, 1200).map(rowId));
  });

  it('refills the active window and keeps the newly archived chat on refresh', async () => {
    let items = Array.from({ length: 950 }, (_, id) => item(id));
    const read = serve(() => items);
    const before = await readInboxWindow(700, read);
    expect(ids(before)).toEqual(items.slice(0, 700).map(rowId));

    items = [...items.filter(row => row.chat.id !== '530@g.us'), item(530, true)];
    const after = await readInboxWindow(700, read);
    expect(ids(after)).toEqual([...items.slice(0, 700).map(rowId), '530@g.us']);
    expect(after.items.at(-1)).toMatchObject({ chat: { id: '530@g.us', archived: true } });
    expect(after.nextCursor).toBe(encodeInboxCursor(700));
    expect(after.total).toBe(before.total);
  });

  it.each([true, false])('rereads both pages when a chat changes to archived=%s during the load', async archived => {
    const items = Array.from({ length: 950 }, (_, id) => item(id));
    const withoutChanged = items.filter(row => row.chat.id !== '120@g.us');
    const archivedItems = [...withoutChanged, item(120, true)];
    let rows = archived ? items : archivedItems;
    const sizes: number[] = [];
    const read = serve(() => rows, sizes, true);
    const result = await readInboxWindow(800, (size, cursor) => {
      if (sizes.length === 1) rows = archived ? archivedItems : items;
      return read(size, cursor);
    });

    expect(sizes).toEqual([500, 300, 500, 300]);
    expect(ids(result)).toEqual(archived ? [...withoutChanged.slice(0, 800).map(rowId), '120@g.us'] : items.slice(0, 800).map(rowId));
    expect(result.items.find(row => rowId(row) === '120@g.us')).toMatchObject({ chat: { archived } });
    expect(result.nextCursor).toBe(encodeInboxCursor(800));
  });

  it('lists a chat once when the order changes between two steps', async () => {
    let items = Array.from({ length: 900 }, (_, id) => item(id));
    let calls = 0;
    const read = serve(() => items);
    const result = await readInboxWindow(800, async (size, cursor) => {
      if (++calls === 2) items = [items[850]!, ...items.filter((_, id) => id !== 850)];
      return read(size, cursor);
    });
    expect(new Set(ids(result)).size).toBe(ids(result).length);
  });

  it('stops when the list shrank', async () => {
    const result = await readInboxWindow(800, serve(() => [item(1), item(2)]));
    expect(ids(result)).toEqual(['1@g.us', '2@g.us']);
    expect(result.nextCursor).toBeNull();
  });
});
