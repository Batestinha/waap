import { describe, expect, it, vi } from 'vitest';
import type { PluginRuntimeContext } from '../.cache/official-plugin-tests/workspace-connector/src/runtime';
import { workspaceConnectorManifest } from '../.cache/official-plugin-tests/workspace-connector/src/manifest';
import { refreshWorkspaceScopeDirectory } from '../.cache/official-plugin-tests/workspace-connector/src/scopeDirectory';
import { MemoryPluginDataStore, runtimeContext } from './platform/plugins/official/testUtils';

describe('Workspace connector v2 scope directory', () => {
  it('publishes sorted human-readable managed routes once per changed digest', async () => {
    const dataStore = new MemoryPluginDataStore();
    const replaceScopeDirectoryV2 = vi.fn(async (request) => ({
      protocolVersion: 2 as const,
      installationId: request.installationId,
      acceptedGeneration: request.generation,
      payloadSha256: request.payloadSha256,
      appliedAt: '2026-08-26T12:00:00.000Z'
    }));
    const context: PluginRuntimeContext = {
      ...runtimeContext({
        pluginId: workspaceConnectorManifest.pluginId,
        manifest: workspaceConnectorManifest,
        dataStore
      }),
      listEnabledScopes: vi.fn().mockResolvedValue([
        { scopeId: 'scope-b', kind: 'GROUP', name: 'Beta' },
        { scopeId: 'scope-a', kind: 'COMMUNITY', name: 'Alpha' }
      ]),
      coveredGroupsForScope: vi.fn(async (scopeId) => scopeId === 'scope-a'
        ? [{
            scopeId,
            groupId: 'group-z',
            groupWid: 'z@g.us',
            groupDisplayName: 'Zeta photos',
            managementMode: 'MANAGE' as const
          }, {
            scopeId,
            groupId: 'group-a',
            groupWid: 'a@g.us',
            groupDisplayName: 'Alpha photos',
            managementMode: 'ASSIST' as const
          }]
        : [])
    };

    await expect(refreshWorkspaceScopeDirectory(
      context,
      { replaceScopeDirectoryV2 },
      'wabp-primary'
    )).resolves.toBe(true);
    await expect(refreshWorkspaceScopeDirectory(
      context,
      { replaceScopeDirectoryV2 },
      'wabp-primary'
    )).resolves.toBe(false);

    expect(replaceScopeDirectoryV2).toHaveBeenCalledTimes(1);
    expect(replaceScopeDirectoryV2).toHaveBeenCalledWith(expect.objectContaining({
      protocolVersion: 2,
      installationId: 'wabp-primary',
      generation: 1,
      scopes: [{
        scopeId: 'scope-a',
        label: 'Alpha',
        chats: [
          { chatId: 'a@g.us', label: 'Alpha photos', kind: 'group' },
          { chatId: 'z@g.us', label: 'Zeta photos', kind: 'group' }
        ]
      }, {
        scopeId: 'scope-b',
        label: 'Beta',
        chats: []
      }]
    }));
  });

  it('does not commit local generation state when the remote receipt drifts', async () => {
    const dataStore = new MemoryPluginDataStore();
    const context: PluginRuntimeContext = {
      ...runtimeContext({
        pluginId: workspaceConnectorManifest.pluginId,
        manifest: workspaceConnectorManifest,
        dataStore
      }),
      listEnabledScopes: vi.fn().mockResolvedValue([]),
      coveredGroupsForScope: vi.fn().mockResolvedValue([])
    };
    const replaceScopeDirectoryV2 = vi.fn().mockResolvedValue({
      protocolVersion: 2,
      installationId: 'wabp-primary',
      acceptedGeneration: 2,
      payloadSha256: '0'.repeat(64),
      appliedAt: '2026-08-26T12:00:00.000Z'
    });

    await expect(refreshWorkspaceScopeDirectory(
      context,
      { replaceScopeDirectoryV2 },
      'wabp-primary'
    )).rejects.toThrow(/did not match/u);
    expect(dataStore.values()).toEqual([]);
  });
});
