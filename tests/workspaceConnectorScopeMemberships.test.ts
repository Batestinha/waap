import { describe, expect, it, vi } from 'vitest';
import type { PluginRuntimeContext } from '../.cache/official-plugin-tests/workspace-connector/src/runtime';
import { workspaceConnectorManifest } from '../.cache/official-plugin-tests/workspace-connector/src/manifest';
import { refreshWorkspaceScopeMemberships } from '../.cache/official-plugin-tests/workspace-connector/src/scopeMembershipDirectory';
import { MemoryPluginDataStore, runtimeContext } from './platform/plugins/official/testUtils';

describe('Workspace connector scope membership directory', () => {
  it('publishes sorted effective-scope identity membership and advances on change', async () => {
    const dataStore = new MemoryPluginDataStore();
    const memberships = new Map<string, string[]>([
      ['scope-b', []],
      ['scope-a', ['identity-z', 'identity-a', 'identity-a']]
    ]);
    const replaceScopeMembershipsV1 = vi.fn(async (request) => ({
      schemaVersion: 1 as const,
      installationId: request.installationId,
      acceptedGeneration: request.generation,
      payloadSha256: request.payloadSha256,
      appliedAt: '2026-08-27T12:00:00.000Z'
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
      currentMemberIdentityIdsForScope: vi.fn(async (scopeId) => memberships.get(scopeId) ?? [])
    };

    await expect(refreshWorkspaceScopeMemberships(
      context,
      { replaceScopeMembershipsV1 },
      'wabp-primary'
    )).resolves.toBe(true);
    await expect(refreshWorkspaceScopeMemberships(
      context,
      { replaceScopeMembershipsV1 },
      'wabp-primary'
    )).resolves.toBe(false);

    memberships.set('scope-b', ['identity-b']);
    await expect(refreshWorkspaceScopeMemberships(
      context,
      { replaceScopeMembershipsV1 },
      'wabp-primary'
    )).resolves.toBe(true);

    expect(replaceScopeMembershipsV1).toHaveBeenNthCalledWith(1, expect.objectContaining({
      schemaVersion: 1,
      installationId: 'wabp-primary',
      generation: 1,
      scopes: [
        { scopeId: 'scope-a', memberIdentityIds: ['identity-a', 'identity-z'] },
        { scopeId: 'scope-b', memberIdentityIds: [] }
      ]
    }));
    expect(replaceScopeMembershipsV1).toHaveBeenNthCalledWith(2, expect.objectContaining({
      generation: 2,
      scopes: expect.arrayContaining([
        { scopeId: 'scope-b', memberIdentityIds: ['identity-b'] }
      ])
    }));
  });

  it('keeps and exactly replays a pending generation when the Workspace receipt drifts', async () => {
    const dataStore = new MemoryPluginDataStore();
    const context: PluginRuntimeContext = {
      ...runtimeContext({
        pluginId: workspaceConnectorManifest.pluginId,
        manifest: workspaceConnectorManifest,
        dataStore
      }),
      listEnabledScopes: vi.fn().mockResolvedValue([]),
      currentMemberIdentityIdsForScope: vi.fn().mockResolvedValue([])
    };
    const driftingClient = {
      replaceScopeMembershipsV1: vi.fn().mockResolvedValue({
        schemaVersion: 1,
        installationId: 'wabp-primary',
        acceptedGeneration: 2,
        payloadSha256: '0'.repeat(64),
        appliedAt: '2026-08-27T12:00:00.000Z'
      })
    };
    await expect(refreshWorkspaceScopeMemberships(
      context,
      driftingClient,
      'wabp-primary'
    )).rejects.toThrow(/did not match/u);
    const pendingRequest = driftingClient.replaceScopeMembershipsV1.mock.calls[0]![0];
    expect(dataStore.values()).toEqual([
      expect.objectContaining({
        generation: 0,
        pending: pendingRequest
      })
    ]);

    const acceptingClient = {
      replaceScopeMembershipsV1: vi.fn(async (request) => ({
        schemaVersion: 1 as const,
        installationId: request.installationId,
        acceptedGeneration: request.generation,
        payloadSha256: request.payloadSha256,
        appliedAt: '2026-08-27T12:00:01.000Z'
      }))
    };
    await expect(refreshWorkspaceScopeMemberships(
      context,
      acceptingClient,
      'wabp-primary'
    )).resolves.toBe(true);
    expect(acceptingClient.replaceScopeMembershipsV1).toHaveBeenCalledTimes(1);
    expect(acceptingClient.replaceScopeMembershipsV1).toHaveBeenCalledWith(pendingRequest);
    expect(dataStore.values()).toEqual([
      expect.objectContaining({
        generation: 1,
        payloadSha256: pendingRequest.payloadSha256
      })
    ]);
  });
});
