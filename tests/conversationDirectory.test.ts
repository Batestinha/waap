import { describe, expect, it } from 'vitest';
import { conversationDirectory, type ConversationEntry } from '../src/platform/operatorConsole/client/src/pages/whatsapp/conversationDirectory';
const entry = (id: string, extra: Partial<ConversationEntry> = {}): ConversationEntry => ({ id, title: id, kind: 'personal', messageCount: 0, lastMessageAt: null, searchText: id, ...extra });

describe('operator conversation directory', () => {
  it('keeps archived history when contacts and group metadata supply names', () => {
    expect(conversationDirectory([
      [entry('person', { messageCount: 25, lastMessageAt: '2026-11-06T20:00:00Z' })],
      [entry('person', { title: 'Ana', searchText: 'Ana +351123' })]
    ])).toEqual([entry('person', { title: 'Ana', searchText: 'person Ana +351123', messageCount: 25, lastMessageAt: '2026-11-06T20:00:00Z' })]);
  });
  it('keeps subgroup conversations separate while retaining their community context', () => {
    const rows = conversationDirectory([[entry('one@g.us', { kind: 'group', parentId: 'community', parentName: 'Neighbours' }), entry('two@g.us', { kind: 'group', parentId: 'community', parentName: 'Neighbours' })]]);
    expect(rows.map(row => row.id)).toEqual(['one@g.us', 'two@g.us']);
    expect(rows.every(row => row.parentId === 'community')).toBe(true);
  });
  it('keeps a private chat private when a retained discovery row calls it a group', () => {
    const id = '123@lid';
    const rows = conversationDirectory([[entry(id, { title: 'Ana', messageCount: 12 })], [entry(id, { kind: 'group' })]]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, title: 'Ana', kind: 'personal', messageCount: 12 });
    expect(conversationDirectory([[entry('community@g.us', { kind: 'community' })]])[0]?.kind).toBe('community');
  });
  it('sorts recent conversations before contacts without history and deduplicates paginated results', () => {
    const recent = entry('recent', { lastMessageAt: '2026-11-06T20:00:00Z' });
    expect(conversationDirectory([[entry('Ana'), recent], [recent, entry('older', { lastMessageAt: '2026-11-05T20:00:00Z' })]]).map(row => row.id)).toEqual(['recent', 'older', 'Ana']);
  });
});
