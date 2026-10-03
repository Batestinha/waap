import { describe, expect, it } from 'vitest';
import { buildArchiveScopeBackfill } from '../src/platform/chatArchive/chatArchiveScopeHistory';

const cutoff = new Date('2026-09-18T12:00:00.000Z');
describe('archive scope provenance recovery', () => {
  it('recovers retired scope links from deletion audit evidence with a cutoff', () => {
    const result = buildArchiveScopeBackfill({ runtimeBindingId: 'runtime', whatsAppAccountId: 'account', chats: [{ chatId: 'retired@g.us', groupId: null }], groups: [], audits: [{ id: 'audit', groupId: null, action: 'group.deletedFromManagement', createdAt: cutoff, targetJson: { runtimeBindingId: 'runtime', chatId: 'retired@g.us', previousScopeIds: ['scope-old'] } }] });
    expect(result.links).toEqual([expect.objectContaining({ chatId: 'retired@g.us', scopeId: 'scope-old', validFrom: null, validUntil: cutoff, provenance: 'audit:audit' })]);
    expect(result.unresolvedChatIds).toEqual([]);
  });
  it('never infers another runtime or unproved historical scope from a chat name', () => {
    const result = buildArchiveScopeBackfill({ runtimeBindingId: 'runtime', whatsAppAccountId: 'account', chats: [{ chatId: 'retired@g.us', groupId: null }], groups: [], audits: [{ id: 'foreign', groupId: null, action: 'group.deletedFromManagement', createdAt: cutoff, targetJson: { runtimeBindingId: 'other-runtime', chatId: 'retired@g.us', previousScopeIds: ['scope-old'] } }] });
    expect(result.links).toEqual([]);
    expect(result.unresolvedChatIds).toEqual(['retired@g.us']);
  });
  it('reports repeated historic removals whose intervening association cannot be proven', () => {
    const audits = [new Date('2025-01-01T00:00:00Z'), cutoff].map((createdAt, index) => ({ id: `audit-${index}`, groupId: null, action: 'group.deletedFromManagement', createdAt, targetJson: { runtimeBindingId: 'runtime', chatId: 'retired@g.us', previousScopeIds: ['scope-old'] } }));
    const result = buildArchiveScopeBackfill({ runtimeBindingId: 'runtime', whatsAppAccountId: 'account', chats: [{ chatId: 'retired@g.us', groupId: null }], groups: [], audits });
    expect(result.links).toHaveLength(1);
    expect(result.links[0]?.validUntil).toEqual(audits[0]?.createdAt);
    expect(result.unresolvedChatIds).toEqual(['retired@g.us']);
  });
  it('uses existing exact scope links and closes LEFT history at its last lifecycle update', () => {
    const result = buildArchiveScopeBackfill({ runtimeBindingId: 'runtime', whatsAppAccountId: 'account', chats: [{ chatId: 'group@g.us', groupId: 'group' }], groups: [{ id: 'group', chatId: 'group@g.us', enrollmentStatus: 'LEFT', updatedAt: cutoff, scopeIds: ['scope'] }], audits: [] });
    expect(result.links[0]).toMatchObject({ scopeId: 'scope', validFrom: null, validUntil: cutoff, provenance: 'existing-scope-link' });
  });
});
