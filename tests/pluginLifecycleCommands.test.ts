import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { registerPluginCommands } from '../src/adminBot/commands/pluginCommands';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';

const ACTIVATION_REPLY = 'Runtime recycle requested for plugin revision 7. Commands stay on the currently loaded revision until recycling completes.';

describe('plugin lifecycle commands', () => {
  it('does not call lifecycle services when authorization denies access', async () => {
    const install = vi.fn();
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' })
    } as never);
    registerPluginCommands(router, lifecyclePlugins({ install }) as never, {} as never);

    await expect(route(router, '/plugin install vendor.plugin')).resolves.toMatchObject({
      response: { kind: 'text', text: 'denied' }
    });
    expect(install).not.toHaveBeenCalled();
  });

  it('validates and formats install, update, remove, verify, trust, registry, and reload commands', async () => {
    const plugins = lifecyclePlugins();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }), enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision } as never);
    registerPluginCommands(router, plugins as never, {} as never);

    await expect(route(router, '/plugin wabs')).resolves.toMatchObject({
      response: { kind: 'text', text: 'vendor.plugin@1.0.0 from=test compatible=true trust=verified checksum=yes source=archive' }
    });
    await expect(route(router, '/plugin install')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /plugin install plugin.id [version]' }
    });
    await expect(route(router, '/plugin install vendor.plugin 1.0.0')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: `Installed vendor.plugin@1.0.0 from ARCHIVE with trust VERIFIED. It is not enabled in any Bot Profile until /plugin enable is used.\n${ACTIVATION_REPLY}`
      }
    });
    await expect(route(router, '/plugin install-source directory /tmp/vendor local-dev')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: `Installed vendor.plugin@1.0.0 from DIRECTORY with trust LOCAL_DEV. It is not enabled in any Bot Profile until /plugin enable is used.\n${ACTIVATION_REPLY}`
      }
    });
    await expect(route(router, '/plugin update vendor.plugin')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: `Updated vendor.plugin@1.0.0 from ARCHIVE with trust VERIFIED. Existing Bot Profile config was preserved.\n${ACTIVATION_REPLY}`
      }
    });
    await expect(route(router, '/plugin remove vendor.plugin')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: `Removed plugin vendor.plugin. Disabled plugins: none. Bot Profile config was preserved. Purged database files: 0 (0 bytes).\n${ACTIVATION_REPLY}`
      }
    });
    await expect(route(router, '/plugin remove vendor.plugin force purge-data')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: `Removed plugin vendor.plugin. Disabled plugins: none. Bot Profile config was preserved. Purged database files: 0 (0 bytes).\n${ACTIVATION_REPLY}`
      }
    });
    await expect(route(router, '/plugin removal-abandon vendor.plugin account:one process-old')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'This permanently abandons drain proof for account:one/process-old while removing vendor.plugin. Repeat the command with CONFIRM only after verifying that exact process cannot still write plugin data.'
      }
    });
    expect(plugins.abandonRemovalConsumers).not.toHaveBeenCalled();
    await expect(route(router, '/plugin removal-abandon vendor.plugin account:one process-old CONFIRM extra')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Usage: /plugin removal-abandon plugin.id consumerKey processInstanceId CONFIRM'
      }
    });
    expect(plugins.abandonRemovalConsumers).not.toHaveBeenCalled();
    await expect(route(router, '/plugin removal-abandon vendor.plugin account:one process-old CONFIRM')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Explicitly abandoned plugin removal consumer(s) for vendor.plugin: account:one/process-old.'
      }
    });
    await expect(route(router, '/plugin verify vendor.plugin')).resolves.toMatchObject({
      response: { kind: 'text', text: `Verified vendor.plugin. checksum=abc trust=VERIFIED.\n${ACTIVATION_REPLY}` }
    });
    await expect(route(router, '/plugin trust vendor.plugin official')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /plugin trust plugin.id verified|local-dev|unsafe' }
    });
    await expect(route(router, '/plugin trust vendor.plugin unsafe')).resolves.toMatchObject({
      response: { kind: 'text', text: `Updated trust for vendor.plugin: UNSAFE.\n${ACTIVATION_REPLY}` }
    });
    await expect(route(router, '/plugin reload all')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Runtime recycle requested for plugin revision 7. Target plugins: vendor.plugin. Commands stay on the currently loaded revision until recycling completes.'
      }
    });

    expect(plugins.install).toHaveBeenCalledWith('vendor.plugin', '1.0.0', 'identity-admin');
    expect(plugins.installSource).toHaveBeenCalledWith('directory', '/tmp/vendor', 'LOCAL_DEV', 'identity-admin');
    expect(plugins.update).toHaveBeenCalledWith('vendor.plugin', undefined, 'identity-admin');
    expect(plugins.remove).toHaveBeenCalledWith('vendor.plugin', {
      force: false,
      purgeData: false,
      actorIdentityId: 'identity-admin'
    });
    expect(plugins.remove).toHaveBeenCalledWith('vendor.plugin', {
      force: true,
      purgeData: true,
      actorIdentityId: 'identity-admin'
    });
    expect(plugins.abandonRemovalConsumers).toHaveBeenCalledWith('vendor.plugin', {
      consumers: [{ consumerKey: 'account:one', processInstanceId: 'process-old' }],
      actorIdentityId: 'identity-admin'
    });
    expect(plugins.verify).toHaveBeenCalledWith('vendor.plugin', 'identity-admin');
    expect(plugins.trust).toHaveBeenCalledWith('vendor.plugin', 'UNSAFE', 'identity-admin');
    expect(plugins.reload).toHaveBeenCalledWith(undefined, 'identity-admin');
  });
});

function lifecyclePlugins(overrides: Record<string, unknown> = {}) {
  return {
    listPluginSummaries: vi.fn(async () => []),
    listRegistry: vi.fn(async () => ['vendor.plugin@1.0.0 from=test compatible=true trust=verified checksum=yes source=archive']),
    install: vi.fn(async () => summary('ARCHIVE', 'VERIFIED')),
    installSource: vi.fn(async () => summary('DIRECTORY', 'LOCAL_DEV')),
    update: vi.fn(async () => summary('ARCHIVE', 'VERIFIED')),
    remove: vi.fn(async () => ({
      kind: 'removed',
      pluginId: 'vendor.plugin',
      disabledPlugins: [],
      purgedDatabaseFiles: 0,
      purgedDatabaseBytes: 0,
      runtimeActivation: activation()
    })),
    abandonRemovalConsumers: vi.fn(async () => ({
      kind: 'updated',
      pluginId: 'vendor.plugin',
      removalGeneration: 'removal-1',
      abandonedConsumers: [{ consumerKey: 'account:one', processInstanceId: 'process-old' }]
    })),
    verify: vi.fn(async () => ({
      kind: 'verified',
      pluginId: 'vendor.plugin',
      checksumSha256: 'abc',
      trustLevel: 'VERIFIED',
      runtimeActivation: activation()
    })),
    trust: vi.fn(async () => ({
      kind: 'updated',
      pluginId: 'vendor.plugin',
      trustLevel: 'UNSAFE',
      runtimeActivation: activation()
    })),
    reload: vi.fn(async () => ({ pluginIds: ['vendor.plugin'], runtimeActivation: activation() })),
    listManifests: vi.fn(() => []),
    describe: vi.fn(() => ''),
    setEnabled: vi.fn(),
    configure: vi.fn(),
    unsetConfig: vi.fn(),
    resetConfig: vi.fn(),
    status: vi.fn(async () => ''),
    explain: vi.fn(() => ''),
    ...overrides
  };
}

function summary(sourceKind: string, trustLevel: string) {
  return {
    pluginId: 'vendor.plugin',
    version: '1.0.0',
    status: 'INSTALLED',
    trustLevel,
    sourceKind,
    runtimeActivation: activation()
  };
}

function activation() {
  return {
    desiredRevision: 7,
    activateAfter: new Date('2026-06-10T00:00:05.000Z'),
    revisionChanged: true,
    coalesced: false
  };
}

async function route(router: CommandRouter, body: string) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: message(body),
    command,
    transport: new MockTransportAdapter(),
    actor: {
      wid: 'admin@c.us',
      identityAddress: identityAddressResolution(
        'admin@c.us',
        ['admin@c.us'],
        'admin@c.us',
        undefined,
        'identity-admin'
      ),
      fromMe: false
    }
  });
}

function message(body: string): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'admin@c.us',
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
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
