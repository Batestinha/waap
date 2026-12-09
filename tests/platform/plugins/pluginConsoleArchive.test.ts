import { expect, it, vi } from 'vitest';
import { createPluginConsoleArchive } from '../../../src/platform/operatorConsole/pluginConsoleArchive';
import { PluginConsoleScopeDirectory } from '../../../src/platform/operatorConsole/pluginConsoleScopeDirectory';
import { PluginConsoleGroupDirectory } from '../../../src/platform/operatorConsole/pluginConsoleGroupDirectory';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../../packages/plugin-sdk/src/transport-limits';
import type { ChatArchivePolicy } from '../../../packages/plugin-sdk/src/archive-policy';
import { SendGroupHistoryConsoleOperations } from '../../../.cache/official-plugin-tests/send-group-history/src/consoleOperations';

function fixture() {
  let policy: ChatArchivePolicy = { archiveAllManagedGroups: false, archivePrivateChats: false,
    communityMemberAccess: true, retentionDays: 90, scopeIds: ['retained-scope'],
    scopePolicies: { 'retained-scope': { includeCommands: true, includeBotMessages: false } } };
  const owned = new Map([['scope-root', null], ['scope-child', 'scope-root']] as const);
  const db = {
    botProfile: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId: string } }) =>
        where.whatsAppAccountId === 'account-fixture' && owned.has(where.id as 'scope-root')
          ? { id: where.id, parentScopeId: owned.get(where.id as 'scope-root') } : null),
      findMany: vi.fn(async ({ where }: { where: { whatsAppAccountId: string; parentScopeId: { in: string[] } } }) =>
        where.whatsAppAccountId === 'account-fixture' && where.parentScopeId.in.includes('scope-root')
          ? [{ id: 'scope-child' }] : [])
    },
    groupRegistry: { findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string; topologyCoverageGrants?: unknown } }) =>
      where.runtimeBindingId !== 'runtime-fixture' || where.topologyCoverageGrants ? [] : [{ id: 'group-fixture',
        chatId: 'owned@g.us', displayName: 'Fixture group', communityMetadata: { linkedParentChatId: 'community@g.us' },
        chatProfiles: [{ botProfile: { id: 'scope-child', name: 'Fixture child', kind: 'GROUP_BUNDLE' } }] }]) }
  };
  const scopes = new PluginConsoleScopeDirectory(db as never, 'account-fixture');
  const groups = new PluginConsoleGroupDirectory(db as never, { runtimeBindingId: 'runtime-fixture', whatsAppAccountId: 'account-fixture' });
  const exporter = { exportChatSet: vi.fn(async () => ({ format: 'html' as const, documents: [], messageCount: 0, chatTitle: 'Fixture group' })) };
  const setPolicy = vi.fn(async (next: ChatArchivePolicy) => { policy = next; return next; });
  const archive = {
    listChats: vi.fn(async () => [{ chatId: 'owned@g.us', archivedMessageCount: 3,
      firstMessageAt: new Date('2026-09-01T00:00:00Z'), lastMessageAt: new Date('2026-09-10T00:00:00Z') }]),
    summarizeMessageTypes: vi.fn(async () => ({ messageCount: 2, messageTypeCounts: { chat: 2 }, placeholderMessageTypeCounts: {} }))
  };
  const capabilities = createPluginConsoleArchive({ scopes, groups, exporter, archive: archive as never,
    status: async () => ({ ok: true }), readPolicy: async () => policy, setPolicy,
    assertOperator: () => undefined, assertMutation: () => undefined, actorWid: () => 'operator@system' });
  return { db, scopes, groups, exporter, archive, setPolicy, capabilities, currentPolicy: () => policy };
}

it('adds only the selected scope to archive capture and retains every previous policy setting', async () => {
  const f = fixture();
  const previous = structuredClone(f.currentPolicy());
  await expect(f.capabilities.ensureScopeCapture('foreign-scope')).rejects.toMatchObject({ statusCode: 404 });
  expect(f.setPolicy).not.toHaveBeenCalled();
  await expect(f.capabilities.ensureScopeCapture('scope-root')).resolves.toMatchObject({ changed: true, previous });
  expect(f.currentPolicy()).toEqual({ ...previous, scopeIds: ['retained-scope', 'scope-root'] });
  await expect(f.capabilities.ensureScopeCapture('scope-child')).resolves.toMatchObject({ changed: false });
  expect(f.setPolicy).toHaveBeenCalledTimes(1);
});

it('rechecks current group coverage and fixes export authorization, actor and maximum bytes', async () => {
  const f = fixture();
  const input = { scopeId: 'scope-root', chatId: 'owned@g.us', format: 'html' as const };
  await expect(f.capabilities.exportChatSet({ ...input, scopeId: 'foreign-scope' })).rejects.toMatchObject({ statusCode: 404 });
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

it('rejects scope cycles instead of looping through descendants or inheritance', async () => {
  const f = fixture();
  f.db.botProfile.findMany.mockResolvedValue([{ id: 'scope-root' }]);
  await expect(f.scopes.descendants('scope-root')).rejects.toMatchObject({ statusCode: 409 });
  f.db.botProfile.findFirst.mockResolvedValue({ id: 'scope-root', parentScopeId: 'scope-root' });
  await expect(f.scopes.lineage('scope-root')).rejects.toMatchObject({ statusCode: 409 });
});

it('preserves the History setting that disables automatic archive enrollment on enablement', async () => {
  const f = fixture();
  let ensureArchivePolicy = false;
  const audit = vi.fn(async () => undefined);
  const operations = new SendGroupHistoryConsoleOperations({ runtimeBindingId: 'runtime-fixture', archive: f.capabilities,
    scopes: f.scopes, configuration: { resolve: async () => ({ ensureArchivePolicy }), enabled: async () => true }, audit } as never);
  const input = { scopeId: 'scope-root', runtimeBindingId: 'runtime-fixture' };
  await expect(operations.scopeEnabled(input)).resolves.toMatchObject({ archiveHistoryPreparation: { ensureArchivePolicy: false } });
  expect(f.setPolicy).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
  ensureArchivePolicy = true;
  await expect(operations.scopeEnabled(input)).resolves.toMatchObject({ archivePolicy: { changed: true },
    archiveHistoryPreparation: { enabled: true, archivePolicy: { active: true } } });
  expect(f.setPolicy).toHaveBeenCalledTimes(1);
  expect(audit).toHaveBeenCalledWith('official.send-group-history.policy-ensured', expect.any(Object),
    expect.objectContaining({ previousScopeIds: ['retained-scope'], nextScopeIds: ['retained-scope', 'scope-root'] }));
});
