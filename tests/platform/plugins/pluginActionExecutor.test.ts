import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PluginActionExecutor } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import { MockTransportAdapter, type GroupCapabilities } from '../../../src/platform/transport/transportTypes';

describe('PluginActionExecutor', () => {
  it('rejects destructive actions in OBSERVE mode', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['message.delete']),
      managementMode: 'OBSERVE',
      action: { type: 'message.delete', messageId: 'msg-1', reason: 'spam' }
    });

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.rejected'
    }));
  });

  it('allows text but rejects mutation in ASSIST mode', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['group.removeParticipant']),
      managementMode: 'ASSIST',
      action: { type: 'message.sendText', chatId: 'group@g.us', text: 'Review needed' }
    });
    await executor.execute({
      ...baseInput(['group.removeParticipant']),
      managementMode: 'ASSIST',
      action: { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' }
    });

    expect(transport.sentMessages).toMatchObject([
      { kind: 'text', chatId: 'group@g.us' }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.rejected' }));
  });

  it('executes declared dangerous actions in MANAGE mode when capabilities permit', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['group.removeParticipant']),
      managementMode: 'MANAGE',
      action: { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' }
    });

    expect(transport.sentMessages).toMatchObject([
      { kind: 'removeParticipant', chatId: 'group@g.us', payload: { participantWid: 'user@c.us' } }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  it('rejects dangerous actions not declared by the manifest', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'MANAGE',
      action: { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' }
    });

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.rejected' }));
  });

  it('rejects actions when required capability is missing', async () => {
    const transport = new MockTransportAdapter('bot@mock', [], [], {}, {}, {}, {
      ...capabilities(),
      canRemoveMembers: false
    });
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['group.removeParticipant']),
      managementMode: 'MANAGE',
      action: { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' }
    });

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.rejected',
      metadataJson: { reason: 'Bot capability missing: canRemoveMembers' }
    }));
  });

  it('audits failed transport operations and continues later actions', async () => {
    class FailingTransport extends MockTransportAdapter {
      override async removeParticipant(): Promise<void> {
        throw new Error('transport failed');
      }
    }
    const transport = new FailingTransport();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.executeMany({
      ...baseInput(['group.removeParticipant']),
      managementMode: 'MANAGE',
      actions: [
        { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' },
        { type: 'message.sendText', chatId: 'group@g.us', text: 'done' }
      ]
    });

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'transport failed' }
    }));
    expect(transport.sentMessages).toMatchObject([{ kind: 'text' }]);
  });

  it('validates declared plugin job names', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const audit = auditMock();
    const executor = executorFor({ audit, queue });

    await executor.execute({
      ...baseInput([], ['digest']),
      managementMode: 'OBSERVE',
      action: {
        type: 'plugin.enqueueJob',
        pluginId: 'test.plugin',
        jobName: 'unknown',
        runAt: new Date(),
        payload: {}
      }
    });
    await executor.execute({
      ...baseInput([], ['digest']),
      managementMode: 'OBSERVE',
      action: {
        type: 'plugin.enqueueJob',
        pluginId: 'test.plugin',
        jobName: 'digest',
        runAt: new Date(),
        payload: {}
      }
    });

    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith('plugin.job', expect.any(Object), expect.any(Object));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'Plugin job is not declared in manifest: unknown' }
    }));
  });
});

function executorFor(input: {
  transport?: MockTransportAdapter | undefined;
  audit: ReturnType<typeof auditMock>;
  queue?: { add: ReturnType<typeof vi.fn> } | undefined;
}): PluginActionExecutor {
  return new PluginActionExecutor({
    transport: input.transport ?? new MockTransportAdapter(),
    audit: input.audit,
    queue: (input.queue ?? { add: vi.fn().mockResolvedValue(undefined) }) as never
  });
}

function baseInput(dangerousActions: string[], backgroundJobs: string[] = []) {
  return {
    pluginId: 'test.plugin',
    manifest: manifest(dangerousActions, backgroundJobs),
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us'
  };
}

function manifest(dangerousActions: string[], backgroundJobs: string[]): PluginManifest {
  return {
    pluginId: 'test.plugin',
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'test.plugin',
    descriptionKey: 'test.plugin.description',
    defaultMessages: { 'test.plugin.description': 'Test plugin.' },
    commands: [],
    eventSubscriptions: ['message'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}).strict(),
    dangerousActions,
    backgroundJobs
  };
}

function capabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}

function auditMock() {
  return {
    record: vi.fn().mockResolvedValue(undefined)
  };
}
