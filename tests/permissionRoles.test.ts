import { describe, expect, it, vi } from 'vitest';
import { PermissionManager } from '../src/platform/governance/permissions/permissionManager';

describe('plugin role listing', () => {
  it('uses declared English labels, installed translations, and backend administrator metadata', async () => {
    const db = {
      role: { findMany: vi.fn().mockResolvedValue([
        { name: 'official.community-admin:group-admin', description: 'Manage a group', builtIn: false,
          permissions: [{ permission: { action: 'plugin.community-admin.moderate' } }] },
        { name: 'official.community-admin:member', description: 'A member', builtIn: false, permissions: [] },
        { name: 'scope_admin', description: 'Scope administrator', builtIn: true, permissions: [] }
      ]) },
      pluginInstallation: { findMany: vi.fn().mockResolvedValue([{ pluginId: 'official.community-admin',
        packageManifestJson: { name: 'Community Administration Assistant', roles: [{ key: 'group-admin',
          labelKey: 'role.group.label', descriptionKey: 'role.group.description', administrator: true },
          { key: 'member', labelKey: 'role.member.label', descriptionKey: 'role.member.description' }] },
        manifestJson: { defaultMessages: { 'role.group.label': 'Group Admin', 'role.group.description': 'Manage a group' } }
      }]) },
      languagePackInstallation: { findMany: vi.fn(async ({ where }: { where: { locale: { in: string[] } } }) => where.locale.in.includes('pt-PT') ? [{ locale: 'pt-PT', catalogsJson: {
        'official.community-admin': { 'role.group.label': 'Administração de Grupo', 'role.group.description': 'Gerir um grupo' }
      } }] : []) }
    };
    const manager = new PermissionManager(db as never, { record: vi.fn() } as never, 'account-1', 'runtime-1');
    expect(await manager.listRoles('en')).toEqual(expect.arrayContaining([expect.objectContaining({
      name: 'official.community-admin:group-admin', label: 'Group Admin', administrator: true,
      ownerPluginName: 'Community Administration Assistant'
    })]));
    expect(await manager.listRoles('pt-PT')).toEqual(expect.arrayContaining([expect.objectContaining({
      label: 'Administração de Grupo', description: 'Gerir um grupo'
    })]));
    expect(await manager.listRoles('pt-PT')).toEqual(expect.arrayContaining([expect.objectContaining({
      name: 'scope_admin', administrator: true
    })]));
    // Administrative only by declaration: a plugin role without it is not, whatever the plugin.
    expect(await manager.listRoles('en')).toEqual(expect.arrayContaining([expect.objectContaining({
      name: 'official.community-admin:member', administrator: false
    })]));
  });
});
