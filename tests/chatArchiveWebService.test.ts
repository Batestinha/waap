import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveWebService } from '../src/platform/chatArchive/chatArchiveWebService';
const actor = { issuer: 'https://id.example/realms/topomare', subject: 'subject', topomareUserId: '2d6f9204-3713-4f98-8b7d-4d94762bde88' };
const request = (extra: object) => ({ schemaVersion: 1, actor, ...extra });
function harness(currentMemberIdentityIdsForScope?: (scopeId: string) => Promise<readonly string[]>) {
  const db = {
    federatedSubjectLink: { findMany: vi.fn(async () => [{ identityId: 'identity', identity: { wid: '111@c.us', aliases: [{ wid: 'own@lid' }] } }]) },
    waIdentity: { findUnique: vi.fn(async () => ({ id: 'identity', wid: '111@c.us', aliases: [{ wid: 'own@lid' }] })) },
    scope: { findMany: vi.fn(async () => [{ id: 'scope', name: 'Community' }]) },
    waChatArchiveScopeLink: { findMany: vi.fn(async () => [{ chatId: 'retired@g.us', validFrom: null, validUntil: new Date('2026-09-01T00:00:00Z') }]) },
    waChat: { findFirst: vi.fn(async () => ({ id: 'retired', chatId: 'retired@g.us', context: 'GROUP', displayName: 'Old chat', group: null })) },
    waMessageSearchDocument: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []), count: vi.fn(async (_input: unknown) => 0), groupBy: vi.fn(async () => []) },
    sensitiveMessageSuppression: { findMany: vi.fn(async () => []) },
    waMessageMedia: { findFirst: vi.fn(async () => null) }
  };
  const archive = { getMessageDetail: vi.fn(), getMediaDownload: vi.fn() };
  const exporter = { exportAuthorizedMessages: vi.fn() };
  const service = new ChatArchiveWebService({ db: db as never, archive: archive as never, exporter: exporter as never, whatsAppAccountId: 'account', runtimeBindingId: 'runtime', issuer: actor.issuer, allowedScopeIds: ['scope'], currentMemberIdentityIdsForScope });
  return { db, archive, exporter, service };
}
describe('archive web service authorization', () => {
  it('uses exact verified central subject and exact enabled deployment scopes, with no bot administrator override', async () => {
    const { db, service } = harness();
    const response = await service.read(request({ op: 'catalog' }));
    expect(response).toMatchObject({ kind: 'json', body: { schemaVersion: 1, scopes: [{ id: 'scope' }], personal: { available: true } } });
    expect(db.federatedSubjectLink.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ ...actor, revokedAt: null, verifiedAt: expect.any(Object) }) }));
    expect(db.scope.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: ['scope'] }, whatsAppAccountId: 'account', kind: { not: 'GLOBAL' }, pluginInstances: { some: { pluginId: 'official.workspace-connector', enabled: true } } }) }));
  });
  it('rejects stale persisted membership when the current participant snapshot removes the actor', async () => {
    const { service } = harness(async () => ['different-identity']);
    await expect(service.read(request({ op: 'messages', selection: { scopeId: 'scope' }, chatId: 'retired' }))).rejects.toMatchObject({ statusCode: 404 });
  });
  it('rechecks revoked central links on the next request', async () => {
    const { db, service } = harness();
    await service.read(request({ op: 'catalog' }));
    db.federatedSubjectLink.findMany.mockResolvedValueOnce([]);
    await expect(service.read(request({ op: 'messages', selection: { scopeId: 'scope' }, chatId: 'retired' }))).rejects.toMatchObject({ statusCode: 404 });
    expect(db.waMessageSearchDocument.findMany).not.toHaveBeenCalled();
  });
  it('denies a private chat substituted into an authorized group selection before any archive read', async () => {
    const { db, service, archive } = harness();
    db.waChat.findFirst.mockResolvedValueOnce({ id: 'private', chatId: 'victim@c.us', context: 'PRIVATE', displayName: 'Victim', group: null });
    await expect(service.read(request({ op: 'message', selection: { scopeId: 'scope' }, chatId: 'private', messageId: 'secret' }))).rejects.toMatchObject({ statusCode: 404 });
    expect(archive.getMessageDetail).not.toHaveBeenCalled();
  });
  it('uses a cutoff in the database predicate before search, counts and paging for retired history', async () => {
    const { db, service } = harness();
    await service.read(request({ op: 'messages', selection: { scopeId: 'scope' }, chatId: 'retired', query: 'needle' }));
    const where = db.waMessageSearchDocument.count.mock.calls[0]?.[0];
    expect(JSON.stringify(where)).toContain('2026-09-01T00:00:00.000Z');
    expect(JSON.stringify(where)).toContain('retired@g.us');
    expect(JSON.stringify(where)).toContain('runtime');
    expect(JSON.stringify(where)).toContain('needle');
  });
  it('denies media without reading its binary when its parent row is unavailable', async () => {
    const { service, archive } = harness();
    await expect(service.read(request({ op: 'media', selection: { scopeId: 'scope' }, chatId: 'retired', mediaId: 'foreign-media' }))).rejects.toMatchObject({ statusCode: 404 });
    expect(archive.getMediaDownload).not.toHaveBeenCalled();
  });
});
