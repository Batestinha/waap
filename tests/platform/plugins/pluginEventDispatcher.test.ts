import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { I18nService } from '../../../src/platform/i18n';
import { withUnitClockContext } from '../../../src/platform/governance/scopes/unitClockContext';
import { logger } from '../../../src/platform/logging/logger';
import { PluginEventDispatcher } from '../../../src/platform/pluginRuntime/runtime/pluginEventDispatcher';
import { PluginServiceRegistry } from '../../../src/platform/pluginRuntime/runtime/pluginServiceRegistry';
import type { PluginServiceRegistryProvider } from '../../../src/platform/pluginRuntime/pluginServices';
import type { PluginActionExecutor } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';
import type { PluginScopeResolver } from '../../../src/platform/pluginRuntime/runtime/pluginScopeResolver';
import type { BotPlugin } from '../../../src/platform/pluginRuntime/types';
import type { NormalizedMessage } from '../../../src/platform/transport/transportTypes';
import { identityAddressResolution } from '../../identityAddressTestDouble';
import { memoryArrivalRequests, type ArrivalRequests } from '../../../src/platform/pluginRuntime/runtime/arrivalKind';
import { enqueuePluginJob } from '../../../packages/plugin-sdk/src/jobs';
import type { PluginGetOperatorBots } from '../../../packages/plugin-sdk/src/operator-bots';
import { MessageAttachmentStore, deliveryAttachmentSettingKey } from '../../../src/platform/delivery/messageAttachmentStore';

import { withPromotionPolicy } from '../../../src/platform/pluginRuntime/runtime/promotionPolicy';
import type { TransportAdapter } from '../../../src/platform/transport/transportTypes';

describe('PluginEventDispatcher', () => {
  it('consults enabled group policies before sending native promotions', async () => {
    const policy = vi.fn(async ({ participantWid }: { participantWid: string }) => participantWid === 'bot@c.us');
    const dispatcher = dispatcherFor({
      plugins: [plugin('policy.plugin', ['participant.promotion.authorize'], { authorizeParticipantPromotion: policy })],
      manager: managerMock({ enabled: { 'policy.plugin': true } }),
      actionExecutor: actionExecutorMock()
    });
    const native = { promoteParticipant: vi.fn(async () => undefined) };
    const transport = withPromotionPolicy(() => dispatcher, native as unknown as TransportAdapter);
    await expect(transport.promoteParticipant('group@g.us', 'human@c.us')).rejects.toThrow('refused by the group policy');
    expect(native.promoteParticipant).not.toHaveBeenCalled();
    await transport.promoteParticipant('group@g.us', 'bot@c.us');
    expect(policy).toHaveBeenLastCalledWith({ unitId: 'scope-1', groupWid: 'group@g.us', participantWid: 'bot@c.us' });
    expect(native.promoteParticipant).toHaveBeenCalledOnce();
    await transport.promoteParticipant('ungoverned@g.us', 'human@c.us');
    expect(native.promoteParticipant).toHaveBeenLastCalledWith('ungoverned@g.us', 'human@c.us');
  });

  it('binds dynamic translation to the invoking scope and an enabled plugin', async () => {
    const owner = 'wording.plugin';
    const manager = managerMock({ enabled: { [owner]: true } });
    const dispatcher = dispatcherFor({ plugins: [plugin(owner, [], {})], manager, actionExecutor: actionExecutorMock() });
    const context = dispatcher.runtimeContextForPlugin(owner);
    const input = { text: 'Original wording', sourceLocale: 'en', targetLocale: 'en' };
    await expect(context.i18n.translateText(input)).resolves.toEqual({ kind: 'unavailable', reason: 'unit' });
    await expect(withUnitClockContext({ unitId: 'scope-1' }, () => context.i18n.translateText(input)))
      .resolves.toEqual({ kind: 'translated', text: input.text });
    expect(manager.isEnabled).toHaveBeenLastCalledWith(owner, 'scope-1');
    manager.isEnabled.mockResolvedValueOnce(false);
    await expect(withUnitClockContext({ unitId: 'other-scope' }, () => context.i18n.translateText(input)))
      .resolves.toEqual({ kind: 'unavailable', reason: 'unit' });
  });

  it('reports only the plugin’s catalog slots with effective attachments in an enabled scope', async () => {
    const fixture = plugin('fixture.announce', [], {});
    const inherited = 'fixture.announce.inherited';
    const cleared = 'fixture.announce.cleared';
    const scoped = 'fixture.announce.scoped';
    const other = 'other.plugin.line';
    const uncataloged = 'fixture.announce.uncataloged';
    Object.assign(fixture.manifest.defaultMessages, { [inherited]: '', [cleared]: '', [scoped]: '', [other]: '' });
    const sticker = { id: 'd7ecd56b-8dff-46fb-90b8-54829c1c0c0b', kind: 'sticker', placement: 'after' };
    const rows = new Map([
      [deliveryAttachmentSettingKey(null), { [inherited]: [sticker], [cleared]: [sticker], [other]: [sticker], [uncataloged]: [sticker] }],
      [deliveryAttachmentSettingKey('profile-1'), { [cleared]: [], [scoped]: [sticker] }]
    ]);
    const findUnique = vi.fn(async ({ where }) => ({ valueJson: { version: 1, slots: rows.get(where.whatsAppAccountId_key.key) } }));
    const messageAttachmentStore = new MessageAttachmentStore({ runtimeSetting: { findUnique } } as never, 'account-1');
    const manager = managerMock({ enabled: { 'fixture.announce': true } });
    manager.isEnabled.mockResolvedValueOnce(false);
    const dispatcher = dispatcherFor({
      plugins: [fixture], manager, actionExecutor: actionExecutorMock(), messageAttachmentStore
    });
    const context = dispatcher.runtimeContextForPlugin('fixture.announce');

    await expect(context.messageSlotsWithAttachments?.('disabled-scope')).resolves.toEqual(new Set());
    expect(findUnique).not.toHaveBeenCalled();
    await expect(context.messageSlotsWithAttachments?.('scope-1')).resolves.toEqual(new Set([inherited, scoped]));
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('provides fresh group metadata to managed group jobs only when supported', async () => {
    const owner = 'fixture.events';
    const fixture = plugin(owner, [], {});
    const base = { plugins: [fixture], manager: managerMock({ enabled: { [owner]: true } }), actionExecutor: actionExecutorMock() };
    const snapshot = { chatId: 'trip@g.us', source: 'whatsmeow.GetGroupInfo', raw: { description: 'Meeting point' } };
    const getGroupMetadataSnapshot = vi.fn().mockResolvedValue(snapshot);
    const dispatcher = dispatcherFor({ ...base, getGroupMetadataSnapshot });
    await expect(dispatcher.runtimeContextForPlugin(owner).getGroupMetadataSnapshot?.(snapshot.chatId)).resolves.toBe(snapshot);
    expect(getGroupMetadataSnapshot).toHaveBeenCalledWith(snapshot.chatId);
    expect(dispatcherFor(base).runtimeContextForPlugin(owner).getGroupMetadataSnapshot).toBeUndefined();
    const other = { ...fixture, manifest: { ...fixture.manifest, kind: 'bot' as const } };
    expect(dispatcherFor({ ...base, plugins: [other], getGroupMetadataSnapshot })
      .runtimeContextForPlugin(owner).getGroupMetadataSnapshot).toBeUndefined();
  });

  it('gives hook and job contexts the operator’s bots, and leaves the method out where the host has none', async () => {
    const bots = [{ identityId: 'identity-a', wids: ['111@s.whatsapp.net', '9001@lid'], current: true, running: true }];
    const base = { plugins: [plugin('fixture.bots', [], {})], manager: managerMock({ enabled: { 'fixture.bots': true } }), actionExecutor: actionExecutorMock() };
    const context = dispatcherFor({ ...base, getOperatorBots: async () => bots }).runtimeContextForPlugin('fixture.bots');
    await expect(context.getOperatorBots?.()).resolves.toEqual(bots);
    expect(dispatcherFor(base).runtimeContextForPlugin('fixture.bots').getOperatorBots).toBeUndefined();
  });

  it('binds host poll capabilities to runtime hook and job contexts', async () => {
    const publish = vi.fn().mockResolvedValue({ messageId: 'poll-1' });
    const fixture = plugin('fixture.polls', ['message'], { onMessage: vi.fn() });
    const dispatcher = dispatcherFor({ plugins: [fixture], manager: managerMock({ enabled: { 'fixture.polls': true } }),
      actionExecutor: actionExecutorMock(), hostPollsFor: () => ({
        polls: { publish, reconcile: vi.fn() },
        privatePolls: { publish: vi.fn(), reconcile: vi.fn(), release: vi.fn() }
      }) });
    const context = dispatcher.runtimeContextForPlugin('fixture.polls');
    await context.polls?.publish({ unitId: 'scope-1', actorIdentityId: 'identity-1', groupWid: 'group@g.us',
      input: { groupWid: 'group@g.us', question: 'Ready?', options: ['Yes', 'No'] } });
    expect(publish).toHaveBeenCalledOnce();
    expect(context.privatePolls).toBeDefined();
  });
  it('retries failed readiness recovery and acknowledges each plugin only after success', async () => {
    const first = vi.fn();
    const second = vi.fn().mockRejectedValueOnce(new Error('recovery unavailable')).mockResolvedValue(undefined);
    const dispatcher = dispatcherFor({ plugins: [plugin('fixture.first', [], { onRuntimeReady: first }),
      plugin('fixture.second', [], { onRuntimeReady: second })],
      manager: managerMock({ enabled: {} }), actionExecutor: actionExecutorMock() });
    const input = { botIdentityId: 'identity-bot', startupBeforeWorker: true };
    await expect(dispatcher.dispatchRuntimeReady(input)).rejects.toThrow('recovery unavailable');
    await dispatcher.dispatchRuntimeReady(input);
    expect(first.mock.calls.map(call => call[0].firstReadyForIdentity)).toEqual([true, false]);
    expect(second.mock.calls.map(call => call[0].firstReadyForIdentity)).toEqual([true, true]);
    await dispatcher.dispatchRuntimeReady({ ...input, startupBeforeWorker: false });
    expect(second).toHaveBeenLastCalledWith({ ...input, startupBeforeWorker: false, firstReadyForIdentity: false });
    await dispatcher.dispatchRuntimeReady({ ...input, botIdentityId: 'replacement-identity' });
    expect(second).toHaveBeenLastCalledWith({ ...input, botIdentityId: 'replacement-identity', firstReadyForIdentity: true });
    await dispatcher.shutdown();
  });

  it('waits for readiness recovery before shutting down and admits no later hooks', async () => {
    let release!: () => void;
    let entered!: () => void;
    const readyEntered = new Promise<void>(resolve => { entered = resolve; });
    const readyBlocked = new Promise<void>(resolve => { release = resolve; });
    const onShutdown = vi.fn();
    const later = vi.fn();
    const dispatcher = dispatcherFor({ plugins: [plugin('fixture.first', [], {
      onRuntimeReady: async () => { entered(); await readyBlocked; }, onShutdown
    }), plugin('fixture.second', [], { onRuntimeReady: later })],
      manager: managerMock({ enabled: {} }), actionExecutor: actionExecutorMock() });
    const ready = dispatcher.dispatchRuntimeReady({ botIdentityId: 'identity-bot', startupBeforeWorker: true });
    await readyEntered;
    const stopping = dispatcher.shutdown();
    expect(onShutdown).not.toHaveBeenCalled();
    release();
    await Promise.all([ready, stopping]);
    expect(onShutdown).toHaveBeenCalledOnce();
    expect(later).not.toHaveBeenCalled();
    await dispatcher.dispatchRuntimeReady({ botIdentityId: 'identity-bot', startupBeforeWorker: false });
    expect(later).not.toHaveBeenCalled();
  });

  it('binds queued plugin work to its owner and preserves the payload and deduplication key', async () => {
    const dispatcher = dispatcherFor({
      plugins: [plugin('owner.plugin', [], {})],
      manager: managerMock({ enabled: { 'owner.plugin': true } }), actionExecutor: actionExecutorMock()
    });
    const context = dispatcher.runtimeContextForPlugin('owner.plugin');
    await expect(enqueuePluginJob(context, { pluginId: 'other.plugin', jobName: 'fixture', payload: {} })).rejects.toThrow('matching host-bound');
    expect(context.queue.add).not.toHaveBeenCalled();
    await enqueuePluginJob(context, { pluginId: 'owner.plugin', jobName: 'fixture', unitId: 'scope-1',
      payload: { acceptedReceipt: 'receipt-1' }, delayMs: 7, dedupeKey: 'fixture:receipt-1' });
    expect(context.queue.add).toHaveBeenCalledWith('plugin.job', { type: 'plugin.job', payload: {
      pluginId: 'owner.plugin', jobName: 'fixture', unitId: 'scope-1', payload: { acceptedReceipt: 'receipt-1' }
    } }, expect.objectContaining({ delay: 7, jobId: 'fixture:receipt-1' }));
    await context.enqueuePluginJob?.({ pluginId: 'forged.plugin', jobName: 'fixture', payload: {} } as never);
    expect(context.queue.add).toHaveBeenLastCalledWith('plugin.job', expect.objectContaining({ payload: expect.objectContaining({ pluginId: 'owner.plugin' }) }), expect.anything());
  });

  it('runs a hook’s own actions for one fully managed group of an enabled scope and answers each outcome, and nothing wider', async () => {
    const owner = 'identity.plugin';
    const actionExecutor = actionExecutorMock();
    const outcomes = [{ type: 'group.setDescription', status: 'executed' }];
    actionExecutor.executeMany.mockResolvedValue(outcomes);
    const manager = managerMock({ enabled: { [owner]: true } });
    const fixture = plugin(owner, [], {});
    const dispatcher = dispatcherFor({ plugins: [fixture], manager, actionExecutor });
    const context = dispatcher.runtimeContextForPlugin(owner) as unknown as {
      executeGroupActions(input: { unitId: string; groupWid: string; actions: unknown[] }): Promise<unknown[]>; operator?: unknown };
    // Hooks never get the operator: archive exports, contacts and document sends stay at the administration boundary.
    expect(context.operator).toBeUndefined();
    const action = { type: 'group.setDescription', groupWid: 'group@g.us', description: 'Hello', reason: 'test' };
    await expect(context.executeGroupActions({ unitId: 'scope-1', groupWid: 'group@g.us', actions: [action] })).resolves.toEqual(outcomes);
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: owner, manifest: fixture.manifest, unitId: 'scope-1', groupId: 'group-1', groupWid: 'group@g.us', managementMode: 'MANAGE', actions: [action]
    }));
    expect(actionExecutor.executeMany.mock.calls[0]![0]).not.toHaveProperty('actorIdentityId');
    const refused = async (input: { unitId: string; groupWid: string; actions: unknown[] }) =>
      ((await context.executeGroupActions(input)) as Array<{ status: string; reason: string }>).map(outcome => `${outcome.status}: ${outcome.reason}`);
    // Not covered by the scope, aimed elsewhere, or a scope where the plugin is off: refused, the executor never asked.
    await expect(refused({ unitId: 'scope-1', groupWid: 'other@g.us', actions: [{ ...action, groupWid: 'other@g.us' }] }))
      .resolves.toEqual(['rejected: The group is not covered by this scope.']);
    await expect(refused({ unitId: 'scope-1', groupWid: 'group@g.us', actions: [{ ...action, groupWid: 'other@g.us' }] }))
      .resolves.toEqual(['rejected: Every action must be aimed at the given group.']);
    await expect(refused({ unitId: 'scope-2', groupWid: 'group@g.us', actions: [action] }))
      .resolves.toEqual(['rejected: The group is not covered by this scope.']);
    manager.isEnabled.mockResolvedValueOnce(false);
    await expect(refused({ unitId: 'scope-1', groupWid: 'group@g.us', actions: [action] }))
      .resolves.toEqual(['rejected: The plugin is not enabled in this scope.']);
    expect(actionExecutor.executeMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a hook’s group actions where the bot only observes the group', async () => {
    const owner = 'identity.plugin';
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({ plugins: [plugin(owner, [], {})], manager: managerMock({ enabled: { [owner]: true } }), actionExecutor,
      scopeResolver: { ...scopeResolverMock(), resolveGroupScopes: vi.fn(async () => [{ unitId: 'scope-1', botProfileId: 'profile-1', groupId: 'group-1', groupWid: 'group@g.us', managementMode: 'OBSERVE' }]) } });
    const context = dispatcher.runtimeContextForPlugin(owner) as unknown as {
      executeGroupActions(input: { unitId: string; groupWid: string; actions: unknown[] }): Promise<Array<{ status: string; reason: string }>> };
    await expect(context.executeGroupActions({ unitId: 'scope-1', groupWid: 'group@g.us', actions: [{ type: 'group.setSubject', groupWid: 'group@g.us', subject: 'x', reason: 'test' }] }))
      .resolves.toEqual([{ type: 'group.setSubject', status: 'rejected', reason: 'The bot doesn’t fully manage this group.' }]);
    expect(actionExecutor.executeMany).not.toHaveBeenCalled();
  });

  it('exposes configured message deletion to plugin runtime contexts', async () => {
    const deleteMessage = vi.fn().mockResolvedValue(undefined);
    const dispatcher = dispatcherFor({
      plugins: [plugin('deletion.plugin', [], {})],
      manager: managerMock({ enabled: { 'deletion.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      deleteMessage
    });

    const context = dispatcher.runtimeContextForPlugin('deletion.plugin');
    await expect(context.deleteMessage?.('message-1')).resolves.toBeUndefined();
    expect(deleteMessage).toHaveBeenCalledWith('message-1');
  });

  it('reveals a private message only to the single opted-in plugin that owns its persisted route', async () => {
    const receivedAt = new Date('2026-08-03T12:00:00.000Z');
    const resolveOwnerRoute = vi.fn().mockResolvedValue({
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us'
    });
    const ownerMessage = vi.fn().mockReturnValue([{ type: 'audit.record', action: 'private.seen' }]);
    const resolveUnownedRoute = vi.fn().mockResolvedValue(undefined);
    const unownedMessage = vi.fn();
    const groupOnlyRoute = vi.fn();
    const groupOnlyMessage = vi.fn();
    const actionExecutor = actionExecutorMock();
    const manager = managerMock({
      enabled: {
        'owner.plugin': true,
        'unowned.plugin': true,
        'group-only.plugin': true
      }
    });
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('owner.plugin', ['private.message'], {
          resolvePrivateMessageRoute: resolveOwnerRoute,
          onMessage: ownerMessage
        }),
        plugin('unowned.plugin', ['private.message'], {
          resolvePrivateMessageRoute: resolveUnownedRoute,
          onMessage: unownedMessage
        }),
        plugin('group-only.plugin', ['message'], {
          resolvePrivateMessageRoute: groupOnlyRoute,
          onMessage: groupOnlyMessage
        })
      ],
      manager,
      actionExecutor
    });

    await dispatcher.dispatchMessage({
      message: privateMessage(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: false,
      receivedAt
    });

    expect(resolveOwnerRoute).toHaveBeenCalledWith({
      pluginId: 'owner.plugin',
      chatId: 'user@c.us',
      actorIdentityId: 'identity-user',
      receivedAt
    });
    expect(resolveOwnerRoute.mock.calls[0]?.[0]).not.toHaveProperty('message');
    expect(resolveOwnerRoute.mock.calls[0]?.[0]).not.toHaveProperty('body');
    expect(resolveOwnerRoute.mock.calls[0]?.[0]).not.toHaveProperty('actorWid');
    expect(resolveUnownedRoute).toHaveBeenCalledTimes(1);
    expect(groupOnlyRoute).not.toHaveBeenCalled();
    expect(ownerMessage).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'owner.plugin',
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actorIdentityId: 'identity-user',
      actor: expect.objectContaining({
        identityAddress: expect.objectContaining({ identityId: 'identity-user' })
      }),
      message: expect.objectContaining({
        context: 'private',
        body: 'private secret'
      })
    }));
    expect(unownedMessage).not.toHaveBeenCalled();
    expect(groupOnlyMessage).not.toHaveBeenCalled();
    expect(actionExecutor.executeMany).toHaveBeenCalledTimes(1);
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'owner.plugin',
      unitId: 'scope-1',
      actorIdentityId: 'identity-user',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      sourceMessage: expect.objectContaining({ body: 'private secret' }),
      actions: [{ type: 'audit.record', action: 'private.seen' }]
    }));
    expect(actionExecutor.executeMany.mock.calls[0]?.[0]).not.toHaveProperty('deliveryClass');
    expect(manager.resolveDispatchConfigs).toHaveBeenCalledWith({
      pluginIds: ['owner.plugin'],
      profileIds: ['profile-1'],
      clockContexts: new Map([['profile-1', { unitId: 'profile-1', groupWid: 'group@g.us' }]])
    });
  });

  it('dispatches an exact-chat handler-authorized direct private route without a managed scope', async () => {
    const onMessage = vi.fn().mockReturnValue([{ type: 'audit.record', action: 'direct.seen' }]);
    const actionExecutor = actionExecutorMock();
    const manager = managerMock({ enabled: { 'direct.plugin': false } });
    const dispatcher = dispatcherFor({
      plugins: [plugin('direct.plugin', ['private.message'], {
        resolvePrivateMessageRoute: vi.fn().mockResolvedValue({
          unitId: 'direct:installation-1',
          privateChatId: 'user@c.us'
        }),
        onMessage
      })],
      manager,
      actionExecutor
    });

    await dispatcher.dispatchMessage({
      message: privateMessage(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: false
    });

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'direct.plugin',
      unitId: 'direct:installation-1',
      actorIdentityId: 'identity-user'
    }));
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'direct.plugin',
      unitId: 'direct:installation-1',
      actorIdentityId: 'identity-user',
      actions: [{ type: 'audit.record', action: 'direct.seen' }]
    }));
    expect(manager.resolveDispatchConfigs).toHaveBeenCalledWith({
      pluginIds: ['direct.plugin'],
      profileIds: [],
      clockContexts: new Map()
    });
  });

  it('rejects a direct private route bound to a different chat', async () => {
    const onMessage = vi.fn();
    const dispatcher = dispatcherFor({
      plugins: [plugin('direct.plugin', ['private.message'], {
        resolvePrivateMessageRoute: vi.fn().mockResolvedValue({
          unitId: 'direct:installation-1',
          privateChatId: 'different-user@c.us'
        }),
        onMessage
      })],
      manager: managerMock({ enabled: { 'direct.plugin': false } }),
      actionExecutor: actionExecutorMock()
    });

    await dispatcher.dispatchMessage({
      message: privateMessage(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: false
    });

    expect(onMessage).not.toHaveBeenCalled();
  });

  it('ignores private messages when routing is absent, invalid, ambiguous, or disabled', async () => {
    const noRouteMessage = vi.fn();
    const wrongRouteMessage = vi.fn();
    const disabledMessage = vi.fn();
    const firstAmbiguousMessage = vi.fn();
    const secondAmbiguousMessage = vi.fn();

    const noRouteDispatcher = dispatcherFor({
      plugins: [plugin('none.plugin', ['private.message'], {
        resolvePrivateMessageRoute: vi.fn().mockResolvedValue(undefined),
        onMessage: noRouteMessage
      })],
      manager: managerMock({ enabled: { 'none.plugin': true } }),
      actionExecutor: actionExecutorMock()
    });
    await noRouteDispatcher.dispatchMessage({
      message: privateMessage(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: false
    });

    const wrongRouteDispatcher = dispatcherFor({
      plugins: [plugin('wrong.plugin', ['private.message'], {
        resolvePrivateMessageRoute: vi.fn().mockResolvedValue({
          unitId: 'wrong-scope',
          groupId: 'group-1',
          groupWid: 'group@g.us'
        }),
        onMessage: wrongRouteMessage
      })],
      manager: managerMock({ enabled: { 'wrong.plugin': true } }),
      actionExecutor: actionExecutorMock()
    });
    await wrongRouteDispatcher.dispatchMessage({
      message: privateMessage(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: false
    });

    const disabledDispatcher = dispatcherFor({
      plugins: [plugin('disabled.plugin', ['private.message'], {
        resolvePrivateMessageRoute: vi.fn().mockResolvedValue({
          unitId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'group@g.us'
        }),
        onMessage: disabledMessage
      })],
      manager: managerMock({ enabled: { 'disabled.plugin': false } }),
      actionExecutor: actionExecutorMock()
    });
    await disabledDispatcher.dispatchMessage({
      message: privateMessage(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: false
    });

    const ambiguousDispatcher = dispatcherFor({
      plugins: [
        plugin('first.plugin', ['private.message'], {
          resolvePrivateMessageRoute: vi.fn().mockResolvedValue({
            unitId: 'scope-1',
            groupId: 'group-1',
            groupWid: 'group@g.us'
          }),
          onMessage: firstAmbiguousMessage
        }),
        plugin('second.plugin', ['private.message'], {
          resolvePrivateMessageRoute: vi.fn().mockResolvedValue({
            unitId: 'scope-1',
            groupId: 'group-1',
            groupWid: 'group@g.us'
          }),
          onMessage: secondAmbiguousMessage
        })
      ],
      manager: managerMock({ enabled: { 'first.plugin': true, 'second.plugin': true } }),
      actionExecutor: actionExecutorMock()
    });
    await ambiguousDispatcher.dispatchMessage({
      message: privateMessage(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: false
    });

    expect(noRouteMessage).not.toHaveBeenCalled();
    expect(wrongRouteMessage).not.toHaveBeenCalled();
    expect(disabledMessage).not.toHaveBeenCalled();
    expect(firstAmbiguousMessage).not.toHaveBeenCalled();
    expect(secondAmbiguousMessage).not.toHaveBeenCalled();
  });

  it('reveals a private poll vote only to the plugin owning its durable message route', async () => {
    const receivedAt = new Date('2026-08-03T12:05:00.000Z');
    const resolveOwnerRoute = vi.fn().mockResolvedValue({
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us'
    });
    const resolveUnownedRoute = vi.fn().mockResolvedValue(undefined);
    const ownerVote = vi.fn().mockReturnValue([{ type: 'audit.record', action: 'private-poll.seen' }]);
    const unownedVote = vi.fn();
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('owner.plugin', ['poll.vote'], {
          resolvePrivatePollVoteRoute: resolveOwnerRoute,
          onPollVote: ownerVote
        }),
        plugin('unowned.plugin', ['poll.vote'], {
          resolvePrivatePollVoteRoute: resolveUnownedRoute,
          onPollVote: unownedVote
        })
      ],
      manager: managerMock({ enabled: { 'owner.plugin': true, 'unowned.plugin': true } }),
      actionExecutor
    });

    await dispatcher.dispatchPollVote({
      vote: {
        pollWaMsgId: 'private-poll-message',
        pollChatId: 'user@c.us',
        voterWid: 'user@c.us',
        selectedOptions: [{ id: 'option-1', name: '17:00', number: 0 }],
        selectedOptionIds: ['option-1'],
        selectedOptionNames: ['17:00'],
        selectedOptionNumbers: [0]
      },
      receivedAt
    });

    expect(resolveOwnerRoute).toHaveBeenCalledWith({
      pluginId: 'owner.plugin',
      pollWaMsgId: 'private-poll-message',
      voterIdentityId: 'identity-user',
      receivedAt
    });
    const routingEnvelope = resolveOwnerRoute.mock.calls[0]?.[0];
    expect(routingEnvelope).not.toHaveProperty('selectedOptions');
    expect(routingEnvelope).not.toHaveProperty('pollChatId');
    expect(routingEnvelope).not.toHaveProperty('voterWid');
    expect(resolveUnownedRoute).toHaveBeenCalledTimes(1);
    expect(ownerVote).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'owner.plugin',
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      vote: expect.objectContaining({
        pollWaMsgId: 'private-poll-message',
        voterIdentityId: 'identity-user',
        selectedOptionIds: ['option-1']
      })
    }));
    expect(unownedVote).not.toHaveBeenCalled();
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'owner.plugin',
      unitId: 'scope-1',
      actorIdentityId: 'identity-user',
      actions: [{ type: 'audit.record', action: 'private-poll.seen' }]
    }));
  });

  it('calls onMessage only for subscribed and enabled plugins', async () => {
    const onMessage = vi.fn().mockReturnValue([{ type: 'audit.record', action: 'seen' }]);
    const skipped = vi.fn();
    const manager = managerMock({ enabled: { 'enabled.plugin': true, 'disabled.plugin': false } });
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('enabled.plugin', ['message'], { onMessage }),
        plugin('disabled.plugin', ['message'], { onMessage: skipped }),
        plugin('unsubscribed.plugin', [], { onMessage: skipped })
      ],
      manager,
      actionExecutor
    });

    await dispatcher.dispatchMessage({
      message: message(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: true,
      botIdentityId: 'identity-bot'
    });

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      mentionsBot: true,
      botIdentityId: 'identity-bot'
    }));
    expect(onMessage.mock.calls[0]?.[0]).not.toHaveProperty('botWid');
    expect(onMessage.mock.calls[0]?.[0]).not.toHaveProperty('botWids');
    expect(skipped).not.toHaveBeenCalled();
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'enabled.plugin',
      sourceMessage: expect.objectContaining({ id: 'msg-1', chatId: 'group@g.us' }),
      actions: [{ type: 'audit.record', action: 'seen' }]
    }));
    expect(manager.resolveDispatchConfigs).toHaveBeenCalledWith({
      pluginIds: ['enabled.plugin', 'disabled.plugin'],
      profileIds: ['profile-1'],
      clockContexts: new Map([['profile-1', { unitId: 'profile-1', groupWid: 'group@g.us' }]])
    });
    expect(manager.isEnabled).not.toHaveBeenCalled();
    expect(manager.resolveConfig).not.toHaveBeenCalled();
  });

  it('audits hook failures and continues dispatching', async () => {
    const healthy = vi.fn();
    const audit = auditMock();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('bad.plugin', ['message'], { onMessage: vi.fn().mockRejectedValue(new Error('hook failed')) }),
        plugin('good.plugin', ['message'], { onMessage: healthy })
      ],
      manager: managerMock({ enabled: { 'bad.plugin': true, 'good.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      audit
    });

    await dispatcher.dispatchMessage({
      message: message(),
      actorWid: 'user@c.us',
      isCommandLike: false,
      mentionsBot: false
    });

    expect(healthy).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.hook.failed',
      targetJson: expect.objectContaining({ pluginId: 'bad.plugin', hook: 'onMessage' })
    }));
  });

  it('dispatches plugin jobs to the target subscribed plugin', async () => {
    const onPluginJob = vi.fn();
    const otherJob = vi.fn();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('target.plugin', ['plugin.job'], { onPluginJob }),
        plugin('other.plugin', ['plugin.job'], { onPluginJob: otherJob })
      ],
      manager: managerMock({ enabled: { 'target.plugin': true, 'other.plugin': true } }),
      actionExecutor: actionExecutorMock()
    });

    await dispatcher.dispatchPluginJob({
      pluginId: 'target.plugin',
      jobName: 'digest',
      unitId: 'scope-1',
      payload: { ok: true }
    });

    expect(onPluginJob).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'target.plugin',
      jobName: 'digest',
      payload: { ok: true }
    }));
    expect(otherJob).not.toHaveBeenCalled();

    await dispatcher.dispatchPluginJob({
      pluginId: 'target.plugin',
      jobName: 'undeclared.job',
      unitId: 'scope-1',
      payload: {}
    });
    expect(onPluginJob).toHaveBeenCalledTimes(1);
  });

  it('records an explicit group job by its original queue identity when no member can begin', async () => {
    const lease = vi.fn(async () => ({ lease: null, reason: 'no_eligible_responder', candidates: 0 }));
    const onPluginJob = vi.fn();
    const route = { assignment: { id: 'duty' }, unitId: 'unit', botProfileId: 'profile', groupId: 'group-1',
      groupWid: 'group@g.us', managementMode: 'MANAGE', candidates: [] };
    const dispatcher = dispatcherFor({
      plugins: [plugin('target.plugin', ['plugin.job'], { onPluginJob })],
      manager: managerMock({ enabled: { 'target.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      assignments: { routes: vi.fn(async () => [route]), claim: lease } as never
    });
    await dispatcher.dispatchPluginJob({
      pluginId: 'target.plugin', jobName: 'digest', unitId: 'unit', groupWid: 'group@g.us', payload: { retainedInQueue: true },
      queuedJob: { id: 'job-1', bindingId: 'bot-1', timestamp: 1000 }
    });
    expect(lease).toHaveBeenCalledExactlyOnceWith(route, 'job:bot-1:job-1:1000:target.plugin',
      { input: { kind: 'job', jobId: 'job-1', queuedAt: 1000, pluginId: 'target.plugin' } });
    expect(onPluginJob).not.toHaveBeenCalled();
  });

  it("Bot Profiles v2: dispatches configured jobs only through a serving profile", async () => {
    const onPluginJob = vi.fn();
    const info = vi.spyOn(logger, 'info');
    const run = async (input: { v2: boolean; acting: boolean; isUnit?: boolean; withScope?: boolean }) => {
      const scopeResolver = {
        ...scopeResolverMock(),
        resolveScope: vi.fn(async () => input.acting
          ? { unitId: 'unit-1', botProfileId: 'profile-1', groupId: 'group-1', groupWid: 'group@g.us', managementMode: 'MANAGE' }
          : undefined),
        scopesAreUnits: vi.fn(async () => input.v2),
        isUnit: vi.fn(async () => input.isUnit ?? true)
      };
      const dispatcher = dispatcherFor({
        plugins: [plugin('target.plugin', ['plugin.job'], { onPluginJob })],
        manager: managerMock({ enabled: { 'target.plugin': true } }),
        actionExecutor: actionExecutorMock(),
        scopeResolver: scopeResolver as unknown as ReturnType<typeof scopeResolverMock>
      });
      onPluginJob.mockClear();
      await expect(dispatcher.dispatchPluginJob({ pluginId: 'target.plugin', jobName: 'digest', payload: {},
        ...(input.withScope === false ? { groupWid: 'group@g.us' } : { unitId: 'unit-1' }) })).resolves.toBeUndefined();
      return onPluginJob.mock.calls.map(([event]) => event.unitId);
    };
    try {
      // v2, a unit where this bot acts in no chat: the hook is not called and the job completes.
      expect(await run({ v2: true, acting: false })).toEqual([]);
      expect(info).toHaveBeenCalledWith({ pluginId: 'target.plugin', jobName: 'digest', unitId: 'unit-1' },
        'Plugin job skipped: this bot acts in no chat of the unit');
      // v2, acting: the hook runs, with the profile this bot uses there.
      expect(await run({ v2: true, acting: true })).toEqual(['unit-1']);
      // A non-unit ID cannot supply an enabled profile. A group can still resolve one.
      expect(await run({ v2: true, acting: false, isUnit: false })).toEqual([]);
      expect(await run({ v2: true, acting: false, withScope: false })).toEqual(['scope-1']);
      expect(await run({ v2: false, acting: false })).toEqual([]);
      expect(info.mock.calls.filter(([, message]) => message === 'Plugin job skipped: this bot acts in no chat of the unit')).toHaveLength(2);
    } finally {
      info.mockRestore();
    }
  });

  it('continues installed-available lifecycle jobs while their scope is disabled', async () => {
    const onPluginJob = vi.fn();
    const lifecyclePlugin = plugin('lifecycle.plugin', ['plugin.job'], { onPluginJob });
    lifecyclePlugin.manifest.backgroundJobs = [
      'poll.publish',
      'poll.finalize',
      'poll.deliver',
      'poll.cleanup'
    ];
    lifecyclePlugin.manifest.backgroundJobAvailability = 'installed';
    const manager = managerMock({ enabled: { 'lifecycle.plugin': false } });
    const installedJobRuns = vi.fn();
    const runWithInstalledJob: NonNullable<PluginServiceRegistryProvider['runWithInstalledJob']> = async <T>(
      _pluginId: string,
      _jobName: string,
      run: () => Promise<T>
    ): Promise<T> => {
      installedJobRuns(_pluginId, _jobName);
      return run();
    };
    const dispatcher = dispatcherFor({
      plugins: [lifecyclePlugin],
      manager,
      actionExecutor: actionExecutorMock(),
      services: {
        forPlugin: vi.fn(() => ({ call: vi.fn() })),
        runWithInstalledJob
      }
    });

    for (const jobName of lifecyclePlugin.manifest.backgroundJobs) {
      await dispatcher.dispatchPluginJob({
        pluginId: 'lifecycle.plugin',
        jobName,
        unitId: 'scope-1',
        payload: { jobName }
      });
    }

    expect(onPluginJob).toHaveBeenCalledTimes(4);
    expect(onPluginJob.mock.calls.map(([event]) => event.jobName)).toEqual([
      'poll.publish',
      'poll.finalize',
      'poll.deliver',
      'poll.cleanup'
    ]);
    expect(manager.resolveDispatchConfigs).toHaveBeenCalledTimes(4);
    expect(installedJobRuns).toHaveBeenCalledTimes(4);
    expect(installedJobRuns.mock.calls.map(([pluginId, jobName]) => [pluginId, jobName])).toEqual([
      ['lifecycle.plugin', 'poll.publish'],
      ['lifecycle.plugin', 'poll.finalize'],
      ['lifecycle.plugin', 'poll.deliver'],
      ['lifecycle.plugin', 'poll.cleanup']
    ]);

    await dispatcher.dispatchPluginJob({
      pluginId: 'lifecycle.plugin',
      jobName: 'undeclared.job',
      unitId: 'scope-1',
      payload: {}
    });
    expect(onPluginJob).toHaveBeenCalledTimes(4);
  });

  it('preserves service-call provenance for a disabled installed lifecycle job', async () => {
    const manager = managerMock({
      enabled: { 'provider.plugin': true, 'lifecycle.plugin': false }
    });
    const serviceHandler = vi.fn(async () => ({ ok: true }));
    const serviceRegistry = new PluginServiceRegistry({
      pluginManager: manager as never,
      identityAddresses: {
        resolveStableIdentityById: vi.fn(async (identityId: string) =>
          identityAddressResolution(`${identityId}@c.us`))
      } as never,
      audit: auditMock(),
      logger
    });
    const providerManifest = manifest('provider.plugin', []);
    providerManifest.services = [{
      serviceId: 'provider.lifecycle.v1',
      methods: [{ name: 'publish', access: 'mutation' }]
    }];
    serviceRegistry.register({ manifest: providerManifest }, [{
      serviceId: 'provider.lifecycle.v1',
      methods: [{
        name: 'publish',
        access: 'mutation',
        inputSchema: z.object({ pollId: z.string() }),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: serviceHandler
      }]
    }]);
    const lifecycleManifest = manifest('lifecycle.plugin', ['plugin.job']);
    lifecycleManifest.backgroundJobs = ['poll.publish'];
    lifecycleManifest.backgroundJobAvailability = 'installed';
    const lifecyclePlugin: BotPlugin = {
      manifest: lifecycleManifest,
      registerHooks: (context) => ({
        onPluginJob: async () => {
          await context.services!.call({
            serviceId: 'provider.lifecycle.v1',
            method: 'publish',
            unitId: 'scope-1',
            input: { pollId: 'poll-1' }
          });
        }
      })
    };
    const dispatcher = dispatcherFor({
      plugins: [lifecyclePlugin],
      manager,
      actionExecutor: actionExecutorMock(),
      services: serviceRegistry
    });

    await expect(dispatcher.dispatchPluginJob({
      pluginId: 'lifecycle.plugin',
      jobName: 'poll.publish',
      unitId: 'scope-1',
      payload: { pollId: 'poll-1' }
    })).resolves.toBeUndefined();
    expect(serviceHandler).toHaveBeenCalledTimes(1);
  });

  it('passes plugin services to plugin job hooks', async () => {
    const onPluginJob = vi.fn().mockReturnValue([
      { type: 'message.sendText', chatId: 'group@g.us', text: 'background digest' }
    ]);
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    const boundServices = { call: vi.fn() };
    const services = { forPlugin: vi.fn(() => boundServices) };
    const actionExecutor = actionExecutorMock();
    let registeredContext: unknown;
    const dispatcher = dispatcherFor({
      plugins: [
        {
          manifest: manifest('target.plugin', ['plugin.job']),
          registerHooks: (context) => {
            registeredContext = context;
            return { onPluginJob };
          }
        }
      ],
      manager: managerMock({ enabled: { 'target.plugin': true } }),
      actionExecutor,
      services,
      releasePollSendReceipt
    });

    await dispatcher.dispatchPluginJob({
      pluginId: 'target.plugin',
      jobName: 'digest',
      unitId: 'scope-1',
      payload: { ok: true }
    });

    expect(registeredContext).toEqual(expect.objectContaining({
      services: boundServices,
      getCurrentBotWid: expect.any(Function),
      getAuthoritativeGroupParticipantSnapshot: expect.any(Function),
      releasePollSendReceipt: expect.any(Function)
    }));
    await expect((registeredContext as { getCurrentBotWid(): Promise<string> }).getCurrentBotWid())
      .resolves.toBe('bot@c.us');
    await expect((registeredContext as {
      getAuthoritativeGroupParticipantSnapshot(groupWid: string): Promise<unknown>;
    }).getAuthoritativeGroupParticipantSnapshot('group@g.us')).resolves.toMatchObject({
      providerId: 'whatsmeow',
      botWid: 'bot@c.us'
    });
    await expect((registeredContext as {
      releasePollSendReceipt(chatId: string, idempotencyKey: string): Promise<boolean>;
    }).releasePollSendReceipt('group@g.us', 'poll-key')).resolves.toBe(true);
    expect(releasePollSendReceipt).toHaveBeenCalledWith(
      'group@g.us',
      'poll-key',
      'target.plugin'
    );
    expect(services.forPlugin).toHaveBeenCalledWith('target.plugin');
    expect(onPluginJob).toHaveBeenCalledTimes(1);
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      actions: [{ type: 'message.sendText', chatId: 'group@g.us', text: 'background digest' }]
    }));
    expect(actionExecutor.executeMany.mock.calls[0]?.[0]).not.toHaveProperty('deliveryClass');
  });

  it('fails targeted plugin jobs after auditing hook failures', async () => {
    const audit = auditMock();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('target.plugin', ['plugin.job'], {
          onPluginJob: vi.fn().mockRejectedValue(new Error('job hook failed'))
        })
      ],
      manager: managerMock({ enabled: { 'target.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      audit
    });

    await expect(dispatcher.dispatchPluginJob({
      pluginId: 'target.plugin',
      jobName: 'digest',
      unitId: 'scope-1',
      payload: { ok: true }
    })).rejects.toThrow('job hook failed');

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.hook.failed',
      targetJson: expect.objectContaining({
        pluginId: 'target.plugin',
        hook: 'onPluginJob',
        subscription: 'plugin.job'
      })
    }));
  });

  it('dispatches group dismantle lifecycle events to subscribed plugins', async () => {
    const onGroupDismantled = vi.fn();
    const skipped = vi.fn();
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('events.plugin', ['group.dismantled'], { onGroupDismantled }),
        plugin('other.plugin', ['message'], { onGroupDismantled: skipped })
      ],
      manager: managerMock({ enabled: { 'events.plugin': true, 'other.plugin': true } }),
      actionExecutor
    });

    await dispatcher.dispatchGroupDismantled({
      receivedAt: new Date('2026-07-12T00:00:00.000Z'),
      source: { kind: 'native_control', controlId: 'group.dismantle' },
      result: {
        chatId: 'group@g.us',
        alreadyAbsent: false,
        steps: [],
        removedParticipantWids: [],
        failedParticipantRemovals: [],
        communityUnlinked: false,
        left: true,
        chatDeleted: true,
        managementMarkedLeft: true
      }
    });

    expect(onGroupDismantled).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'events.plugin',
      unitId: 'scope-1',
      chatId: 'group@g.us',
      source: { kind: 'native_control', controlId: 'group.dismantle' }
    }));
    expect(skipped).not.toHaveBeenCalled();
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'events.plugin',
      actions: []
    }));
  });

  it('tells subscribed plugins that a scope moved to this account (onUnitTransfer)', async () => {
    const onUnitTransfer = vi.fn(async () => [{ type: 'message.sendText' as const, chatId: 'group@g.us', text: 'hi' }]);
    const skipped = vi.fn();
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('onboarding.plugin', ['unit.transferred'], { onUnitTransfer }),
        plugin('other.plugin', ['message'], { onUnitTransfer: skipped })
      ],
      manager: managerMock({ enabled: { 'onboarding.plugin': true, 'other.plugin': true } }),
      actionExecutor
    });

    await dispatcher.dispatchUnitTransfer({
      unitId: 'scope-1', transferId: 'transfer-1', fromRuntimeBindingId: 'bot-giz', toRuntimeBindingId: 'bot-mag',
      fromBotIdentityId: 'identity-giz', toBotIdentityId: 'identity-mag',
      transferredAt: new Date('2026-12-01T12:00:00.000Z'), receivedAt: new Date('2026-12-01T12:00:05.000Z')
    });

    expect(onUnitTransfer).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'onboarding.plugin', unitId: 'scope-1', profileId: 'profile-1', transferId: 'transfer-1',
      fromRuntimeBindingId: 'bot-giz', toRuntimeBindingId: 'bot-mag', fromBotIdentityId: 'identity-giz', toBotIdentityId: 'identity-mag'
    }));
    expect(skipped).not.toHaveBeenCalled();
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'onboarding.plugin', unitId: 'scope-1', actions: [{ type: 'message.sendText', chatId: 'group@g.us', text: 'hi' }]
    }));
  });

  it('exposes scoped chat archive export to subscribed hooks without allowing an authorization bypass', async () => {
    const exportChatArchive = vi.fn(async () => ({
      filename: 'group-archive.html',
      mimeType: 'text/html; charset=utf-8',
      buffer: Buffer.from('<html>archive</html>'),
      messageCount: 1,
      chatTitle: 'Group',
      format: 'html' as const
    }));
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('archive.plugin', ['participant.change']),
        registerHooks: (context) => ({
          async onParticipantChange(event) {
            const document = await context.exportChatArchive?.({
              unitId: event.unitId,
              actorWid: event.affectedIdentities[0]!.canonicalWid,
              chatId: event.chatId,
              format: 'html',
              skipAuthorization: true
            });
            return [{
              type: 'audit.record',
              action: 'archive.exported',
              metadataJson: { filename: document?.filename }
            }];
          }
        })
      }],
      manager: managerMock({ enabled: { 'archive.plugin': true } }),
      actionExecutor,
      exportChatArchive
    });

    await dispatcher.dispatchParticipantChange({
      event: {
        id: 'join-1',
        chatId: 'group@g.us',
        affectedWids: ['new@c.us'],
        action: 'join',
        timestamp: new Date()
      },
      botIdentityIds: []
    });

    expect(exportChatArchive).toHaveBeenCalledWith({
      unitId: 'scope-1',
      actorWid: 'new@c.us',
      chatId: 'group@g.us',
      format: 'html',
      skipAuthorization: false
    });
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'archive.plugin',
      actions: [expect.objectContaining({ action: 'archive.exported' })]
    }));
  });

  it('tells plugins how each person arrived: joined, added, or let in on request', async () => {
    const seen: string[] = [];
    const dispatcher = dispatcherFor({
      plugins: [plugin('arrival.plugin', ['participant.change'], {
        async onParticipantChange(event) {
          seen.push(event.action);
        }
      })],
      manager: managerMock({ enabled: { 'arrival.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      arrivalRequests: memoryArrivalRequests()
    });
    const change = async (action: 'join' | 'add' | 'membership_request', affectedWids: string[], actorWid?: string) =>
      dispatcher.dispatchParticipantChange({
        event: { id: `change-${seen.length}`, chatId: 'group@g.us', affectedWids, action, timestamp: new Date(), ...(actorWid ? { actorWid } : {}) },
        botIdentityIds: []
      });

    // whatsmeow says `join`, Baileys `add`, for everyone: WhatsApp's actor tells them apart.
    await change('join', ['new@c.us']);
    await change('add', ['bot@c.us'], 'bot-device@lid');
    await change('join', ['new@c.us'], 'user@c.us');
    await change('membership_request', ['asker@c.us']);
    await change('join', ['asker@c.us'], 'bot@c.us');
    await change('join', ['asker@c.us'], 'bot@c.us');

    expect(seen).toEqual(['join', 'join', 'add', 'membership_request', 'membership_approved', 'add']);
  });

  it('counts an arrival as an add when the join requests cannot be read', async () => {
    const seen: string[] = [];
    const dispatcher = dispatcherFor({
      plugins: [plugin('arrival.plugin', ['participant.change'], {
        async onParticipantChange(event) {
          seen.push(event.action);
        }
      })],
      manager: managerMock({ enabled: { 'arrival.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      arrivalRequests: { remember: async () => { throw new Error('redis down'); }, approved: async () => { throw new Error('redis down'); } }
    });
    await dispatcher.dispatchParticipantChange({
      event: { id: 'request-1', chatId: 'group@g.us', affectedWids: ['asker@c.us'], action: 'membership_request', timestamp: new Date() },
      botIdentityIds: []
    });
    await dispatcher.dispatchParticipantChange({
      event: { id: 'arrival-1', chatId: 'group@g.us', affectedWids: ['asker@c.us'], actorWid: 'bot@c.us', action: 'join', timestamp: new Date() },
      botIdentityIds: []
    });
    expect(seen).toEqual(['membership_request', 'add']);
  });

  it('exposes scoped multi-document archive export without allowing an authorization bypass', async () => {
    const document = {
      filename: 'group-archive-part-001-of-002.html',
      mimeType: 'text/html; charset=utf-8',
      buffer: Buffer.from('<html>archive part</html>'),
      messageCount: 1,
      chatTitle: 'Group',
      format: 'html' as const,
      part: {
        partNumber: 1,
        partCount: 2,
        firstMessageAt: new Date('2026-07-01T00:00:00.000Z'),
        lastMessageAt: new Date('2026-07-01T23:00:00.000Z')
      }
    };
    const exportChatArchiveSet = vi.fn(async () => ({
      format: 'html' as const,
      documents: [document],
      messageCount: 2,
      messageTypeCounts: { chat: 2 },
      placeholderMessageTypeCounts: {},
      chatTitle: 'Group'
    }));
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('archive.plugin', ['participant.change']),
        registerHooks: (context) => ({
          async onParticipantChange(event) {
            const documentSet = await context.exportChatArchiveSet?.({
              unitId: event.unitId,
              actorWid: event.affectedIdentities[0]!.canonicalWid,
              chatId: event.chatId,
              format: 'html',
              skipAuthorization: true
            });
            return [{
              type: 'audit.record',
              action: 'archive.set-exported',
              metadataJson: { documentCount: documentSet?.documents.length }
            }];
          }
        })
      }],
      manager: managerMock({ enabled: { 'archive.plugin': true } }),
      actionExecutor,
      exportChatArchiveSet
    });

    await dispatcher.dispatchParticipantChange({
      event: {
        id: 'join-1',
        chatId: 'group@g.us',
        affectedWids: ['new@c.us'],
        action: 'join',
        timestamp: new Date()
      },
      botIdentityIds: []
    });

    expect(exportChatArchiveSet).toHaveBeenCalledWith(expect.objectContaining({
      unitId: 'scope-1',
      chatId: 'group@g.us',
      format: 'html',
      skipAuthorization: false
    }));
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      actions: [expect.objectContaining({
        action: 'archive.set-exported',
        metadataJson: { documentCount: 1 }
      })]
    }));
  });

  it('exposes archived stickers only for chats in the plugin scope and stages them through the plugin media store', async () => {
    const sticker = { mediaId: 'm1', messageId: 'false_group@g.us_S1_a@lid', chatId: 'group@g.us', timestamp: new Date(), fromMe: false, mimeType: 'image/webp' };
    const archivedStickers = {
      list: vi.fn(async () => [sticker]),
      download: vi.fn(async () => ({ messageId: sticker.messageId, mimeType: 'image/webp', buffer: Buffer.from('RIFF') }))
    };
    const stageBuffer = vi.fn(async () => ({ ok: true, media: { id: 'staged' } }));
    const audit = auditMock();
    const checks = vi.fn();
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('sticker.plugin', ['participant.change']),
        registerHooks: (context) => ({
          async onParticipantChange() {
            const archive = context.archivedStickers!;
            await expect(archive.list({ unitId: 'outside-scope', chatId: 'group@g.us' })).rejects.toThrow('is not in plugin scope outside-scope');
            await expect(archive.stage({ unitId: 'scope-1', chatId: 'other@g.us', mediaId: 'm1' })).rejects.toThrow('is not in plugin scope scope-1');
            await expect(archive.list({ unitId: 'scope-1', chatId: 'group@g.us', afterMediaId: 'm0', limit: 5000 })).resolves.toEqual([sticker]);
            await expect(archive.stage({ unitId: 'scope-1', chatId: 'group@g.us', mediaId: 'm1', maxBytes: 99 })).resolves.toEqual({ ok: true, media: { id: 'staged' } });
            archivedStickers.download.mockResolvedValueOnce(null as never);
            await expect(archive.stage({ unitId: 'scope-1', chatId: 'group@g.us', mediaId: 'gone' })).resolves.toMatchObject({ ok: false, reason: 'not-found' });
            checks();
          }
        })
      }],
      manager: managerMock({ enabled: { 'sticker.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      audit,
      archivedStickers,
      mediaStoreFactory: () => ({ stageBuffer })
    });

    await dispatcher.dispatchParticipantChange({
      event: { id: 'join-2', chatId: 'group@g.us', affectedWids: ['new@c.us'], action: 'join', timestamp: new Date() },
      botIdentityIds: []
    });

    expect(checks).toHaveBeenCalledTimes(1);
    expect(archivedStickers.list).toHaveBeenCalledExactlyOnceWith({ chatId: 'group@g.us', afterMediaId: 'm0', limit: 200 });
    expect(archivedStickers.download).toHaveBeenCalledWith('group@g.us', 'm1', 'scope-1');
    expect(stageBuffer).toHaveBeenCalledExactlyOnceWith(
      { messageId: sticker.messageId, mimeType: 'image/webp', buffer: Buffer.from('RIFF') },
      { fallbackFilename: 'sticker.webp', maxBytes: 99 }
    );
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      unitId: 'scope-1', action: 'plugin.archive.stickers.listed', targetJson: { pluginId: 'sticker.plugin', chatId: 'group@g.us' }, metadataJson: { count: 1 }
    }));
  });

  it('tells plugins how a membership request was made', async () => {
    const seen: unknown[] = [];
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('gate.plugin', ['participant.change']),
        registerHooks: () => ({ async onParticipantChange(event) { seen.push(event); } })
      }],
      manager: managerMock({ enabled: { 'gate.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      audit: auditMock()
    });
    await dispatcher.dispatchParticipantChange({
      event: { id: 'req-1', chatId: 'group@g.us', actorWid: 'member@c.us', affectedWids: ['new@c.us'], action: 'membership_request',
        requestMethod: 'non_admin_add', requestAttributeKeys: ['request_method'], timestamp: new Date() },
      botIdentityIds: []
    });
    await dispatcher.dispatchParticipantChange({
      event: { id: 'join-9', chatId: 'group@g.us', affectedWids: ['new@c.us'], action: 'join', requestMethod: 'invite_link', timestamp: new Date() },
      botIdentityIds: []
    });
    expect(seen[0]).toMatchObject({ action: 'membership_request', requestMethod: 'non_admin_add' });
    expect(seen[1]).toMatchObject({ action: 'join' });
    expect(seen[1]).not.toHaveProperty('requestMethod');
  });

  it('lets an enabled plugin favourite stickers on the bot account and audits it', async () => {
    const setFavoriteStickers = vi.fn(async (files: unknown[]) => ({ count: files.length }));
    const audit = auditMock();
    const checks = vi.fn();
    const file = { filename: 'a.webp', mimeType: 'image/webp', buffer: Buffer.from('RIFF') };
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('sticker.plugin', ['participant.change']),
        registerHooks: (context) => ({
          async onParticipantChange() {
            await expect(context.accountStickers!.setFavorite({ unitId: 'scope-1', files: [file, file], favorite: true })).resolves.toEqual({ count: 2 });
            await expect(context.accountStickers!.setFavorite({ unitId: 'scope-1', files: [file], favorite: false })).resolves.toEqual({ count: 1 });
            checks();
          }
        })
      }],
      manager: managerMock({ enabled: { 'sticker.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      audit,
      setFavoriteStickers
    });
    await dispatcher.dispatchParticipantChange({
      event: { id: 'join-3', chatId: 'group@g.us', affectedWids: ['new@c.us'], action: 'join', timestamp: new Date() },
      botIdentityIds: []
    });
    expect(checks).toHaveBeenCalledTimes(1);
    expect(setFavoriteStickers).toHaveBeenNthCalledWith(1, [file, file], true);
    expect(setFavoriteStickers).toHaveBeenNthCalledWith(2, [file], false);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ unitId: 'scope-1', action: 'plugin.account.stickers.favorited', targetJson: { pluginId: 'sticker.plugin' }, metadataJson: { count: 2 } }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.account.stickers.unfavorited', metadataJson: { count: 1 } }));
  });

  it('lists the bot account\'s favourite stickers for an enabled plugin without auditing the read', async () => {
    const setFavoriteStickers = vi.fn(async (files: unknown[]) => ({ count: files.length }));
    const listFavoriteStickerIds = vi.fn(async () => ['a'.repeat(64), 'b'.repeat(64)]);
    const audit = auditMock();
    const manager = managerMock({ enabled: { 'sticker.plugin': true } });
    const checks = vi.fn();
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('sticker.plugin', ['participant.change']),
        registerHooks: (context) => ({
          async onParticipantChange() {
            await expect(context.accountStickers!.listFavorites!({ unitId: 'scope-1' })).resolves.toEqual({ ids: ['a'.repeat(64), 'b'.repeat(64)] });
            manager.isEnabled.mockResolvedValueOnce(false);
            await expect(context.accountStickers!.listFavorites!({ unitId: 'scope-2' })).rejects.toThrow('not enabled in scope scope-2');
            checks();
          }
        })
      }],
      manager,
      actionExecutor: actionExecutorMock(),
      audit,
      setFavoriteStickers,
      listFavoriteStickerIds
    });
    await dispatcher.dispatchParticipantChange({
      event: { id: 'join-4', chatId: 'group@g.us', affectedWids: ['new@c.us'], action: 'join', timestamp: new Date() },
      botIdentityIds: []
    });
    expect(checks).toHaveBeenCalledTimes(1);
    expect(listFavoriteStickerIds).toHaveBeenCalledTimes(1);
    expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: expect.stringContaining('plugin.account.stickers') }));
  });

  it('leaves listFavorites undefined when the host cannot list favourites', async () => {
    const checks = vi.fn();
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('sticker.plugin', ['participant.change']),
        registerHooks: (context) => ({
          async onParticipantChange() {
            expect(context.accountStickers).toBeDefined();
            expect(context.accountStickers!.listFavorites).toBeUndefined();
            checks();
          }
        })
      }],
      manager: managerMock({ enabled: { 'sticker.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      audit: auditMock(),
      setFavoriteStickers: vi.fn()
    });
    await dispatcher.dispatchParticipantChange({
      event: { id: 'join-5', chatId: 'group@g.us', affectedWids: ['new@c.us'], action: 'join', timestamp: new Date() },
      botIdentityIds: []
    });
    expect(checks).toHaveBeenCalledTimes(1);
  });

  it('rejects multi-document archive export outside the active plugin scope', async () => {
    const exportChatArchiveSet = vi.fn();
    const onParticipantChange = vi.fn();
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('archive.plugin', ['participant.change']),
        registerHooks: (context) => ({
          async onParticipantChange(event) {
            await expect(context.exportChatArchiveSet?.({
              unitId: 'outside-scope',
              actorWid: event.affectedIdentities[0]!.canonicalWid,
              chatId: event.chatId,
              format: 'html',
              skipAuthorization: true
            })).rejects.toThrow('is not in plugin scope outside-scope');
            onParticipantChange();
          }
        })
      }],
      manager: managerMock({ enabled: { 'archive.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      exportChatArchiveSet
    });

    await dispatcher.dispatchParticipantChange({
      event: {
        id: 'join-1',
        chatId: 'group@g.us',
        affectedWids: ['new@c.us'],
        action: 'join',
        timestamp: new Date()
      },
      botIdentityIds: []
    });

    expect(onParticipantChange).toHaveBeenCalledTimes(1);
    expect(exportChatArchiveSet).not.toHaveBeenCalled();
  });

  it('counts what a native history share could carry only for a chat in the plugin scope, up to the join', async () => {
    const counted = { messageCount: 26, limit: 100, overLimit: false, since: new Date('2026-11-24T12:33:30Z'), until: new Date('2026-12-08T12:33:30Z') };
    const countNativeHistory = vi.fn(async () => counted);
    const joinedAt = new Date('2026-12-08T12:33:30Z');
    const results: unknown[] = [];
    const dispatcher = dispatcherFor({
      plugins: [{
        manifest: manifest('archive.plugin', ['participant.change']),
        registerHooks: (context) => ({
          async onParticipantChange(event) {
            await expect(context.countNativeHistory?.({ unitId: 'outside-scope', chatId: event.chatId }))
              .rejects.toThrow('is not in plugin scope outside-scope');
            results.push(await context.countNativeHistory?.({ unitId: event.unitId, chatId: event.chatId, until: event.occurredAt }));
          }
        })
      }],
      manager: managerMock({ enabled: { 'archive.plugin': true } }),
      actionExecutor: actionExecutorMock(),
      countNativeHistory
    });

    await dispatcher.dispatchParticipantChange({
      event: { id: 'join-1', chatId: 'group@g.us', affectedWids: ['new@c.us'], action: 'join', timestamp: joinedAt },
      botIdentityIds: []
    });

    expect(results).toEqual([counted]);
    expect(countNativeHistory).toHaveBeenCalledTimes(1);
    expect(countNativeHistory).toHaveBeenCalledWith('group@g.us', joinedAt);
  });

  it('resolves participant identities and deduplicates authoritative bot identity IDs before invoking hooks', async () => {
    const onParticipantChange = vi.fn().mockReturnValue([{ type: 'audit.record', action: 'seen' }]);
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('identity.plugin', ['participant.change'], { onParticipantChange })
      ],
      manager: managerMock({ enabled: { 'identity.plugin': true } }),
      actionExecutor
    });

    await dispatcher.dispatchParticipantChange({
      event: {
        id: 'join-1',
        chatId: 'group@g.us',
        actorWid: 'operator@lid',
        affectedWids: ['bot-device@lid'],
        action: 'join',
        timestamp: new Date(),
        raw: { providerParticipantId: 'bot-device@lid' }
      },
      botIdentityIds: ['identity:bot@c.us', 'identity:bot@c.us']
    });

    expect(onParticipantChange).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentity: expect.objectContaining({
        identityId: 'identity:operator@lid',
        sourceWid: 'operator@lid'
      }),
      affectedIdentities: [expect.objectContaining({
        identityId: 'identity:bot@c.us',
        sourceWid: 'bot-device@lid',
        deliveryChatId: 'bot@c.us'
      })],
      botIdentityIds: ['identity:bot@c.us']
    }));
    expect(onParticipantChange.mock.calls[0]?.[0]).not.toHaveProperty('affectedWids');
    expect(onParticipantChange.mock.calls[0]?.[0]).not.toHaveProperty('botWids');
    expect(onParticipantChange.mock.calls[0]?.[0]).not.toHaveProperty('botIdentities');
    expect(onParticipantChange.mock.calls[0]?.[0]).not.toHaveProperty('raw');
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'identity.plugin',
      actions: [{ type: 'audit.record', action: 'seen' }]
    }));
  });

  it('ignores a stale group coverage notification after the chat moves to a different unit', async () => {
    const onGroupUnitCovered = vi.fn();
    const manager = managerMock({ enabled: { 'coverage.plugin': true } });
    const dispatcher = dispatcherFor({
      plugins: [plugin('coverage.plugin', ['group.unit.covered'], { onGroupUnitCovered })],
      manager, actionExecutor: actionExecutorMock()
    });
    await dispatcher.dispatchGroupUnitCovered({
      unitId: 'old-unit', groupId: 'group-1', groupWid: 'group@g.us',
      managementMode: 'MANAGE', source: 'community-inheritance',
      previousEnrollmentStatus: 'DISCOVERED', newEnrollmentStatus: 'ENROLLED',
      previousManagementMode: 'OBSERVE', newManagementMode: 'MANAGE'
    });
    expect(manager.resolveDispatchConfigs).not.toHaveBeenCalled();
    expect(onGroupUnitCovered).not.toHaveBeenCalled();
  });

  it('dispatches group scope coverage events to subscribed plugins', async () => {
    const onGroupUnitCovered = vi.fn().mockReturnValue([{ type: 'audit.record', action: 'covered' }]);
    const skipped = vi.fn();
    const actionExecutor = actionExecutorMock();
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('coverage.plugin', ['group.unit.covered'], { onGroupUnitCovered }),
        plugin('message.plugin', ['message'], { onGroupUnitCovered: skipped })
      ],
      manager: managerMock({ enabled: { 'coverage.plugin': true, 'message.plugin': true } }),
      actionExecutor
    });

    await dispatcher.dispatchGroupUnitCovered({
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      groupDisplayName: 'Group',
      managementMode: 'MANAGE',
      source: 'community-inheritance',
      communityGroupWid: 'community@g.us',
      linkedParentChatId: 'community@g.us',
      previousEnrollmentStatus: 'DISCOVERED',
      newEnrollmentStatus: 'ENROLLED',
      previousManagementMode: 'OBSERVE',
      newManagementMode: 'MANAGE'
    });

    expect(onGroupUnitCovered).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'coverage.plugin',
      unitId: 'scope-1',
      profileId: 'profile-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      groupDisplayName: 'Group',
      source: 'community-inheritance',
      communityGroupWid: 'community@g.us'
    }));
    expect(skipped).not.toHaveBeenCalled();
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'coverage.plugin',
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      actions: [{ type: 'audit.record', action: 'covered' }]
    }));
  });
});

describe('PluginEventDispatcher private profile contexts (Bot Profiles v2)', () => {
  const walking = { key: 'COMMUNITY:unit-walk:p-walk', source: 'COMMUNITY' as const, unitId: 'unit-walk', botProfileId: 'p-walk', label: 'Walking club · Walking club' };
  const group5 = { key: 'COMMUNITY:unit-walk:p-g5', source: 'COMMUNITY' as const, unitId: 'unit-walk', botProfileId: 'p-g5', label: 'Walking club · Group 5' };
  const helpdesk = { key: 'PRIVATE:p-help', source: 'PRIVATE' as const, unitId: 'direct:person:identity-user', botProfileId: 'p-help', label: 'Help desk' };

  function profileManager(enabled: Record<string, string[]>) {
    const manager = managerMock({ enabled: Object.fromEntries(Object.keys(enabled).map((pluginId) => [pluginId, true])) });
    manager.isEnabled.mockImplementation((pluginId: string, profileId?: string) =>
      Promise.resolve(Boolean(profileId && enabled[pluginId]?.includes(profileId))));
    return manager;
  }

  type Context = { key: string; source: 'GROUP' | 'COMMUNITY' | 'PRIVATE'; unitId: string; botProfileId: string; label: string };
  function contextsOf(contexts: Context[], remembered?: Context) {
    return {
      contextsFor: vi.fn(async () => contexts),
      rememberedChoice: vi.fn(async () => remembered)
    };
  }

  it('delivers a message in the one context whose profile enables the plugin', async () => {
    const seen: Array<{ unitId: string; privateContext: unknown; clock: unknown }> = [];
    const { currentUnitClockContext } = await import('../../../src/platform/governance/scopes/unitClockContext');
    const onMessage = vi.fn(async (event: { unitId: string; privateContext?: unknown }) => {
      seen.push({ unitId: event.unitId, privateContext: event.privateContext, clock: currentUnitClockContext(event.unitId) });
      return [];
    });
    const manager = profileManager({ 'events.plugin': ['p-g5'] });
    const ask = vi.fn();
    const dispatcher = dispatcherFor({
      plugins: [plugin('events.plugin', ['private.profile.message'], { onMessage })],
      manager, actionExecutor: actionExecutorMock(),
      privateContexts: contextsOf([walking, group5, helpdesk]), askPrivateContext: ask
    });
    await dispatcher.dispatchMessage({ message: privateMessage(), actorWid: 'user@c.us', isCommandLike: false, mentionsBot: false });
    expect(ask).not.toHaveBeenCalled();
    expect(seen).toEqual([{
      unitId: 'unit-walk',
      privateContext: { source: 'COMMUNITY', unitId: 'unit-walk', profileId: 'p-g5', botProfileId: 'p-g5', label: 'Walking club · Group 5' },
      clock: expect.objectContaining({ unitId: 'unit-walk', botProfileId: 'p-g5' })
    }]);
    expect(manager.resolveDispatchConfigs).toHaveBeenCalledWith(expect.objectContaining({ profileIds: ['p-g5'] }));
  });

  it('asks once for every waiting plugin when several contexts could answer, and delivers the answer', async () => {
    const eventsMessage = vi.fn(async () => []);
    const notesMessage = vi.fn(async () => []);
    const ask = vi.fn(async () => undefined);
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('events.plugin', ['private.profile.message'], { onMessage: eventsMessage }),
        plugin('notes.plugin', ['private.profile.message'], { onMessage: notesMessage }),
        plugin('legacy.plugin', ['private.message'], { onMessage: vi.fn(async () => []) })
      ],
      manager: profileManager({ 'events.plugin': ['p-walk', 'p-g5'], 'notes.plugin': ['p-g5', 'p-help'], 'legacy.plugin': ['p-walk'] }),
      actionExecutor: actionExecutorMock(),
      privateContexts: contextsOf([walking, group5, helpdesk]), askPrivateContext: ask
    });
    await dispatcher.dispatchMessage({ message: privateMessage(), actorWid: 'user@c.us', isCommandLike: false, mentionsBot: false });
    expect(eventsMessage).not.toHaveBeenCalled();
    expect(notesMessage).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({
      pluginIds: ['events.plugin', 'notes.plugin'],
      contexts: [walking, group5, helpdesk]
    }));

    await dispatcher.dispatchPrivateContextAnswer({ message: privateMessage(), actor: { wid: 'user@c.us', identityAddress: { identityId: 'identity-user' } } as never,
      pluginIds: ['events.plugin', 'notes.plugin'], context: walking });
    expect(eventsMessage).toHaveBeenCalledOnce();
    expect(eventsMessage).toHaveBeenCalledWith(expect.objectContaining({ unitId: 'unit-walk', privateContext: expect.objectContaining({ botProfileId: 'p-walk' }) }));
    expect(notesMessage).not.toHaveBeenCalled();
  });

  it('uses the remembered answer instead of asking', async () => {
    const onMessage = vi.fn(async () => []);
    const ask = vi.fn();
    const dispatcher = dispatcherFor({
      plugins: [plugin('events.plugin', ['private.profile.message'], { onMessage })],
      manager: profileManager({ 'events.plugin': ['p-walk', 'p-g5'] }), actionExecutor: actionExecutorMock(),
      privateContexts: contextsOf([walking, group5], group5), askPrivateContext: ask
    });
    await dispatcher.dispatchMessage({ message: privateMessage(), actorWid: 'user@c.us', isCommandLike: false, mentionsBot: false });
    expect(ask).not.toHaveBeenCalled();
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ privateContext: expect.objectContaining({ botProfileId: 'p-g5' }) }));
  });

  it('leaves a conversation a plugin has claimed with that plugin', async () => {
    const claimed = vi.fn(async () => []);
    const profileMessage = vi.fn(async () => []);
    const contexts = contextsOf([walking]);
    const dispatcher = dispatcherFor({
      plugins: [
        plugin('flow.plugin', ['private.message'], {
          onMessage: claimed,
          resolvePrivateMessageRoute: async () => ({ unitId: 'direct:flow-1', privateChatId: 'user@c.us' })
        }),
        plugin('events.plugin', ['private.profile.message'], { onMessage: profileMessage })
      ],
      manager: profileManager({ 'events.plugin': ['p-walk'] }), actionExecutor: actionExecutorMock(),
      privateContexts: contexts
    });
    await dispatcher.dispatchMessage({ message: privateMessage(), actorWid: 'user@c.us', isCommandLike: false, mentionsBot: false });
    expect(claimed).toHaveBeenCalledOnce();
    expect(profileMessage).not.toHaveBeenCalled();
    expect(contexts.contextsFor).not.toHaveBeenCalled();
  });
});

function dispatcherFor(input: {
  plugins: BotPlugin[];
  manager: ReturnType<typeof managerMock>;
  actionExecutor: ReturnType<typeof actionExecutorMock>;
  audit?: ReturnType<typeof auditMock> | undefined;
  exportChatArchive?: ReturnType<typeof vi.fn> | undefined;
  exportChatArchiveSet?: ReturnType<typeof vi.fn> | undefined;
  countNativeHistory?: ReturnType<typeof vi.fn> | undefined;
  archivedStickers?: { list: ReturnType<typeof vi.fn>; download: ReturnType<typeof vi.fn> } | undefined;
  setFavoriteStickers?: ReturnType<typeof vi.fn> | undefined;
  listFavoriteStickerIds?: ReturnType<typeof vi.fn> | undefined;
  mediaStoreFactory?: ((pluginId: string) => unknown) | undefined;
  services?: PluginServiceRegistryProvider | undefined;
  hostPollsFor?: ((plugin: BotPlugin) => { polls: { publish: ReturnType<typeof vi.fn>; reconcile: ReturnType<typeof vi.fn> };
    privatePolls: { publish: ReturnType<typeof vi.fn>; reconcile: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> } }) | undefined;
  releasePollSendReceipt?: ReturnType<typeof vi.fn> | undefined;
  deleteMessage?: ReturnType<typeof vi.fn> | undefined;
  messageAttachmentStore?: MessageAttachmentStore | undefined;
  getGroupMetadataSnapshot?: ConstructorParameters<typeof PluginEventDispatcher>[0]['getGroupMetadataSnapshot'];
  getOperatorBots?: PluginGetOperatorBots | undefined;
  arrivalRequests?: ArrivalRequests | undefined;
  scopeResolver?: ReturnType<typeof scopeResolverMock> | undefined;
  privateContexts?: ConstructorParameters<typeof PluginEventDispatcher>[0]['privateContexts'];
  askPrivateContext?: ConstructorParameters<typeof PluginEventDispatcher>[0]['askPrivateContext'];
  assignments?: ConstructorParameters<typeof PluginEventDispatcher>[0]['assignments'];
}) {
  return new PluginEventDispatcher({
    ...(input.arrivalRequests ? { arrivalRequests: input.arrivalRequests } : {}),
    ...(input.privateContexts ? { privateContexts: input.privateContexts } : {}),
    ...(input.askPrivateContext ? { askPrivateContext: input.askPrivateContext } : {}),
    ...(input.assignments ? { assignments: input.assignments } : {}),
    plugins: input.plugins,
    config: {} as never,
    pluginManager: input.manager as never,
    scopeSettings: input.manager as never,
    actionExecutor: input.actionExecutor as unknown as PluginActionExecutor,
    scopeResolver: (input.scopeResolver ?? scopeResolverMock()) as unknown as PluginScopeResolver,
    logger,
    audit: input.audit ?? auditMock(),
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n: new I18nService(),
    messageAttachmentStore: input.messageAttachmentStore,
    resolveIdentityAddress: async (wid: string) => {
      if (wid === 'user@c.us') {
        return {
          ...identityAddressResolution(wid, [wid, 'authoritative@lid']),
          identityId: 'identity-user'
        };
      }
      if (wid === 'bot@c.us' || wid === 'bot-device@lid') {
        return identityAddressResolution(wid, ['bot@c.us', 'bot-device@lid'], 'bot@c.us');
      }
      return identityAddressResolution(wid);
    },
    getCurrentBotWid: vi.fn().mockResolvedValue('bot@c.us'),
    getGroupMetadataSnapshot: input.getGroupMetadataSnapshot,
    getOperatorBots: input.getOperatorBots,
    getAuthoritativeGroupParticipantSnapshot: vi.fn().mockResolvedValue({
      participants: [],
      providerId: 'whatsmeow',
      observedAt: new Date('2026-08-10T09:00:00.000Z'),
      botWid: 'bot@c.us'
    }),
    ...(input.releasePollSendReceipt
      ? { releasePollSendReceipt: input.releasePollSendReceipt }
      : {}),
    ...(input.deleteMessage ? { deleteMessage: input.deleteMessage } : {}),
    ...(input.exportChatArchive ? { exportChatArchive: input.exportChatArchive as never } : {}),
    ...(input.exportChatArchiveSet ? { exportChatArchiveSet: input.exportChatArchiveSet as never } : {}),
    ...(input.countNativeHistory ? { countNativeHistory: input.countNativeHistory as never } : {}),
    ...(input.archivedStickers ? { archivedStickers: input.archivedStickers as never } : {}),
    ...(input.setFavoriteStickers ? { setFavoriteStickers: input.setFavoriteStickers as never } : {}),
    ...(input.listFavoriteStickerIds ? { listFavoriteStickerIds: input.listFavoriteStickerIds as never } : {}),
    ...(input.mediaStoreFactory ? { mediaStoreFactory: input.mediaStoreFactory as never } : {}),
    ...(input.services ? { services: input.services as never } : {}),
    ...(input.hostPollsFor ? { hostPollsFor: input.hostPollsFor as never } : {})
  });
}

function plugin(pluginId: string, eventSubscriptions: BotPlugin['manifest']['eventSubscriptions'], hooks: ReturnType<NonNullable<BotPlugin['registerHooks']>>): BotPlugin {
  return {
    manifest: manifest(pluginId, eventSubscriptions),
    registerHooks: () => hooks
  };
}

function manifest(pluginId: string, eventSubscriptions: BotPlugin['manifest']['eventSubscriptions']): BotPlugin['manifest'] {
  return {
    pluginId,
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.1.0',
    messageNamespace: pluginId,
    descriptionKey: `${pluginId}.description`,
    defaultMessages: { [`${pluginId}.description`]: 'Test plugin.' },
    commands: [],
    eventSubscriptions,
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}).strict(),
    dangerousActions: [],
    backgroundJobs: ['digest'],
    cancellation: { workflows: [] }
  };
}

function managerMock(input: { enabled: Record<string, boolean> }) {
  return {
    isEnabled: vi.fn((pluginId: string) => Promise.resolve(input.enabled[pluginId] ?? false)),
    resolveConfig: vi.fn(() => Promise.resolve({ config: {}, sources: [] })),
    resolveDispatchConfigs: vi.fn(async ({ pluginIds, profileIds }: { pluginIds: string[]; profileIds: string[] }) => {
      const result = new Map<string, Map<string, unknown>>();
      for (const profileId of profileIds) {
        const scopeResult = new Map<string, unknown>();
        for (const pluginId of pluginIds) {
          if (input.enabled[pluginId]) {
            scopeResult.set(pluginId, { kind: 'enabled', pluginId, profileId, config: {}, sources: [] });
          }
        }
        if (scopeResult.size > 0) {
          result.set(profileId, scopeResult);
        }
      }
      return result;
    })
  };
}

function actionExecutorMock() {
  return {
    executeMany: vi.fn().mockResolvedValue(undefined)
  };
}

function scopeResolverMock() {
  return {
    isUnit: vi.fn().mockResolvedValue(false),
    resolveEffectiveUnitIds: vi.fn(async (unitId: string) => [unitId]),
    resolveGroupScopes: vi.fn(async (groupWid: string) => groupWid === 'group@g.us'
      ? [{
          unitId: 'scope-1', botProfileId: 'profile-1',
          groupId: 'group-1',
          groupWid: 'group@g.us',
          managementMode: 'MANAGE'
        }]
      : []),
    resolveGroupLifecycleScopes: vi.fn().mockResolvedValue([
      {
        unitId: 'scope-1', botProfileId: 'profile-1',
        groupId: 'group-1',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      }
    ]),
    resolveScope: vi.fn().mockResolvedValue({
      unitId: 'scope-1', botProfileId: 'profile-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    })
  };
}

function auditMock() {
  return {
    record: vi.fn().mockResolvedValue(undefined)
  };
}

function message(): NormalizedMessage {
  return {
    id: 'msg-1',
    chatId: 'group@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date(),
    type: 'chat',
    body: 'hello',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group'
  };
}

function privateMessage(): NormalizedMessage {
  return {
    ...message(),
    chatId: 'user@c.us',
    type: 'document',
    body: 'private secret',
    hasMedia: true,
    context: 'private'
  };
}
