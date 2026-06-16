import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { I18nService } from '../../../src/platform/i18n';
import { logger } from '../../../src/platform/logging/logger';
import { PluginEventDispatcher } from '../../../src/platform/pluginRuntime/runtime/pluginEventDispatcher';
import type { PluginActionExecutor } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';
import type { PluginScopeResolver } from '../../../src/platform/pluginRuntime/runtime/pluginScopeResolver';
import type { BotPlugin } from '../../../src/platform/pluginRuntime/types';
import type { NormalizedMessage } from '../../../src/platform/transport/transportTypes';

describe('PluginEventDispatcher', () => {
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
      isCommandLike: false
    });

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(skipped).not.toHaveBeenCalled();
    expect(actionExecutor.executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'enabled.plugin',
      actions: [{ type: 'audit.record', action: 'seen' }]
    }));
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
      isCommandLike: false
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
      scopeId: 'scope-1',
      payload: { ok: true }
    });

    expect(onPluginJob).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'target.plugin',
      jobName: 'digest',
      payload: { ok: true }
    }));
    expect(otherJob).not.toHaveBeenCalled();
  });
});

function dispatcherFor(input: {
  plugins: BotPlugin[];
  manager: ReturnType<typeof managerMock>;
  actionExecutor: ReturnType<typeof actionExecutorMock>;
  audit?: ReturnType<typeof auditMock> | undefined;
}) {
  return new PluginEventDispatcher({
    plugins: input.plugins,
    config: {} as never,
    pluginManager: input.manager as never,
    actionExecutor: input.actionExecutor as unknown as PluginActionExecutor,
    scopeResolver: scopeResolverMock() as unknown as PluginScopeResolver,
    logger,
    audit: input.audit ?? auditMock(),
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n: new I18nService()
  });
}

function plugin(pluginId: string, eventSubscriptions: BotPlugin['manifest']['eventSubscriptions'], hooks: ReturnType<NonNullable<BotPlugin['registerHooks']>>): BotPlugin {
  return {
    manifest: {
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
      backgroundJobs: ['digest']
    },
    registerHooks: () => hooks
  };
}

function managerMock(input: { enabled: Record<string, boolean> }) {
  return {
    isEnabled: vi.fn((pluginId: string) => Promise.resolve(input.enabled[pluginId] ?? false)),
    resolveConfig: vi.fn(() => Promise.resolve({ config: {}, sources: [] }))
  };
}

function actionExecutorMock() {
  return {
    executeMany: vi.fn().mockResolvedValue(undefined)
  };
}

function scopeResolverMock() {
  return {
    resolveGroupScopes: vi.fn().mockResolvedValue([
      {
        scopeId: 'scope-1',
        groupId: 'group-1',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      }
    ]),
    resolveScope: vi.fn().mockResolvedValue({
      scopeId: 'scope-1',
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
    mentionedWids: [],
    context: 'group'
  };
}
