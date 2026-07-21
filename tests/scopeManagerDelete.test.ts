import { LocalePreferenceSubjectKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ScopeManager } from '../src/platform/governance/scopes/scopeManager';

describe('ScopeManager.deleteScope', () => {
  it('cleans dependent scope data by default when deletion is confirmed', async () => {
    const scopeIds = ['scope-root', 'scope-child'];
    const tx = {
      scopeGroup: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      pluginInstance: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      pluginIdentityConfig: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      pluginDataRecord: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      roleAssignment: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      permissionOverride: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      languagePackInstallation: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      localePreference: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      scope: { deleteMany: vi.fn(async () => ({ count: 2 })) }
    };
    const db = {
      scope: {
        findFirst: vi.fn(async () => ({ id: 'scope-root' })),
        findMany: vi.fn(async () => [
          { id: 'scope-root', parentScopeId: null },
          { id: 'scope-child', parentScopeId: 'scope-root' }
        ]),
        count: vi.fn(async () => 1)
      },
      scopeGroup: { count: vi.fn(async () => 1) },
      pluginInstance: { count: vi.fn(async () => 1) },
      pluginIdentityConfig: { count: vi.fn(async () => 1) },
      pluginDataRecord: { count: vi.fn(async () => 1) },
      roleAssignment: { count: vi.fn(async () => 1) },
      permissionOverride: { count: vi.fn(async () => 1) },
      languagePackInstallation: { count: vi.fn(async () => 1) },
      localePreference: { count: vi.fn(async () => 1) },
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<void>) => callback(tx))
    };
    const manager = new ScopeManager(db as never, 'profile-1');

    const result = await manager.deleteScope('scope-root', { confirm: true });

    expect(result).toMatchObject({
      deleted: true,
      scopeId: 'scope-root',
      deletedScopeIds: scopeIds
    });
    expect(tx.scopeGroup.deleteMany).toHaveBeenCalledWith({ where: { scopeId: { in: scopeIds } } });
    expect(tx.pluginInstance.deleteMany).toHaveBeenCalledWith({ where: { scopeId: { in: scopeIds } } });
    expect(tx.pluginIdentityConfig.deleteMany).toHaveBeenCalledWith({ where: { whatsAppAccountId: 'profile-1', scopeId: { in: scopeIds } } });
    expect(tx.pluginDataRecord.deleteMany).toHaveBeenCalledWith({ where: { scopeId: { in: scopeIds } } });
    expect(tx.roleAssignment.deleteMany).toHaveBeenCalledWith({ where: { scopeId: { in: scopeIds } } });
    expect(tx.permissionOverride.deleteMany).toHaveBeenCalledWith({ where: { scopeId: { in: scopeIds } } });
    expect(tx.languagePackInstallation.deleteMany).toHaveBeenCalledWith({
      where: { whatsAppAccountId: 'profile-1', scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } }
    });
    expect(tx.localePreference.deleteMany).toHaveBeenCalledWith({
      where: { whatsAppAccountId: 'profile-1', subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } }
    });
    expect(tx.scope.deleteMany).toHaveBeenCalledWith({ where: { id: { in: scopeIds }, whatsAppAccountId: 'profile-1' } });
  });
});
