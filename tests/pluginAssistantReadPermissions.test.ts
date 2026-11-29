import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PluginManager, pluginPermissionActions } from '../src/platform/pluginRuntime/manager/pluginManager';
import { validatePluginManifest } from '../src/platform/pluginRuntime/manifest';
import { createPluginDb } from './pluginLifecycleTestUtils';

// PluginServiceRegistry authorizes an assistant read without method permissions by its own
// name, and the policy engine refuses an action it has no Permission row for. Without these
// rows no member was ever offered such a read.
const manifest = validatePluginManifest({
  pluginId: 'example.reader',
  name: 'Example Reader',
  author: { name: 'Test Maintainers' },
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.1.0',
  messageNamespace: 'example.reader',
  descriptionKey: 'example.reader.description',
  defaultMessages: {
    'example.reader.description': 'Example reader for tests.',
    'example.reader.read.upcoming': 'Upcoming posts',
    'example.reader.read.audit': 'Audit entries'
  },
  commands: [],
  requiredPermissions: ['example.reader.manage'],
  requiredBotCapabilities: [],
  configSchema: z.object({}),
  dangerousActions: [],
  backgroundJobs: [],
  cancellation: { workflows: [] },
  services: [{
    serviceId: 'example.reader.assistant.v1',
    methods: [
      {
        name: 'upcomingPosts', access: 'read',
        assistantRead: { name: 'example.reader.upcoming-posts', descriptionKey: 'example.reader.read.upcoming', allowScopeMembers: true }
      },
      {
        name: 'auditEntries', access: 'read', requiredPermissions: ['example.reader.manage'],
        assistantRead: { name: 'example.reader.audit', descriptionKey: 'example.reader.read.audit', allowScopeMembers: false }
      },
      { name: 'plainRead', access: 'read' }
    ]
  }]
});

describe('assistant read permission actions', () => {
  it('lists declared permissions plus every read authorized by its own name, once each', () => {
    expect(pluginPermissionActions(manifest)).toEqual(['example.reader.manage', 'example.reader.upcoming-posts']);
    expect(pluginPermissionActions({ requiredPermissions: ['a.b'] })).toEqual(['a.b']);
    expect(pluginPermissionActions({
      services: [{ methods: [{ assistantRead: { name: 'a.read' } }, { assistantRead: { name: 'a.read' } }] }]
    })).toEqual(['a.read']);
  });

  it('seeds the read actions during definition sync so the policy engine can evaluate them', async () => {
    const store = createPluginDb();
    const permissionUpsert = (store.db as any).permission.upsert;

    await new PluginManager(store.db, [manifest]).syncDefinitions();

    const synced = permissionUpsert.mock.calls.map(([call]: [{ where: { action: string } }]) => call.where.action);
    expect(synced).toEqual(expect.arrayContaining(['example.reader.manage', 'example.reader.upcoming-posts']));
    expect(synced).not.toContain('example.reader.audit');
    expect(permissionUpsert).toHaveBeenCalledWith({
      where: { action: 'example.reader.upcoming-posts' },
      create: {
        action: 'example.reader.upcoming-posts',
        description: 'Allows example.reader.upcoming-posts for example.reader.'
      },
      update: {}
    });
  });
});
