import { describe, expect, it } from 'vitest';
import { conversationDirectory, conversationMatchesFilter, groupDeparture, type ConversationEntry } from '../src/platform/operatorConsole/client/src/pages/whatsapp/conversationDirectory';
const entry = (id: string, extra: Partial<ConversationEntry> = {}): ConversationEntry => ({ id, title: id, kind: 'personal', messageCount: 0, lastMessageAt: null, searchText: id, ...extra });

describe('operator conversation directory', () => {
  it('joins persisted phone and LID addresses without inferring identities from names', () => {
    const rows = conversationDirectory([
      [entry('123@lid', { messageCount: 2, lastMessageAt: '2026-11-16T12:00:00Z' })],
      [entry('123@lid', { title: 'Ana', aliases: ['123@lid', '351900000001@s.whatsapp.net', '351900000001@c.us'] }),
        entry('351900000002@s.whatsapp.net', { title: 'Ana' })],
      [entry('351900000001@s.whatsapp.net')]
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: '123@lid', title: 'Ana', messageCount: 2 });
    expect(rows[0]?.aliases).toContain('351900000001@s.whatsapp.net');
    expect(rows[1]?.id).toBe('351900000002@s.whatsapp.net');
  });

  it('does not merge conflicting correlations or group addresses', () => {
    const rows = conversationDirectory([[entry('one@lid', { aliases: ['shared@c.us', 'group@g.us'] }),
      entry('two@lid', { aliases: ['shared@c.us'] }), entry('shared@c.us'), entry('group@g.us')]]);
    expect(rows).toHaveLength(4);
  });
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

describe('community and retired nesting', () => {
  it('keeps legacy retirements despite a past capability and honours later WhatsApp membership events', () => {
    const retired = { enrollmentStatus: 'LEFT', latestCapability: { botIsMember: true } };
    expect(groupDeparture(retired)).toBe('unknown');
    expect(groupDeparture({ ...retired, whatsAppDeparture: 'LEFT' })).toBe('left');
    expect(groupDeparture({ ...retired, whatsAppDeparture: 'REMOVED' })).toBe('removed');
    expect(groupDeparture({ ...retired, membershipObservedAt: '2026-12-05T12:00:00Z' })).toBeUndefined();
    expect(groupDeparture({ enrollmentStatus: 'ENROLLED' })).toBeUndefined();
  });
  it('keeps retired children inside their community and retired standalone groups separate', async () => {
    const { conversationSections } = await import('../src/platform/operatorConsole/client/src/pages/whatsapp/conversationDirectory');
    const items = [entry('community@g.us', { kind: 'community', title: 'Neighbours' }),
      entry('active@g.us', { kind: 'group', parentId: 'community@g.us' }),
      entry('past@g.us', { kind: 'group', parentId: 'community@g.us', retired: true }),
      entry('old@g.us', { kind: 'group', retired: true }), entry('private@lid')];
    const sections = conversationSections(items);
    const community = sections.find(section => section.id === 'community@g.us')!;
    expect(community.children.map(item => item.id)).toEqual(['active@g.us']);
    expect(community.retiredChildren.map(item => item.id)).toEqual(['past@g.us']);
    expect(sections.at(-1)).toMatchObject({ entry: null, children: [{ id: 'old@g.us' }] });
    expect(conversationSections([items[2]!], items)[0]).toMatchObject({ entry: { title: 'Neighbours' }, retiredChildren: [{ id: 'past@g.us' }] });
  });
  it('uses separate state filters even when membership and discovery records overlap', () => {
    const rows = [
      entry('ignored@g.us', { kind: 'group', ignored: true, retired: true, departure: 'removed' }),
      entry('left@g.us', { kind: 'group', retired: true, departure: 'left' }),
      entry('legacy@g.us', { kind: 'group', retired: true }),
      entry('active@g.us', { kind: 'group' }), entry('ana@s.whatsapp.net')
    ];
    const ids = (filter: string) => rows.filter(row => conversationMatchesFilter(row, filter)).map(row => row.id);
    expect(ids('ignored')).toEqual(['ignored@g.us']);
    expect(ids('removed')).toEqual(['ignored@g.us']);
    expect(ids('left')).toEqual(['left@g.us']);
    expect(ids('unknown')).toEqual(['legacy@g.us']);
    expect(ids('all')).toEqual(['left@g.us', 'legacy@g.us', 'active@g.us', 'ana@s.whatsapp.net']);
  });
});
