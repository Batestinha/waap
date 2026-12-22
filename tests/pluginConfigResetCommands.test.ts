import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AuditLogger } from '../src/platform/audit/auditLog';
import { PluginManager, type PluginConfigMutationResult } from '../src/platform/pluginRuntime/manager/pluginManager';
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

describe('plugin configuration changes', () => {
  it('unsets one explicit key, preserves others, falls back to defaults, redacts status, and audits', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = pluginDb({
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          botProfileId: 'scope-global',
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
      profileId: 'scope-global',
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
      action: 'plugin.config.unset',
      targetJson: expect.objectContaining({
        profileId: 'scope-global',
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
          botProfileId: 'scope-global',
          enabled: true,
          configJson: { apiKey: 'secret-token', authMode: 'session_login' }
        }
      ]
    });
    const manager = new PluginManager(db as unknown as PrismaClient, [TEST_MANIFEST], audit as AuditLogger);

    await expect(manager.resetConfig('example.plugin', 'scope-global', 'identity-admin')).resolves.toEqual({
      kind: 'updated',
      pluginId: 'example.plugin',
      profileId: 'scope-global',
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
      action: 'plugin.config.reset',
      targetJson: expect.objectContaining({
        profileId: 'scope-global',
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
          botProfileId: 'scope-global',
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
      profileId: 'scope-global',
      key: 'apiKey',
      removedKeys: 0
    });
    await expect(manager.resetConfig('example.plugin', 'scope-global', 'identity-admin')).resolves.toEqual({
      kind: 'noop',
      reason: 'already-default',
      pluginId: 'example.plugin',
      profileId: 'scope-global',
      removedKeys: 0
    });
  });
});

function pluginDb(input: {
  pluginInstances: Array<{ pluginId: string; botProfileId: string; enabled: boolean; configJson: Record<string, unknown> }>;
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
    botProfile: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === 'scope-global' ? { id: 'scope-global', parentProfileId: null } : null
      )
    },
    pluginInstance: {
      findUnique: vi.fn(async ({ where }: { where: { pluginId_botProfileId: { pluginId: string; botProfileId: string } } }) => {
        const key = where.pluginId_botProfileId;
        return instances.find((instance) => instance.pluginId === key.pluginId && instance.botProfileId === key.botProfileId) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where: { pluginId: string; botProfileId: { in: string[] } } }) =>
        instances.filter((instance) => instance.pluginId === where.pluginId && where.botProfileId.in.includes(instance.botProfileId))
      ),
      upsert: vi.fn(async ({ where, create, update }: {
        where: { pluginId_botProfileId: { pluginId: string; botProfileId: string } };
        create: { pluginId: string; botProfileId: string; enabled: boolean; configJson: Record<string, unknown> };
        update: { configJson: Record<string, unknown> };
      }) => {
        const key = where.pluginId_botProfileId;
        const existing = instances.find((instance) => instance.pluginId === key.pluginId && instance.botProfileId === key.botProfileId);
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
