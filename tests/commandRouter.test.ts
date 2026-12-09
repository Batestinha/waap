import { configuredTextLocale } from '../src/platform/i18n/configuredTextContext';
import { describe, expect, it, vi } from 'vitest';
import { CommandGuard } from '../src/adminBot/router/commandGuard';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import type { AuditRecordInput } from '../src/platform/audit/auditLog';
import { testMessageActor } from './identityAddressTestDouble';
import { commandInventoryForAssistant } from '../src/platform/nlAssistant/context';
import type { BotPlugin } from '../src/platform/pluginRuntime/types';
import { assertHelpCoverage } from '../src/adminBot/router/helpCoverage';
import { currentBotSendOrigin } from '../src/platform/delivery/sendOrigin';

describe('CommandRouter', () => {
  it('cites the member message, not the synthetic delegated id, as the cause of a delegated command', async () => {
    const authorize = vi.fn(async () => ({ allowed: true, scopeId: 'scope-1', groupId: 'group-1' }));
    const router = new CommandRouter({ authorize, enforceRateLimit: vi.fn(async (_c, _m, decision) => decision) } as never);
    const origins: unknown[] = [];
    router.register('club', 'list', { pluginId: 'example.club', plane: 'system', permission: 'club.read', mutation: 'none' },
      async () => { origins.push(currentBotSendOrigin()); return { handled: true, text: 'Members' }; });
    const body = '/club list';
    const delegatedMessage = { ...message(body), id: 'message-1:assistant-command:club:list' };

    await expect(router.route({ message: delegatedMessage, command: parseCommand(body)!, actor: testActor(),
      transport: new MockTransportAdapter() }, { sourceMessageId: 'message-1' })).resolves.toMatchObject({ outcome: 'executed' });

    expect(origins).toEqual([{ kind: 'plugin', pluginId: 'example.club', triggerMessageId: 'message-1' }]);
  });

  it('discovers and delegates a regular plugin command under the requester’s current permissions', async () => {
    let allowed = true;
    let groupId = 'group-1';
    const authorize = vi.fn(async () => ({ allowed, scopeId: 'scope-1', groupId }));
    const enforceRateLimit = vi.fn(async (_context, _metadata, decision) => decision);
    const router = new CommandRouter({ authorize, enforceRateLimit } as never);
    const execute = vi.fn(async () => ({ handled: true, text: 'Updated' }));
    const plugin: Pick<BotPlugin, 'registerCommands'> = {
      registerCommands: ({ router }) => router.register('club', 'rename', {
        pluginId: 'example.club', plane: 'system', permission: 'club.manage', dangerous: true, mutation: 'durable'
      }, execute)
    };
    await plugin.registerCommands!({ router } as never);
    expect(() => assertHelpCoverage(router.listCommands(), [{ pluginId: 'example.club', commands: [] } as never])).not.toThrow();
    const actor = testActor();
    const invocation = (body: string) => ({ message: message(body), command: parseCommand(body)!, actor, transport: new MockTransportAdapter() });
    const delegated = { sourceMessageId: 'message-1' };
    const discover = () => commandInventoryForAssistant({
      commands: router.listCommands(), plane: 'managed_group', actorIdentityId: actor.identityAddress!.identityId,
      preflight: body => router.preflight(invocation(body), delegated, { includePreview: false })
    });
    await expect(discover()).resolves.toMatchObject([{ usage: '/club rename' }]);
    const rename = invocation('/club rename New name');
    const prepared = await router.preflight(rename, delegated);
    expect(prepared).toMatchObject({ status: 'allowed', requiresConfirmation: true });
    expect(execute).not.toHaveBeenCalled();
    expect(enforceRateLimit).not.toHaveBeenCalled();
    expect(prepared.status === 'allowed').toBe(true);
    if (prepared.status !== 'allowed') throw new Error('Expected a prepared command');
    const confirmed = { ...delegated, approvedBinding: prepared.binding };
    await expect(router.route(rename, delegated)).resolves.toMatchObject({ outcome: 'denied' });
    groupId = 'group-2';
    await expect(router.route(rename, confirmed)).resolves.toMatchObject({ outcome: 'denied' });
    groupId = 'group-1';
    allowed = false;
    await expect(discover()).resolves.toEqual([]);
    await expect(router.route(rename, confirmed)).resolves.toMatchObject({ outcome: 'denied' });
    expect(execute).not.toHaveBeenCalled();
    expect(enforceRateLimit).not.toHaveBeenCalled();
    allowed = true;
    await expect(router.route(invocation('/club rename Different name'), confirmed)).resolves.toMatchObject({ outcome: 'denied' });
    await expect(router.route(rename, confirmed)).resolves.toMatchObject({ outcome: 'executed', response: { text: 'Updated' } });
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor, scopeId: 'scope-1', groupId: 'group-1' }));
    expect(enforceRateLimit).toHaveBeenCalledOnce();
    await expect(router.route(rename)).resolves.toMatchObject({ outcome: 'executed', response: { text: 'Updated' } });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('rejects duplicate namespace/subcommand registrations', () => {
    const router = new CommandRouter();
    router.register('Plugin', 'Run', async () => ({ handled: true, text: 'first' }));

    expect(() => router.register('plugin', 'run', async () => ({ handled: true, text: 'second' })))
      .toThrow('Duplicate command registration: plugin:run');
  });

  it('keeps wildcard fallback and concrete subcommand routing explicit', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);
    router.register('tool', '*', async () => ({ handled: true, text: 'wildcard' }));
    router.register('tool', 'run', async () => ({ handled: true, text: 'concrete' }));

    await expect(route(router, '/tool run')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'concrete' }
    });
    await expect(route(router, '/tool anything')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'wildcard' }
    });
  });

  it('preserves the first token as an argument for wildcard commands', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);
    router.register('poll', '*', async (context) => ({
      handled: true,
      text: context.command.args.join('|')
    }));

    await expect(route(router, '/poll "Topo & Maré"')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'topo & maré' }
    });
  });

  it('rejects plugin collisions with registered core commands', () => {
    const router = new CommandRouter();
    router.register('core', 'status', {
      plane: 'system',
      mutation: 'none'
    }, async () => ({ handled: true, text: 'core' }));

    expect(() => router.register('core', 'status', {
      plane: 'system',
      mutation: 'none',
      pluginId: 'example.plugin'
    }, async () => ({ handled: true, text: 'plugin' })))
      .toThrow('Duplicate command registration: core:status');
  });

  it.each(['back', 'cancel', 'stop', 'chatarchive'] as const)('rejects plugin registrations for reserved core command /%s', (namespace) => {
    const router = new CommandRouter();

    expect(() => router.register(namespace, '*', {
      plane: 'group_operation',
      mutation: 'durable',
      pluginId: 'example.plugin'
    }, async () => ({ handled: true, text: 'plugin' })))
      .toThrow(`reserved core command namespace: ${namespace}`);
  });

  it('rejects handler-owned private scope authorization without a plugin ID', () => {
    const router = new CommandRouter();

    expect(() => router.register('gallery', 'send', {
      plane: 'group_operation',
      interaction: 'either_same_chat',
      privateScopeAuthorization: 'handler',
      mutation: 'durable'
    }, async () => ({ handled: true })))
      .toThrow('Handler-owned private scope authorization requires a pluginId.');
  });

  it('runs a trusted private plugin handler after preserving target parsing', async () => {
    const guard = new CommandGuard({
      botProfile: {
        findFirst: vi.fn(async () => ({ id: 'scope-global' }))
      }
    } as never, 'test-bot', 'test-runtime');
    const router = new CommandRouter(guard);
    const handler = vi.fn(async (context) => ({
      handled: true,
      text: `${context.targets?.album?.id}:${context.remainingArgs?.join('|')}`
    }));
    router.register('gallery', 'send', {
      plane: 'group_operation',
      interaction: 'either_same_chat',
      pluginId: 'example.gallery',
      privateScopeAuthorization: 'handler',
      permission: 'gallery.upload',
      requiresManagedGroup: true,
      requiresCurrentManagedGroupMembership: true,
      targets: [{ kind: 'record', name: 'album', flag: 'album', required: true }],
      mutation: 'durable'
    }, handler);

    await expect(route(router, '/gallery send --album summer-2026 photo-set')).resolves.toMatchObject({
      handled: true,
      scopeId: 'scope-global',
      targets: {
        album: { id: 'summer-2026', source: 'flag' }
      },
      remainingArgs: ['photo-set'],
      response: { kind: 'text', text: 'summer-2026:photo-set' }
    });
    expect(handler).toHaveBeenCalledOnce();

    await expect(route(router, '/gallery send')).resolves.toMatchObject({
      handled: true,
      response: {
        kind: 'text',
        text: expect.stringContaining('Missing required album target')
      }
    });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('turns handler exceptions into command responses', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never, { record: async () => undefined });
    router.register('boom', '*', async () => {
      throw new Error('handler failed');
    });
    const command = parseCommand('/boom');
    if (!command) {
      throw new Error('expected command');
    }

    await expect(router.route({
      message: message('/boom'),
      command,
      transport: new MockTransportAdapter(),
      actor: testActor()
    })).resolves.toMatchObject({
      handled: true,
      response: {
        kind: 'text',
        text: 'Command failed. Check the bot logs for details.'
      }
    });
  });

  it('re-resolves the command translator after the guard supplies a scope', async () => {
    const resolveLocale = vi.fn(async (input: { scopeId?: string | undefined }) => ({
      locale: input.scopeId === 'scope-1' ? 'pt' : 'en',
      source: input.scopeId === 'scope-1' ? 'SCOPE' : 'DEFAULT',
      ...(input.scopeId === 'scope-1' ? { subjectId: input.scopeId } : {}),
      languagePackScopes: []
    }));
    const translator = vi.fn((locale: string) => (key: string) => `${locale}:${key}`);
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true, scopeId: 'scope-1' })
    } as never, undefined, false, {
      resolveLocale,
      translator,
      localeFallbackChain: (locale: string) => [locale, 'en']
    } as never);
    router.register('scoped', 'run', async (context) => {
      expect(configuredTextLocale('scope-1')).toEqual({ scopeId: 'scope-1', locale: 'pt', fallbackLocales: ['pt', 'en'] });
      return { handled: true, text: `${context.locale}:${context.t('official.community-events.flow.profile')}` };
    });

    await expect(route(router, '/scoped run')).resolves.toMatchObject({
      handled: true,
      scopeId: 'scope-1',
      response: { kind: 'text', text: 'pt:pt:official.community-events.flow.profile' }
    });
    expect(resolveLocale).toHaveBeenCalledTimes(2);
    expect(resolveLocale.mock.calls[0]?.[0]?.scopeId).toBeUndefined();
    expect(resolveLocale.mock.calls[1]?.[0]).toMatchObject({ scopeId: 'scope-1' });
  });

  it('renders denied guard reason keys with the scoped translator', async () => {
    const records: AuditRecordInput[] = [];
    const resolveLocale = vi.fn(async (input: { scopeId?: string | undefined }) => ({
      locale: input.scopeId === 'scope-1' ? 'pt' : 'en',
      source: input.scopeId === 'scope-1' ? 'SCOPE' : 'DEFAULT',
      ...(input.scopeId === 'scope-1' ? { subjectId: input.scopeId } : {}),
      languagePackScopes: []
    }));
    const translator = vi.fn((locale: string) => (key: string) => `${locale}:${key}`);
    const router = new CommandRouter({
      authorize: async () => ({
        allowed: false,
        reason: 'en:core.guard.privateOnly',
        reasonKey: 'core.guard.privateOnly',
        scopeId: 'scope-1',
        groupId: 'group-1'
      })
    } as never, {
      record: async (input) => {
        records.push(input);
      }
    }, false, {
      resolveLocale,
      translator
    } as never);
    router.register('scoped', 'private', {
      plane: 'group_operation',
      interaction: 'private_same_chat',
      mutation: 'none',
      auditAction: 'scoped.private'
    }, async () => ({ handled: true, text: 'should not run' }));

    await expect(route(router, '/scoped private')).resolves.toMatchObject({
      handled: true,
      scopeId: 'scope-1',
      response: { kind: 'text', text: 'pt:core.guard.privateOnly' }
    });
    expect(records).toEqual([
      expect.objectContaining({
        action: 'scoped.private',
        scopeId: 'scope-1',
        groupId: 'group-1',
        metadataJson: expect.objectContaining({
          outcome: 'denied',
          reason: 'pt:core.guard.privateOnly'
        })
      })
    ]);
  });

  it('renders denied guard reason message lists with the scoped translator', async () => {
    const resolveLocale = vi.fn(async (input: { scopeId?: string | undefined }) => ({
      locale: input.scopeId === 'scope-1' ? 'pt' : 'en',
      source: input.scopeId === 'scope-1' ? 'SCOPE' : 'DEFAULT',
      ...(input.scopeId === 'scope-1' ? { subjectId: input.scopeId } : {}),
      languagePackScopes: []
    }));
    const translator = vi.fn((locale: string) => (key: string, params?: Record<string, unknown>) =>
      `${locale}:${key}${params?.action ? `:${params.action}` : ''}`
    );
    const router = new CommandRouter({
      authorize: async () => ({
        allowed: false,
        reason: 'No role or override grants permission.inspect.',
        reasonMessages: [{
          key: 'core.guard.policyNoGrant',
          params: { action: 'permission.inspect' }
        }],
        scopeId: 'scope-1'
      })
    } as never, undefined, false, {
      resolveLocale,
      translator
    } as never);
    router.register('scoped', 'denied', async () => ({ handled: true, text: 'should not run' }));

    await expect(route(router, '/scoped denied')).resolves.toMatchObject({
      handled: true,
      scopeId: 'scope-1',
      response: { kind: 'text', text: 'pt:core.guard.policyNoGrant:permission.inspect' }
    });
  });

  it('returns private managed target choices as a deferred command', async () => {
    const records: AuditRecordInput[] = [];
    const handler = vi.fn(async () => ({ handled: true, text: 'should not run' }));
    const router = new CommandRouter({
      authorize: async () => ({
        allowed: false,
        privateManagedTargetSelection: {
          choices: [
            { id: 'community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
            { id: 'community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
          ]
        }
      })
    } as never, {
      record: async (input) => {
        records.push(input);
      }
    });
    router.register('scoped', 'run', {
      plane: 'group_operation',
      mutation: 'durable',
      auditAction: 'scoped.run'
    }, handler);

    await expect(route(router, '/scoped run')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'none' },
      privateManagedTargetSelection: {
        choices: [
          { id: 'community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
          { id: 'community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
        ]
      }
    });
    expect(handler).not.toHaveBeenCalled();
    expect(records).toEqual([
      expect.objectContaining({
        action: 'scoped.run',
        metadataJson: expect.objectContaining({
          outcome: 'deferred',
          reason: 'private_managed_target_selection'
        })
      })
    ]);
  });

  it('propagates private managed target choices deferred by a command handler', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);
    router.register('help', '*', async () => ({
      handled: true,
      response: { kind: 'none' },
      privateManagedTargetSelection: {
        choices: [
          { id: 'scope-a:community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
          { id: 'scope-b:community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
        ]
      }
    }));

    await expect(route(router, '/help status')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'none' },
      privateManagedTargetSelection: {
        choices: [
          { id: 'scope-a:community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
          { id: 'scope-b:community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
        ]
      }
    });
  });

  it('records audit metadata for commands that declare audit actions', async () => {
    const records: AuditRecordInput[] = [];
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true, scopeId: 'scope-1', groupId: 'group-1' })
    } as never, {
      record: async (input) => {
        records.push(input);
      }
    });
    router.register('audit', 'me', {
      plane: 'system',
      mutation: 'none',
      auditAction: 'command.audit'
    }, async () => ({ handled: true, text: 'ok' }));
    const command = parseCommand('/audit me');
    if (!command) {
      throw new Error('expected command');
    }

    await router.route({
      message: message('/audit me'),
      command,
      transport: new MockTransportAdapter(),
      actor: testActor()
    });

    expect(records).toEqual([
      expect.objectContaining({
        action: 'command.audit',
        scopeId: 'scope-1',
        groupId: 'group-1',
        metadataJson: expect.objectContaining({
          outcome: 'allowed',
          command: '/audit me',
          messageId: 'message-1'
        })
      })
    ]);
  });

  it('does not execute handlers when the guard denies a command', async () => {
    const records: AuditRecordInput[] = [];
    const handler = vi.fn(async () => ({ handled: true, text: 'should not run' }));
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'nope', scopeId: 'scope-1' })
    } as never, {
      record: async (input) => {
        records.push(input);
      }
    });
    router.register('secure', 'run', {
      plane: 'bot_admin',
      mutation: 'none',
      auditAction: 'secure.run'
    }, handler);

    await expect(route(router, '/secure run')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'nope' }
    });

    expect(handler).not.toHaveBeenCalled();
    expect(records).toEqual([
      expect.objectContaining({
        action: 'secure.run',
        scopeId: 'scope-1',
        metadataJson: expect.objectContaining({
          outcome: 'denied',
          reason: 'nope'
        })
      })
    ]);
  });
});

async function route(router: CommandRouter, body: string) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: message(body),
    command,
    transport: new MockTransportAdapter(),
    actor: testActor()
  });
}

function testActor(wid = 'user@c.us') {
  return testMessageActor(wid);
}

function message(body: string): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'user@c.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}
