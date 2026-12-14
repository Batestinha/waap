import { describe, expect, it, vi } from 'vitest';
import { routedChatArchiveReader, type ChatArchiveReader } from '../src/platform/chatArchive/chatArchiveAccountRouter';

// USER 12-14 ("Archive serves GIZ's units too"): one archive site, units of several accounts.
const actor = { issuer: 'https://auth.example.invalid/realms/topomare', subject: 'machine-user', topomareUserId: '00000000-0000-4000-8000-000000000001' };
const envelope = (request: Record<string, unknown>, scopeIds = ['unit-mag', 'unit-giz']) => ({
  schemaVersion: 2,
  request: { schemaVersion: 1, actor, ...request },
  authorization: { installationId: 'wabp-production', identityIds: ['identity-1'], scopeIds, expiresAt: new Date(Date.now() + 60_000).toISOString() }
});
const catalog = (scopes: Array<{ id: string; name: string }>, personal = false) =>
  ({ kind: 'json' as const, body: { schemaVersion: 1 as const, scopes, personal: { available: personal } } });
const reader = (answer: () => Promise<unknown>): ChatArchiveReader & { read: ReturnType<typeof vi.fn> } =>
  ({ read: vi.fn(answer) }) as never;

describe('archive site across accounts', () => {
  it('merges the catalog of every account and keeps personal chats with the primary', async () => {
    const primary = reader(async () => catalog([{ id: 'unit-mag', name: 'Topo & Maré' }], true));
    const giz = reader(async () => catalog([{ id: 'unit-giz', name: 'Teste Comunidade C' }], true));
    const router = routedChatArchiveReader({ primary, peers: async () => [{ accountId: 'giz', unitIds: ['unit-giz'], reader: giz }] });
    expect(await router.read(envelope({ op: 'catalog' }))).toEqual(catalog([
      { id: 'unit-giz', name: 'Teste Comunidade C' }, { id: 'unit-mag', name: 'Topo & Maré' }], true));
  });

  it('sends a unit request to the account that holds the unit, and everything else to the primary', async () => {
    const primary = reader(async () => ({ kind: 'json', body: { from: 'mag' } }));
    const giz = reader(async () => ({ kind: 'json', body: { from: 'giz' } }));
    const router = routedChatArchiveReader({ primary, peers: async () => [{ accountId: 'giz', unitIds: ['unit-giz'], reader: giz }] });
    expect(await router.read(envelope({ op: 'chats', selection: { scopeId: 'unit-giz' } }))).toEqual({ kind: 'json', body: { from: 'giz' } });
    expect(await router.read(envelope({ op: 'chats', selection: { scopeId: 'unit-mag' } }))).toEqual({ kind: 'json', body: { from: 'mag' } });
    expect(await router.read(envelope({ op: 'chats', selection: { personal: true } }))).toEqual({ kind: 'json', body: { from: 'mag' } });
  });

  it('asks a peer only for units the viewer is authorized for', async () => {
    const primary = reader(async () => catalog([{ id: 'unit-mag', name: 'Topo & Maré' }]));
    const giz = reader(async () => catalog([]));
    const router = routedChatArchiveReader({ primary, peers: async () => [{ accountId: 'giz', unitIds: ['unit-giz'], reader: giz }] });
    await router.read(envelope({ op: 'catalog' }, ['unit-mag']));
    expect(giz.read).not.toHaveBeenCalled();
  });

  it('never loses the primary answer to a failing peer or peer lookup', async () => {
    const primary = reader(async () => catalog([{ id: 'unit-mag', name: 'Topo & Maré' }]));
    const failing = reader(async () => { throw new Error('peer down'); });
    expect(await routedChatArchiveReader({ primary, peers: async () => [{ accountId: 'giz', unitIds: ['unit-giz'], reader: failing }] })
      .read(envelope({ op: 'catalog' }))).toEqual(catalog([{ id: 'unit-mag', name: 'Topo & Maré' }]));
    expect(await routedChatArchiveReader({ primary, peers: async () => { throw new Error('db down'); } })
      .read(envelope({ op: 'catalog' }))).toEqual(catalog([{ id: 'unit-mag', name: 'Topo & Maré' }]));
  });

  it('passes the primary failure through when no account answers', async () => {
    const failing = reader(async () => { throw new Error('primary down'); });
    const giz = reader(async () => { throw new Error('peer down'); });
    await expect(routedChatArchiveReader({ primary: failing, peers: async () => [{ accountId: 'giz', unitIds: ['unit-giz'], reader: giz }] })
      .read(envelope({ op: 'catalog' }))).rejects.toThrow('primary down');
  });
});
