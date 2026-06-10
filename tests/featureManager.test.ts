import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { FeatureManager } from '../src/features/featureManager/featureManager';

describe('FeatureManager', () => {
  it('resolves feature config from parent scopes to child scopes', async () => {
    const db = createDb({
      scopes: {
        global: null,
        community: 'global',
        group: 'community'
      },
      featureInstances: [
        {
          featureId: 'gallery.piwigo',
          scopeId: 'global',
          enabled: true,
          configJson: { baseUrl: 'https://photos.example.test/' }
        },
        {
          featureId: 'gallery.piwigo',
          scopeId: 'group',
          enabled: false,
          configJson: { authMode: 'session_login' }
        }
      ]
    });
    const manager = new FeatureManager(db);

    await expect(manager.resolveConfig('gallery.piwigo', 'group')).resolves.toEqual({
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

  it('shows direct and effective config in feature status', async () => {
    const db = createDb({
      scopes: {
        global: null,
        group: 'global'
      },
      featureInstances: [
        {
          featureId: 'polls.core',
          scopeId: 'global',
          enabled: true,
          configJson: { defaultCloseMinutes: 45 }
        },
        {
          featureId: 'polls.core',
          scopeId: 'group',
          enabled: false,
          configJson: {}
        }
      ]
    });
    const manager = new FeatureManager(db);

    await expect(manager.status('polls.core', 'group')).resolves.toBe(
      [
        'polls.core@0.1.0',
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
      featureInstances: []
    });
    const manager = new FeatureManager(db);

    await expect(manager.resolveConfig('polls.core', 'a')).rejects.toThrow('Scope tree cycle detected at a');
  });
});

function createDb(input: {
  scopes: Record<string, string | null>;
  featureInstances: Array<{ featureId: string; scopeId: string; enabled: boolean; configJson: Record<string, unknown> }>;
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
    featureInstance: {
      findUnique: vi.fn(async ({ where }: { where: { featureId_scopeId: { featureId: string; scopeId: string } } }) => {
        const key = where.featureId_scopeId;
        return input.featureInstances.find((instance) => instance.featureId === key.featureId && instance.scopeId === key.scopeId) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where: { featureId: string; scopeId: { in: string[] } } }) =>
        input.featureInstances.filter((instance) => instance.featureId === where.featureId && where.scopeId.in.includes(instance.scopeId))
      )
    }
  } as unknown as PrismaClient;
}
