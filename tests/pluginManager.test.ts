import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PluginManager } from '../src/core/pluginManager/pluginManager';
import { validatePluginManifest } from '../src/plugins/pluginManifest';

const TEST_PLUGIN_MANIFESTS = [
  validatePluginManifest({
    pluginId: 'example.plugin',
    kind: 'managed_group',
    version: '0.1.0',
    messageNamespace: 'example.plugin',
    descriptionKey: 'example.plugin.description',
    defaultMessages: {
      'example.plugin.description': 'Example plugin for tests.'
    },
    commands: ['/example run'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({
      baseUrl: z.string().url().optional(),
      defaultCloseMinutes: z.number().int().positive().optional(),
      authMode: z.enum(['api_key', 'session_login']).optional()
    }),
    dangerousActions: [],
    backgroundJobs: []
  })
];

describe('PluginManager', () => {
  it('resolves plugin config from parent scopes to child scopes', async () => {
    const db = createDb({
      scopes: {
        global: null,
        community: 'global',
        group: 'community'
      },
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          scopeId: 'global',
          enabled: true,
          configJson: { baseUrl: 'https://photos.example.test/' }
        },
        {
          pluginId: 'example.plugin',
          scopeId: 'group',
          enabled: false,
          configJson: { authMode: 'session_login' }
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.resolveConfig('example.plugin', 'group')).resolves.toEqual({
      config: {
        baseUrl: 'https://photos.example.test/',
        authMode: 'session_login'
      },
      sources: [
        {
          scopeId: 'global',
          config: { baseUrl: 'https://photos.example.test/' }
        },
        {
          scopeId: 'group',
          config: { authMode: 'session_login' }
        }
      ]
    });
  });

  it('shows direct and effective config in plugin status', async () => {
    const db = createDb({
      scopes: {
        global: null,
        group: 'global'
      },
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          scopeId: 'global',
          enabled: true,
          configJson: { defaultCloseMinutes: 45 }
        },
        {
          pluginId: 'example.plugin',
          scopeId: 'group',
          enabled: false,
          configJson: {}
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.status('example.plugin', 'group')).resolves.toBe(
      [
        'example.plugin@0.1.0',
        'enabled=false',
        'directConfig={}',
        'effectiveConfig={"defaultCloseMinutes":45}',
        'inheritance=global -> group'
      ].join('\n')
    );
  });

  it('rejects cyclic scope trees', async () => {
    const db = createDb({
      scopes: {
        a: 'b',
        b: 'a'
      },
      pluginInstances: []
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.resolveConfig('example.plugin', 'a')).rejects.toThrow('Scope tree cycle detected at a');
  });
});

function createDb(input: {
  scopes: Record<string, string | null>;
  pluginInstances: Array<{ pluginId: string; scopeId: string; enabled: boolean; configJson: Record<string, unknown> }>;
}): PrismaClient {
  return {
    scope: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (!(where.id in input.scopes)) {
          return null;
        }
        return {
          id: where.id,
          parentScopeId: input.scopes[where.id]
        };
      })
    },
    pluginInstance: {
      findUnique: vi.fn(async ({ where }: { where: { pluginId_scopeId: { pluginId: string; scopeId: string } } }) => {
        const key = where.pluginId_scopeId;
        return input.pluginInstances.find((instance) => instance.pluginId === key.pluginId && instance.scopeId === key.scopeId) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where: { pluginId: string; scopeId: { in: string[] } } }) =>
        input.pluginInstances.filter((instance) => instance.pluginId === where.pluginId && where.scopeId.in.includes(instance.scopeId))
      )
    }
  } as unknown as PrismaClient;
}
