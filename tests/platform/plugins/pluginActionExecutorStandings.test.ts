import { describe, expect, it, vi } from 'vitest';
import { PluginActionExecutor } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import { IdentityAddressTestDouble } from '../../identityAddressTestDouble';
import { MockTransportAdapter } from '../../support/transportTypes';

describe('PluginActionExecutor member standings', () => {
  it('records and clears standings in the executing plugin scope only', async () => {
    const { executor, standings, audit, transport } = harness();
    const endsAt = new Date('2026-12-01T00:00:00.000Z');

    await executor.execute({
      ...input(['member.setStanding', 'member.clearStanding']),
      action: { type: 'member.setStanding', identityId: 'identity-x', standing: 'suspended', caseRef: 'case-1', endsAt, reason: 'flooding' }
    });
    await executor.execute({
      ...input(['member.setStanding', 'member.clearStanding']),
      action: { type: 'member.clearStanding', identityId: 'identity-x', caseRef: 'case-1', reason: 'served' }
    });

    expect(standings.setStanding).toHaveBeenCalledWith({
      pluginId: 'test.moderation', scopeId: 'scope-1', identityId: 'identity-x',
      standing: 'suspended', caseRef: 'case-1', reason: 'flooding', endsAt
    });
    expect(standings.clearStanding).toHaveBeenCalledWith({
      pluginId: 'test.moderation', scopeId: 'scope-1', identityId: 'identity-x', caseRef: 'case-1'
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
    expect(transport.sentMessages).toHaveLength(0);
  });

  it.each(['OBSERVE', 'ASSIST'] as const)('rejects standings in %s mode', async (managementMode) => {
    const { executor, standings, audit } = harness();
    await executor.execute({
      ...input(['member.setStanding']),
      managementMode,
      action: { type: 'member.setStanding', identityId: 'identity-x', standing: 'expelled', caseRef: 'case-2', reason: 'spam' }
    });
    expect(standings.setStanding).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.rejected',
      metadataJson: { reason: `Action member.setStanding is not allowed in ${managementMode} mode` }
    }));
  });

  it('rejects standings the manifest does not declare', async () => {
    const { executor, standings, audit } = harness();
    await executor.execute({
      ...input([]),
      action: { type: 'member.setStanding', identityId: 'identity-x', standing: 'expelled', caseRef: 'case-3', reason: 'spam' }
    });
    expect(standings.setStanding).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.rejected',
      metadataJson: { reason: 'Dangerous action member.setStanding is not declared in plugin manifest' }
    }));
  });

  it('stops the rest of the batch when a standing marked abortBatchOnFailure cannot be recorded', async () => {
    const { executor, standings } = harness();
    standings.setStanding.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(executor.execute({
      ...input(['member.setStanding']),
      action: { type: 'member.setStanding', identityId: 'identity-x', standing: 'suspended', caseRef: 'case-5', reason: 'test', abortBatchOnFailure: true }
    })).rejects.toThrow('database unavailable');
  });

  it('fails visibly when the runtime has no standing store', async () => {
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const executor = new PluginActionExecutor({
      transport: new MockTransportAdapter(),
      queue: { add: vi.fn() } as never,
      audit,
      groups: { attach: vi.fn(), setGroupSubject: vi.fn(), registerLinkedCommunityChild: vi.fn() } as never,
      identityAddresses: new IdentityAddressTestDouble([]) as never
    });
    await executor.execute({
      ...input(['member.setStanding']),
      action: { type: 'member.setStanding', identityId: 'identity-x', standing: 'suspended', caseRef: 'case-4', reason: 'test' }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: expect.objectContaining({ reason: expect.stringContaining('Member standings are unavailable') })
    }));
  });
});

function harness() {
  const transport = new MockTransportAdapter();
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const standings = {
    setStanding: vi.fn().mockResolvedValue({ status: 'recorded', retainedGroupIds: [] }),
    clearStanding: vi.fn().mockResolvedValue('cleared')
  };
  const executor = new PluginActionExecutor({
    transport,
    queue: { add: vi.fn() } as never,
    audit,
    memberStandings: standings,
    groups: { attach: vi.fn(), setGroupSubject: vi.fn(), registerLinkedCommunityChild: vi.fn() } as never,
    identityAddresses: new IdentityAddressTestDouble([]) as never
  });
  return { executor, standings, audit, transport };
}

function input(dangerousActions: string[]) {
  return {
    pluginId: 'test.moderation',
    manifest: {
      pluginId: 'test.moderation',
      kind: 'managed_group',
      version: '0.1.0',
      coreApiRange: '^0.3.24',
      messageNamespace: 'test.moderation',
      commands: [],
      eventSubscriptions: ['message'],
      requiredPermissions: [],
      requiredBotCapabilities: [],
      dangerousActions,
      backgroundJobs: []
    } as unknown as PluginManifest,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us'
  };
}
