import { expect, it, vi } from 'vitest';
import type { PluginOperatorCapabilities } from '../../../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/operator-actions';
import { HistoricalActions as PluginExternalActionRegistry } from '../../../fixtures/historicalHost';
import { logger } from '../../../../src/platform/logging/logger';
import { addressBookSyncManifest } from '../../../../.cache/official-plugin-tests/address-book-sync/src/manifest';
import { registerAddressBookSyncExternalActions } from '../../../../.cache/official-plugin-tests/address-book-sync/src/externalActions';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import { historicalHookContext as runtimeContext } from './testUtils';

function fixture() {
  const wid = '351900000001@c.us';
  const group = { scopeId: 'scope-owned', groupId: 'group-owned', groupWid: 'owned@g.us', managementMode: 'MANAGE' as const };
  const executeActions = vi.fn().mockResolvedValue(undefined);
  const readExecutedActions = vi.fn().mockResolvedValue([]);
  const transport = {
    getGroupParticipants: vi.fn(async () => [{ wid, isAdmin: false, isSuperAdmin: false }]),
    getUserProfileNames: vi.fn(async () => [{ wid, pushName: 'Fixture Name' }]),
    isKnownContact: vi.fn(async () => false), getKnownContacts: vi.fn(async () => [])
  };
  const operator = { transport, executeActions, readExecutedActions, getCurrentBotIdentityId: () => 'bot-identity',
    resolveCoveredGroup: async (scopeId: string, groupWid: string) => scopeId === group.scopeId && groupWid === group.groupWid ? group : undefined } as unknown as PluginOperatorCapabilities;
  const context = runtimeContext({ pluginId: addressBookSyncManifest.pluginId, manifest: addressBookSyncManifest,
    config: { enabled: true, suffix: '(Preserved)' }, coveredGroupsForScope: async () => [group],
    resolveIdentityAddress: async reference => identityAddressResolution(reference) });
  const registry = new PluginExternalActionRegistry({ logger, audit: context.audit,
    isPluginLoaded: () => true, pluginManager: { isEnabled: async () => false } });
  registry.register({ manifest: addressBookSyncManifest }, registerAddressBookSyncExternalActions({ ...context, operator }));
  return { registry, executeActions, readExecutedActions, group, wid, transport };
}

it('keeps backfill dry by default and preserves configured naming through the host action boundary', async () => {
  const { registry, executeActions, group, wid } = fixture();
  const request = { scopeId: group.scopeId, chatId: group.groupWid };
  await expect(registry.execute('official.address-book-sync.backfill', request)).resolves.toMatchObject({ dryRun: true, wouldSave: 1, saveRequests: 0 });
  expect(executeActions).not.toHaveBeenCalled();
  await expect(registry.execute('official.address-book-sync.backfill', { ...request, dryRun: false })).resolves.toMatchObject({ dryRun: false, saveRequests: 1 });
  expect(executeActions).toHaveBeenCalledWith(expect.objectContaining({ scopeId: group.scopeId, groupId: group.groupId, groupWid: group.groupWid,
    actions: [expect.objectContaining({ type: 'contact.saveToAddressBook', wid, contactName: 'Fixture Name (Preserved)' })] }));
});

it('rejects uncovered backfill targets and retains dry historical repair without sending mutations', async () => {
  const { registry, executeActions, group, readExecutedActions, transport } = fixture();
  await expect(registry.execute('official.address-book-sync.backfill', { scopeId: group.scopeId, chatId: 'foreign@g.us' }))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(transport.getGroupParticipants).not.toHaveBeenCalled();
  await expect(registry.execute('official.address-book-sync.backfill', { scopeId: group.scopeId, mode: 'repair-phone-fallbacks' }))
    .resolves.toMatchObject({ dryRun: true, mode: 'repair-phone-fallbacks', auditedContactSaves: 0 });
  expect(readExecutedActions).toHaveBeenCalledWith({ scopeId: group.scopeId, actionType: 'contact.saveToAddressBook' });
  expect(executeActions).not.toHaveBeenCalled();
});
