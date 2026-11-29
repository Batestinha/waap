import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AuditLogger } from '../src/platform/audit/auditLog';
import { registerPluginCommands } from '../src/adminBot/commands/pluginCommands';
import { PluginManager, type PluginConfigMutationResult } from '../src/platform/pluginRuntime/manager/pluginManager';
import type { PermissionManager } from '../src/platform/governance/permissions/permissionManager';
import type { TranslateFn } from '../src/platform/i18n';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { buildHelpMessages } from '../src/adminBot/router/help';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';

const TEST_MANIFEST: PluginManifest = {
  pluginId: 'example.plugin',
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.1.0',
  messageNamespace: 'example.plugin',
  descriptionKey: 'example.plugin.description',
  defaultMessages: {
    'example.plugin.description': 'Example plugin for tests.'
  },
  commands: ['/example run'],
  requiredPermissions: [],
  requiredBotCapabilities: [],
  configSchema: z.object({
    baseUrl: z.string().url().default('https://default.example.test/'),
    apiKey: z.string().optional(),
    authMode: z.enum(['api_key', 'session_login']).optional(),
    defaultCloseMinutes: z.number().int().positive().optional()
  }),
  dangerousActions: [],
  backgroundJobs: [],
  cancellation: { workflows: [] }
};

describe('plugin config reset commands', () => {
  it('registers dangerous bot-admin help entries only for eligible callers', () => {
    const router = new CommandRouter();
    registerPluginCommands(router, {} as never, {} as never);

    const adminHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_admin',
      accessPlanes: ['bot_admin']
    }, testTranslator()).join('\n');
    const contactHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_contact',
      accessPlanes: []
    }, testTranslator()).join('\n');

    expect(adminHelp).toContain('/plugin config-unset plugin.id [--scope scopeId] key - Unset plugin config. [dangerous]');
    expect(adminHelp).toContain('/plugin config-reset plugin.id [scopeId|--scope scopeId] - Reset plugin config. [dangerous]');
    expect(contactHelp).not.toContain('/plugin config-unset');
    expect(contactHelp).not.toContain('/plugin config-reset');
  });

  it('does not execute config reset handlers when central authorization denies access', async () => {
    const unsetConfig = vi.fn();
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' })
    } as never);
    registerPluginCommands(router, { unsetConfig } as unknown as PluginManager, permissionManager());

    await expect(route(router, '/plugin config-unset example.plugin apiKey')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(unsetConfig).not.toHaveBeenCalled();
  });

  it('validates and formats config-unset command outcomes', async () => {
    const unsetConfig = vi.fn(async (): Promise<PluginConfigMutationResult> => ({
      kind: 'updated',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      removedKeys: 1,
      removedKey: 'apiKey'
    }));
    const router = pluginRouter({ unsetConfig });

    await expect(route(router, '/plugin config-unset')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /plugin config-unset plugin.id [--scope scopeId] key' }
    });
    await expect(route(router, '/plugin config-unset example.plugin')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /plugin config-unset plugin.id [--scope scopeId] key' }
    });

    unsetConfig.mockResolvedValueOnce({ kind: 'unknown-plugin', pluginId: 'missing.plugin' });
    await expect(route(router, '/plugin config-unset missing.plugin apiKey')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Unknown plugin: missing.plugin' }
    });

    unsetConfig.mockResolvedValueOnce({
      kind: 'unknown-key',
      pluginId: 'example.plugin',
      key: 'missingKey',
      knownKeys: ['apiKey', 'baseUrl']
    });
    await expect(route(router, '/plugin config-unset example.plugin missingKey')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Unknown config key missingKey for example.plugin. Known keys: apiKey, baseUrl.' }
    });

    unsetConfig.mockResolvedValueOnce({
      kind: 'noop',
      reason: 'key-not-set',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      key: 'apiKey',
      removedKeys: 0
    });
    await expect(route(router, '/plugin config-unset example.plugin apiKey')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'No explicit config override apiKey is set for example.plugin in scope scope-global.'
      }
    });

    unsetConfig.mockResolvedValueOnce({
      kind: 'invalid-config',
      pluginId: 'example.plugin',
      reason: 'required key missing'
    });
    await expect(route(router, '/plugin config-unset example.plugin apiKey')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Config change for example.plugin was rejected because the resulting effective config is invalid: required key missing'
      }
    });

    await expect(route(router, '/plugin config-unset example.plugin apiKey')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Removed explicit config override apiKey for example.plugin in scope scope-global. It now falls back to inherited or default config.'
      }
    });
    expect(unsetConfig).toHaveBeenLastCalledWith('example.plugin', 'scope-global', 'apiKey', 'identity-admin');
  });

  it('uses explicit scope targets for plugin config mutations', async () => {
    const unsetConfig = vi.fn(async (): Promise<PluginConfigMutationResult> => ({
      kind: 'updated',
      pluginId: 'example.plugin',
      scopeId: 'scope-explicit',
      removedKeys: 1,
      removedKey: 'apiKey'
    }));
    const router = new CommandRouter({
      authorize: async () => ({
        allowed: true,
        scopeId: 'scope-explicit',
        targets: {
          plugin: { kind: 'plugin', name: 'plugin', id: 'example.plugin', source: 'position' },
          scope: { kind: 'scope', name: 'scope', id: 'scope-explicit', source: 'flag' }
        },
        remainingArgs: ['apiKey']
      }),
      enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
    } as never);
    const ensureGlobalScope = vi.fn(async () => 'scope-global');
    registerPluginCommands(router, {
      listManifests: vi.fn(() => [TEST_MANIFEST]),
      unsetConfig
    } as unknown as PluginManager, { ensureGlobalScope } as unknown as PermissionManager);

    await expect(route(router, '/plugin config-unset example.plugin --scope scope-explicit apiKey')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Removed explicit config override apiKey for example.plugin in scope scope-explicit. It now falls back to inherited or default config.'
      }
    });
    expect(unsetConfig).toHaveBeenCalledWith('example.plugin', 'scope-explicit', 'apiKey', 'identity-admin');
    expect(ensureGlobalScope).not.toHaveBeenCalled();
  });

  it('rejects empty plugin config patches without writing', async () => {
    const configure = vi.fn();
    const router = pluginRouter({ configure });

    await expect(route(router, '/plugin config example.plugin')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /plugin config plugin.id [--scope scopeId] key=value ...' }
    });
    expect(configure).not.toHaveBeenCalled();
  });

  it('validates and formats config-reset command outcomes', async () => {
    const resetConfig = vi.fn(async (): Promise<PluginConfigMutationResult> => ({
      kind: 'updated',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      removedKeys: 2
    }));
    const router = pluginRouter({ resetConfig });

    await expect(route(router, '/plugin config-reset')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /plugin config-reset plugin.id [scopeId|--scope scopeId]' }
    });

    resetConfig.mockResolvedValueOnce({ kind: 'unknown-plugin', pluginId: 'missing.plugin' });
    await expect(route(router, '/plugin config-reset missing.plugin')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Unknown plugin: missing.plugin' }
    });

    resetConfig.mockResolvedValueOnce({
      kind: 'noop',
      reason: 'already-default',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      removedKeys: 0
    });
    await expect(route(router, '/plugin config-reset example.plugin')).resolves.toMatchObject({
      response: { kind: 'text', text: 'example.plugin already has no explicit config overrides in scope scope-global.' }
    });

    await expect(route(router, '/plugin config-reset example.plugin')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Removed 2 explicit config override(s) for example.plugin in scope scope-global. It now uses inherited or default config.'
      }
    });
    expect(resetConfig).toHaveBeenLastCalledWith('example.plugin', 'scope-global', 'identity-admin');
  });

  it('unsets one explicit key, preserves others, falls back to defaults, redacts status, and audits', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = pluginDb({
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          scopeId: 'scope-global',
          enabled: true,
          configJson: {
            apiKey: 'secret-token',
            authMode: 'api_key',
            defaultCloseMinutes: 30
          }
        }
      ]
    });
    const manager = new PluginManager(db as unknown as PrismaClient, [TEST_MANIFEST], audit as AuditLogger);

    await expect(manager.unsetConfig('example.plugin', 'scope-global', 'apiKey', 'identity-admin')).resolves.toEqual({
      kind: 'updated',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      removedKeys: 1,
      removedKey: 'apiKey'
    });

    await expect(manager.status('example.plugin', 'scope-global')).resolves.toContain(
      'directConfig={"authMode":"[redacted]","defaultCloseMinutes":30}'
    );
    await expect(manager.resolveConfig('example.plugin', 'scope-global')).resolves.toMatchObject({
      config: {
        baseUrl: 'https://default.example.test/',
        authMode: 'api_key',
        defaultCloseMinutes: 30
      }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-global',
      action: 'plugin.config.unset',
      targetJson: expect.objectContaining({
        pluginId: 'example.plugin',
        removedKey: 'apiKey',
        sensitiveKey: true
      })
    }));

    await manager.configure('example.plugin', 'scope-global', { apiKey: 'new-secret' });
    await expect(manager.status('example.plugin', 'scope-global')).resolves.toContain('"apiKey":"[redacted]"');
    await expect(manager.status('example.plugin', 'scope-global')).resolves.not.toContain('new-secret');
  });

  it('resets all explicit keys while preserving enabled state and auditing', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = pluginDb({
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          scopeId: 'scope-global',
          enabled: true,
          configJson: { apiKey: 'secret-token', authMode: 'session_login' }
        }
      ]
    });
    const manager = new PluginManager(db as unknown as PrismaClient, [TEST_MANIFEST], audit as AuditLogger);

    await expect(manager.resetConfig('example.plugin', 'scope-global', 'identity-admin')).resolves.toEqual({
      kind: 'updated',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      removedKeys: 2
    });
    await expect(manager.status('example.plugin', 'scope-global')).resolves.toBe([
      'example.plugin@0.1.0',
      'enabled=true',
      'databases=none',
      'directConfig={}',
      'effectiveConfig={"baseUrl":"https://default.example.test/"}',
      'inheritance=scope-global'
    ].join('\n'));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-global',
      action: 'plugin.config.reset',
      targetJson: expect.objectContaining({
        removedKeys: 2,
        sensitiveKeysRemoved: ['apiKey', 'authMode']
      })
    }));
  });

  it('rejects unknown keys and invalid post-unset effective config without writing', async () => {
    const requiredManifest = {
      ...TEST_MANIFEST,
      configSchema: z.object({
        apiKey: z.string(),
        authMode: z.enum(['api_key', 'session_login']).optional()
      })
    };
    const db = pluginDb({
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          scopeId: 'scope-global',
          enabled: true,
          configJson: { apiKey: 'secret-token', authMode: 'api_key' }
        }
      ]
    });
    const manager = new PluginManager(db as unknown as PrismaClient, [requiredManifest], { record: vi.fn() } as never);

    await expect(manager.unsetConfig('example.plugin', 'scope-global', 'missing', 'identity-admin')).resolves.toEqual({
      kind: 'unknown-key',
      pluginId: 'example.plugin',
      key: 'missing',
      knownKeys: ['apiKey', 'authMode']
    });
    await expect(manager.unsetConfig('example.plugin', 'scope-global', 'apiKey', 'identity-admin')).resolves.toMatchObject({
      kind: 'invalid-config',
      pluginId: 'example.plugin'
    });
    expect(db.pluginInstance.upsert).not.toHaveBeenCalled();
    await expect(manager.status('example.plugin', 'scope-global')).resolves.toContain('"apiKey":"[redacted]"');
  });

  it('reports no-op reset and unset for missing explicit config', async () => {
    const db = pluginDb({ pluginInstances: [] });
    const manager = new PluginManager(db as unknown as PrismaClient, [TEST_MANIFEST], { record: vi.fn() } as never);

    await expect(manager.unsetConfig('example.plugin', 'scope-global', 'apiKey', 'identity-admin')).resolves.toEqual({
      kind: 'noop',
      reason: 'key-not-set',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      key: 'apiKey',
      removedKeys: 0
    });
    await expect(manager.resetConfig('example.plugin', 'scope-global', 'identity-admin')).resolves.toEqual({
      kind: 'noop',
      reason: 'already-default',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      removedKeys: 0
    });
  });

  it('keeps plugin test distinct from explain after adding config reset commands', async () => {
    const explain = vi.fn(() => 'explain output');
    const router = pluginRouter({
      listManifests: vi.fn(() => [TEST_MANIFEST]),
      explain
    });

    await expect(route(router, '/plugin test example.plugin')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Plugin example.plugin@0.1.0 passed manifest and default config checks.'
      }
    });
    expect(explain).not.toHaveBeenCalled();
  });
});

function pluginRouter(overrides: Partial<PluginManager>): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true }),
    enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
  } as never);
  registerPluginCommands(router, {
    listManifests: vi.fn(() => [TEST_MANIFEST]),
    describe: vi.fn(() => 'Example plugin for tests.'),
    setEnabled: vi.fn(),
    configure: vi.fn(),
    unsetConfig: vi.fn(async () => ({
      kind: 'updated',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      removedKeys: 1,
      removedKey: 'apiKey'
    })),
    resetConfig: vi.fn(async () => ({
      kind: 'updated',
      pluginId: 'example.plugin',
      scopeId: 'scope-global',
      removedKeys: 1
    })),
    status: vi.fn(async () => ''),
    explain: vi.fn(() => ''),
    ...overrides
  } as unknown as PluginManager, permissionManager());
  return router;
}

function permissionManager(): PermissionManager {
  return {
    ensureGlobalScope: vi.fn(async () => 'scope-global')
  } as unknown as PermissionManager;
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
        'Admin',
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

function pluginDb(input: {
  pluginInstances: Array<{ pluginId: string; scopeId: string; enabled: boolean; configJson: Record<string, unknown> }>;
}) {
  const instances = input.pluginInstances.map((instance, index) => ({
    id: `plugin-instance-${index + 1}`,
    ...instance
  }));
  const identities = new Map([
    ['identity-admin', identity('identity-admin', 'admin@c.us')]
  ]);
  const identitiesByWid = new Map([...identities.values()].map((row) => [row.wid, row]));
  return {
    scope: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === 'scope-global' ? { id: 'scope-global', parentScopeId: null } : null
      )
    },
    pluginInstance: {
      findUnique: vi.fn(async ({ where }: { where: { pluginId_scopeId: { pluginId: string; scopeId: string } } }) => {
        const key = where.pluginId_scopeId;
        return instances.find((instance) => instance.pluginId === key.pluginId && instance.scopeId === key.scopeId) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where: { pluginId: string; scopeId: { in: string[] } } }) =>
        instances.filter((instance) => instance.pluginId === where.pluginId && where.scopeId.in.includes(instance.scopeId))
      ),
      upsert: vi.fn(async ({ where, create, update }: {
        where: { pluginId_scopeId: { pluginId: string; scopeId: string } };
        create: { pluginId: string; scopeId: string; enabled: boolean; configJson: Record<string, unknown> };
        update: { configJson: Record<string, unknown> };
      }) => {
        const key = where.pluginId_scopeId;
        const existing = instances.find((instance) => instance.pluginId === key.pluginId && instance.scopeId === key.scopeId);
        if (existing) {
          existing.configJson = update.configJson;
          return existing;
        }
        const next = { id: `plugin-instance-${instances.length + 1}`, ...create };
        instances.push(next);
        return next;
      })
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; wid?: string } }) => {
        const row = where.id ? identities.get(where.id) : where.wid ? identitiesByWid.get(where.wid) : undefined;
        return row ? { ...row, aliases: [] } : null;
      }),
      findFirst: vi.fn(async ({ where }: { where: { wid?: { in?: string[] } } }) => {
        const wid = where.wid?.in?.find((candidate) => identitiesByWid.has(candidate));
        return wid ? identitiesByWid.get(wid) : null;
      }),
      update: vi.fn(async ({ where }: { where: { id: string } }) => identities.get(where.id)),
      create: vi.fn(async ({ data }: { data: { wid: string } }) => {
        const row = identity(`identity-${data.wid}`, data.wid);
        identities.set(row.id, row);
        identitiesByWid.set(row.wid, row);
        return row;
      })
    },
    waIdentityAlias: {
      findFirst: vi.fn(async () => null),
      upsert: vi.fn(async () => undefined)
    }
  };
}

function identity(id: string, wid: string) {
  return {
    id,
    wid,
    displayName: 'Admin',
    firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
  };
}

function testTranslator(): TranslateFn {
  const messages: Record<string, string> = {
    'core.help.noneAvailable': 'Help\nNo commands are available for your current access plane.',
    'core.help.dangerousSuffix': ' [dangerous]',
    'core.help.family.plugins': 'Plugins',
    'core.help.description.pluginList': 'List plugins.',
    'core.help.description.pluginEnable': 'Enable plugin.',
    'core.help.description.pluginDisable': 'Disable plugin.',
    'core.help.description.pluginConfig': 'Configure plugin.',
    'core.help.description.pluginConfigUnset': 'Unset plugin config.',
    'core.help.description.pluginConfigReset': 'Reset plugin config.',
    'core.help.description.pluginStatus': 'Plugin status.',
    'core.help.description.pluginTest': 'Test plugin.',
    'core.help.description.pluginExplain': 'Explain plugin.'
  };
  return (key) => messages[key] ?? key;
}
