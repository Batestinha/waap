import { LocalePreferenceSubjectKind, BotProfileKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { usableProfileWhere } from '../src/platform/governance/units/sharedProfiles';
import { ScopeManager, ScopeRenameGlobalScopeError } from '../src/platform/governance/scopes/scopeManager';

describe('ScopeManager.deleteScope', () => {
  it('cleans dependent scope data by default when deletion is confirmed', async () => {
    const unitIds = ['scope-root', 'scope-child'];
    const tx = {
      chatProfile: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      pluginInstance: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      pluginIdentityConfig: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      pluginDataRecord: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      roleAssignment: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      permissionOverride: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      actionRateLimit: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      languagePackInstallation: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      localePreference: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      runtimeSetting: {
        findMany: vi.fn(async () => [
          {
            id: 'archive-policy',
            valueJson: {
              archiveAllManagedGroups: false,
              unitIds: ['scope-root', 'unrelated', 'scope-child'],
              scopePolicies: {
                'scope-root': { includeBotMessages: true },
                unrelated: { includeCommands: true },
                'scope-child': { includePrivateChats: true }
              }
            }
          }
        ]),
        update: vi.fn(async () => ({ id: 'archive-policy' }))
      },
      botProfile: { deleteMany: vi.fn(async () => ({ count: 2 })) }
    };
    const db = {
      botProfile: {
        findFirst: vi.fn(async () => ({ id: 'scope-root' })),
        findMany: vi.fn(async () => [
          { id: 'scope-root', parentProfileId: null },
          { id: 'scope-child', parentProfileId: 'scope-root' }
        ]),
        count: vi.fn(async () => 1)
      },
      chatProfile: { count: vi.fn(async () => 1) },
      pluginInstance: { count: vi.fn(async () => 1) },
      pluginIdentityConfig: { count: vi.fn(async () => 1) },
      pluginDataRecord: { count: vi.fn(async () => 1) },
      roleAssignment: { count: vi.fn(async () => 1) },
      permissionOverride: { count: vi.fn(async () => 1) },
      actionRateLimit: { count: vi.fn(async () => 1) },
      languagePackInstallation: { count: vi.fn(async () => 1) },
      localePreference: { count: vi.fn(async () => 1) },
      runtimeSetting: {
        findMany: vi.fn(async () => [
          {
            valueJson: {
              unitIds: ['scope-root', 'unrelated'],
              scopePolicies: {
                unrelated: { includeCommands: true }
              }
            }
          }
        ])
      },
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<void>) => callback(tx))
    };
    const manager = new ScopeManager(db as never, 'profile-1');

    const result = await manager.deleteScope('scope-root', { confirm: true });

    expect(result).toMatchObject({
      deleted: true,
      profileId: 'scope-root',
      deletedProfileIds: unitIds
    });
    expect(tx.chatProfile.deleteMany).toHaveBeenCalledWith({ where: { botProfileId: { in: unitIds } } });
    expect(tx.pluginInstance.deleteMany).toHaveBeenCalledWith({ where: { botProfileId: { in: unitIds } } });
    expect(tx.pluginIdentityConfig.deleteMany).toHaveBeenCalledWith({ where: { botProfileId: { in: unitIds } } });
    expect(tx.pluginDataRecord.deleteMany).not.toHaveBeenCalled();
    expect(tx.roleAssignment.deleteMany).not.toHaveBeenCalled();
    expect(tx.permissionOverride.deleteMany).not.toHaveBeenCalled();
    expect(tx.actionRateLimit.deleteMany).not.toHaveBeenCalled();
    expect(tx.languagePackInstallation.deleteMany).toHaveBeenCalledWith({
      where: { scopeKind: LocalePreferenceSubjectKind.PROFILE, subjectId: { in: unitIds } }
    });
    expect(tx.localePreference.deleteMany).toHaveBeenCalledWith({
      where: { subjectKind: LocalePreferenceSubjectKind.PROFILE, subjectId: { in: unitIds } }
    });
    expect(tx.runtimeSetting.update).not.toHaveBeenCalled();
    expect(tx.botProfile.deleteMany).toHaveBeenCalledWith({ where: { id: { in: unitIds }, kind: { not: BotProfileKind.GLOBAL } } });
  });
});

describe('ScopeManager.renameScope', () => {
  it('renames non-global scopes within the active WhatsApp account', async () => {
    const db = {
      botProfile: {
        findFirst: vi.fn(async () => ({
          id: 'scope-1',
          kind: BotProfileKind.GROUP_BUNDLE,
          name: 'Old name'
        })),
        update: vi.fn(async () => ({
          id: 'scope-1',
          kind: BotProfileKind.GROUP_BUNDLE,
          name: 'New name'
        }))
      }
    };
    const manager = new ScopeManager(db as never, 'profile-1');

    const result = await manager.renameScope('scope-1', ' New name ');

    expect(result).toEqual({
      id: 'scope-1',
      kind: BotProfileKind.GROUP_BUNDLE,
      previousName: 'Old name',
      name: 'New name'
    });
    expect(db.botProfile.findFirst).toHaveBeenCalledWith({
      where: { id: 'scope-1', ...usableProfileWhere('profile-1') },
      select: { id: true, kind: true, name: true }
    });
    expect(db.botProfile.update).toHaveBeenCalledWith({
      where: { id: 'scope-1' },
      data: { name: 'New name' },
      select: { id: true, kind: true, name: true }
    });
  });

  it('refuses to rename the built-in global scope', async () => {
    const db = {
      botProfile: {
        findFirst: vi.fn(async () => ({
          id: 'scope-global',
          kind: BotProfileKind.GLOBAL,
          name: 'Global'
        })),
        update: vi.fn()
      }
    };
    const manager = new ScopeManager(db as never, 'profile-1');

    await expect(manager.renameScope('scope-global', 'Everything')).rejects.toBeInstanceOf(ScopeRenameGlobalScopeError);
    expect(db.botProfile.update).not.toHaveBeenCalled();
  });
});
