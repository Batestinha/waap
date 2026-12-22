import { expect, it, vi } from 'vitest';
import { createPluginConsoleArchive } from '../../../src/platform/operatorConsole/pluginConsoleArchive';
import { PluginConsoleScopeDirectory } from '../../../src/platform/operatorConsole/pluginConsoleScopeDirectory';
import { PluginConsoleGroupDirectory } from '../../../src/platform/operatorConsole/pluginConsoleGroupDirectory';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../../packages/plugin-sdk/src/transport-limits';

function fixture() {
  const db = {
    unit: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
      where.id === 'scope-root' ? { id: where.id } : null) },
    unitChat: { findMany: vi.fn(async () => [{ chatId: 'owned@g.us' }]) },
    botProfile: { findFirst: vi.fn(async () => null) },
    groupRegistry: { findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string; topologyCoverageGrants?: unknown } }) =>
      where.runtimeBindingId !== 'runtime-fixture' || where.topologyCoverageGrants ? [] : [{ id: 'group-fixture',
        chatId: 'owned@g.us', displayName: 'Fixture group', communityMetadata: { linkedParentChatId: 'community@g.us' },
        chatProfiles: [{ botProfile: { id: 'scope-child', name: 'Fixture child', kind: 'GROUP_BUNDLE' } }] }]) }
  };
  const scopes = new PluginConsoleScopeDirectory(db as never, 'account-fixture', 'scope-root');
  const groups = new PluginConsoleGroupDirectory(db as never, { runtimeBindingId: 'runtime-fixture', whatsAppAccountId: 'account-fixture' },
    { target: 'community', domainId: 'scope-root', profileId: 'scope-child' });
  const exporter = { exportChatSet: vi.fn(async () => ({ format: 'html' as const, documents: [], messageCount: 0, chatTitle: 'Fixture group' })) };
  const archive = {
    listChats: vi.fn(async () => [{ chatId: 'owned@g.us', archivedMessageCount: 3,
      firstMessageAt: new Date('2026-09-01T00:00:00Z'), lastMessageAt: new Date('2026-09-10T00:00:00Z') }]),
    summarizeMessageTypes: vi.fn(async () => ({ messageCount: 2, messageTypeCounts: { chat: 2 }, placeholderMessageTypeCounts: {} }))
  };
  const capabilities = createPluginConsoleArchive({ scopes, groups, exporter, archive: archive as never,
    status: async () => ({ ok: true }),
    assertOperator: () => undefined, assertMutation: () => undefined, actorWid: () => 'operator@system' });
  return { db, scopes, groups, exporter, archive, capabilities };
}

it('does not expose capture or retention changes to console plugins', () => {
  const { capabilities } = fixture();
  for (const key of ['policy', 'setPolicy', 'ensureScopeCapture']) expect(capabilities).not.toHaveProperty(key);
});

it('rechecks current group coverage and fixes export authorization, actor and maximum bytes', async () => {
  const f = fixture();
  const input = { unitId: 'scope-root', chatId: 'owned@g.us', format: 'html' as const };
  await expect(f.capabilities.exportChatSet({ ...input, unitId: 'foreign-scope' })).rejects.toMatchObject({ statusCode: 404 });
  await expect(f.capabilities.exportChatSet({ ...input, chatId: 'outside@g.us' })).rejects.toMatchObject({ statusCode: 404 });
  expect(f.exporter.exportChatSet).not.toHaveBeenCalled();
  for (const maxBytes of [0, -1, Number.NaN, 1.5]) {
    await expect(f.capabilities.exportChatSet({ ...input, maxBytes })).rejects.toMatchObject({ statusCode: 400 });
  }
  await f.capabilities.exportChatSet({ ...input, maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES * 4,
    skipAuthorization: false, actorWid: 'injected@system' } as never);
  expect(f.exporter.exportChatSet).toHaveBeenCalledWith(expect.objectContaining({
    chatId: 'owned@g.us', maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES, actorWid: 'operator@system', skipAuthorization: true
  }));
  f.db.groupRegistry.findMany.mockResolvedValue([]);
  await expect(f.capabilities.exportChatSet(input)).rejects.toMatchObject({ statusCode: 404 });
  expect(f.exporter.exportChatSet).toHaveBeenCalledTimes(1);
});

it('reports retained counts and delivery-window counts separately for owned scopes', async () => {
  const f = fixture();
  const since = new Date('2026-09-05T00:00:00Z');
  await expect(f.capabilities.groups('scope-root', since)).resolves.toMatchObject([{
    chatId: 'owned@g.us', groupId: 'group-fixture', archivedMessageCount: 3,
    deliverySummary: { messageCount: 2 }, inheritedFromCommunity: true,
    scopes: [{ id: 'scope-child', name: 'Fixture child' }]
  }]);
  expect(f.archive.summarizeMessageTypes).toHaveBeenCalledWith({ chatId: 'owned@g.us', since, includeExpired: false });
  expect(f.archive.listChats).toHaveBeenCalledWith({ chatIds: ['owned@g.us'] });
  await expect(f.capabilities.groups('foreign-scope')).rejects.toMatchObject({ statusCode: 404 });
  expect(f.archive.listChats).toHaveBeenCalledTimes(1);
});

it('limits group history to the current unit', async () => {
  const f = fixture();
  await expect(f.profiles.descendants('scope-root')).resolves.toEqual(['scope-root']);
  await expect(f.profiles.lineage('scope-root')).resolves.toEqual(['scope-root']);
  await expect(f.profiles.lineage('foreign-scope')).rejects.toMatchObject({ statusCode: 404 });
});
