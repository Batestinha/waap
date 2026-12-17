import { isDeepStrictEqual } from 'node:util';
import { usableProfileWhere } from '../../../src/platform/governance/units/sharedProfiles';
import { expect, it, vi } from 'vitest';
import { createPluginConsoleArchive } from '../../../src/platform/operatorConsole/pluginConsoleArchive';
import { PluginConsoleScopeDirectory } from '../../../src/platform/operatorConsole/pluginConsoleScopeDirectory';
import { PluginConsoleGroupDirectory } from '../../../src/platform/operatorConsole/pluginConsoleGroupDirectory';

it('counts what a native history share could carry only for a group the scope covers, for a member joining now', async () => {
  const db = {
    botProfile: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; OR: unknown } }) =>
        isDeepStrictEqual(where.OR, usableProfileWhere('account-fixture').OR) && where.id === 'scope-root' ? { id: 'scope-root', parentScopeId: null } : null),
      findMany: vi.fn(async () => [])
    },
    unitChat: { findMany: vi.fn(async ({ where }) => where.chatId ? [{ chatId: 'owned@g.us', unitId: 'unit' }] : []) },
    groupRegistry: { findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string; topologyCoverageGrants?: unknown } }) =>
      where.runtimeBindingId !== 'runtime-fixture' || where.topologyCoverageGrants ? [] : [{ id: 'group-fixture',
        chatId: 'owned@g.us', displayName: 'Fixture group', communityMetadata: null,
        chatProfiles: [{ botProfileId: 'scope-root', botProfile: { id: 'scope-root', name: 'Fixture', kind: 'GROUP_BUNDLE' } }] }]) }
  };
  const groupHistoryShareCandidates = vi.fn(async () => [{ message: { messageType: 'chat', hasMedia: false, bodyText: 'hello' }, viewOnce: null }]);
  const capabilities = createPluginConsoleArchive({
    scopes: new PluginConsoleScopeDirectory(db as never, 'account-fixture'),
    groups: new PluginConsoleGroupDirectory(db as never, { runtimeBindingId: 'runtime-fixture', whatsAppAccountId: 'account-fixture' }),
    exporter: { exportChatSet: vi.fn() },
    archive: { listChats: vi.fn(), summarizeMessageTypes: vi.fn(), groupHistoryShareCandidates } as never,
    status: async () => ({ ok: true }), readPolicy: vi.fn(), setPolicy: vi.fn(),
    assertOperator: () => undefined, assertMutation: () => undefined, actorWid: () => 'operator@system'
  });

  await expect(capabilities.countNativeHistory!('foreign-scope', 'owned@g.us')).rejects.toMatchObject({ statusCode: 404 });
  await expect(capabilities.countNativeHistory!('scope-root', 'outside@g.us')).rejects.toMatchObject({ statusCode: 404 });
  expect(groupHistoryShareCandidates).not.toHaveBeenCalled();

  const before = Date.now();
  const counted = await capabilities.countNativeHistory!('scope-root', 'owned@g.us');
  expect(counted).toMatchObject({ messageCount: 1, limit: 100, overLimit: false });
  expect(counted.until.getTime()).toBeGreaterThanOrEqual(before);
  expect(counted.until.getTime() - counted.since.getTime()).toBe(14 * 24 * 60 * 60 * 1000);
  expect(groupHistoryShareCandidates).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'owned@g.us', limit: 101 }));
});
