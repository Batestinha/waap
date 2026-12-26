import { describe, expect, it, vi } from 'vitest';
import { PluginActionExecutor } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import { IdentityAddressTestDouble } from '../../identityAddressTestDouble';
import { MockTransportAdapter } from '../../support/transportTypes';

describe('PluginActionExecutor retired member standings', () => {
  it.each([
    { type: 'member.setStanding' as const, identityId: 'identity-x', standing: 'suspended' as const, caseRef: 'case-1', reason: 'flooding' },
    { type: 'member.clearStanding' as const, identityId: 'identity-x', caseRef: 'case-1', reason: 'served' }
  ])('fails $type visibly: WABP keeps no moderation state', async (action) => {
    const { executor, audit, transport } = harness();
    await executor.execute({ ...input(['member.setStanding', 'member.clearStanding']), action });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: expect.objectContaining({ reason: expect.stringContaining('Member standings are retired') })
    }));
    expect(transport.sentMessages).toHaveLength(0);
  });

  it('stops the rest of a batch that still marks a standing abortBatchOnFailure', async () => {
    const { executor } = harness();
    await expect(executor.execute({
      ...input(['member.setStanding']),
      action: { type: 'member.setStanding', identityId: 'identity-x', standing: 'suspended', caseRef: 'case-5', reason: 'test', abortBatchOnFailure: true }
    })).rejects.toThrow('Member standings are retired');
  });

  it('still rejects an undeclared standing action before it runs', async () => {
    const { executor, audit } = harness();
    await executor.execute({
      ...input([]),
      action: { type: 'member.setStanding', identityId: 'identity-x', standing: 'expelled', caseRef: 'case-3', reason: 'spam' }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.rejected',
      metadataJson: { reason: 'Dangerous action member.setStanding is not declared in plugin manifest' }
    }));
  });
});

function harness() {
  const transport = new MockTransportAdapter();
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const executor = new PluginActionExecutor({
    coversGroup: async () => true,
    transport,
    queue: { add: vi.fn() } as never,
    audit,
    groups: { registerCandidate: vi.fn(), setGroupSubject: vi.fn(), registerLinkedCommunityChild: vi.fn() } as never,
    identityAddresses: new IdentityAddressTestDouble([]) as never
  });
  return { executor, audit, transport };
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
    unitId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us'
  };
}
