import { describe, expect, it } from 'vitest';
import { encodeInboxCursor, pageInbox, type CrewInbox, type InboxItem } from '../../../../crewInboxContract';
import { readInboxWindow } from './useCrewInbox';

const item = (id: number) => ({ type: 'chat', chat: { id: `${id}@g.us` } }) as unknown as InboxItem;
const ids = (inbox: CrewInbox) => inbox.items.map(row => row.type === 'chat' ? row.chat.id : row.community.root.id);
const serve = (read: () => InboxItem[], sizes: number[] = []) => async (pageSize: number, cursor?: string) => {
  sizes.push(pageSize);
  return { ...pageInbox(read(), { pageSize, cursor }), total: read().length, bots: [] } as unknown as CrewInbox;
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
    expect(ids(result)).toEqual(items.slice(0, 1200).map(row => (row as { chat: { id: string } }).chat.id));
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
