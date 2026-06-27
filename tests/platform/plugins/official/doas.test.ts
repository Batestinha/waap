import { EnrollmentStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { planDoasActions } from '../../../../src/plugins/official/doas/actionPlanner';
import { parseDoasConfig } from '../../../../src/plugins/official/doas/config';
import { doasPlugin } from '../../../../src/plugins/official/doas';
import { doasManifest } from '../../../../src/plugins/official/doas/manifest';
import { publishDoasPoll } from '../../../../src/plugins/official/doas/service';
import { resolveDoasFanoutTargets } from '../../../../src/plugins/official/doas/targetResolver';
import { validatePluginManifest } from '../../../../src/platform/pluginRuntime/manifest';
import { MockTransportAdapter } from '../../../../src/platform/transport/transportTypes';
import { commandHarness } from './testUtils';

describe('official.doas', () => {
  it('validates its manifest and default config', () => {
    expect(() => validatePluginManifest(doasManifest)).not.toThrow();
    expect(parseDoasConfig({})).toMatchObject({
      enabled: false,
      requireConfirmForHighRisk: true,
      fanout: {
        enabled: false,
        requireExplicitFlag: true,
        maxTargets: 25,
        includeParentByDefault: false
      }
    });
  });

  it('plans group locks through command actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    const result = await harness.run('/doas lock maintenance window');

    expect(result.text).toBe('official.doas.planned');
    expect(result.pluginActions).toEqual([
      expect.objectContaining({
        type: 'group.lockMessages',
        groupWid: 'group@g.us',
        reason: 'maintenance window'
      })
    ]);
  });

  it('requires confirmation for high-risk admin actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    const rejected = await harness.run('/doas promote user@c.us');
    const accepted = await harness.run('/doas promote user@c.us --confirm');

    expect(rejected.text).toBe('official.doas.confirmRequired');
    expect(rejected.pluginActions).toBeUndefined();
    expect(accepted.pluginActions).toEqual([
      expect.objectContaining({
        type: 'group.promoteParticipant',
        groupWid: 'group@g.us',
        userWid: 'user@c.us'
      })
    ]);
  });

  it('requires a quoted message for delete', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    const result = await harness.run('/doas delete');

    expect(result.text).toBe('official.doas.deleteReplyRequired');
    expect(result.pluginActions).toBeUndefined();
  });

  it('rejects fan-out when disabled or when the dynamic fan-out permission is unavailable', async () => {
    const disabled = commandHarness(doasPlugin, { enabled: true });
    const missingPermission = commandHarness(doasPlugin, {
      enabled: true,
      fanout: { enabled: true }
    });

    await expect(disabled.run('/doas lock --fanout children --confirm'))
      .resolves.toMatchObject({ text: 'official.doas.fanoutDisabled' });
    await expect(missingPermission.run('/doas lock --fanout children --confirm'))
      .resolves.toMatchObject({ text: 'official.doas.fanoutPermissionDenied' });
  });

  it('keeps high-risk confirmation enforcement in the pure planner', () => {
    expect(planDoasActions({
      actionName: 'remove',
      targets: [{ groupWid: 'group@g.us' }],
      config: parseDoasConfig({ enabled: true }),
      confirmed: false,
      fanout: false,
      userWid: 'user@c.us'
    })).toEqual({ ok: false, reason: 'confirm-required' });
  });

  it('publishes polls through the doas service and returns the message id', async () => {
    const transport = new MockTransportAdapter();
    const audit = { record: vi.fn().mockResolvedValue(undefined) };

    await expect(publishDoasPoll({
      sender: transport,
      audit,
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true })
    }, {
      actorWid: 'admin@c.us',
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No'],
      sourcePluginId: 'official.events'
    })).resolves.toEqual({ messageId: 'mock-poll-1' });

    expect(transport.sentMessages).toContainEqual({
      chatId: 'group@g.us',
      kind: 'poll',
      payload: {
        question: 'Climbing?',
        options: ['Yes', 'No'],
        config: { allowMultipleAnswers: false }
      }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'doas.poll.published',
      scopeId: 'scope-1',
      groupId: 'group-1'
    }));
  });

  it('resolves enrolled community child groups for fan-out', async () => {
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'community-group',
          chatId: 'community@g.us',
          displayName: 'Community',
          communityMetadata: null
        })),
        findMany: vi.fn(async () => [
          {
            id: 'child-a',
            chatId: 'child-a@g.us',
            displayName: 'Child A',
            communityMetadata: { linkedParentChatId: 'community@g.us' }
          },
          {
            id: 'child-b',
            chatId: 'child-b@g.us',
            displayName: 'Child B',
            communityMetadata: { linkedParentChatId: 'community@g.us' }
          }
        ])
      }
    };

    await expect(resolveDoasFanoutTargets({
      rootGroupWid: 'community@g.us',
      mode: 'children',
      includeParentByDefault: false,
      db: db as never,
      botProfileId: 'test-bot'
    })).resolves.toEqual([
      { groupId: 'child-a', groupWid: 'child-a@g.us', label: 'Child A' },
      { groupId: 'child-b', groupWid: 'child-b@g.us', label: 'Child B' }
    ]);
    expect(db.groupRegistry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        botProfileId: 'test-bot',
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityMetadata: { is: { linkedParentChatId: 'community@g.us' } }
      })
    }));
  });
});
