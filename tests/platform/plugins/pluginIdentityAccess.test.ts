import { type PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountPluginIdentityAccess } from '../../../src/platform/pluginRuntime/runtime/pluginIdentityAccess';
import { PluginScopeResolver } from '../../../src/platform/pluginRuntime/runtime/pluginScopeResolver';

const issuer = 'https://id.example/realms/fixture';
function fixture() {
  const group = { id: 'group-1', chatId: 'fixture@g.us', displayName: 'Fixture group' };
  const ownScope = { id: 'scope-1', name: 'Fixture scope', whatsAppAccountId: 'account-1' };
  const foreignScope = { id: 'foreign-scope', name: 'Private foreign scope', whatsAppAccountId: 'account-2' };
  const rows = [
    { pluginId: 'fixture.unrelated', botProfileId: 'ancestor', enabled: true, configJson: { enabled: true, value: 'parent' } },
    { pluginId: 'fixture.unrelated', botProfileId: ownScope.id, enabled: true, configJson: { value: 'child' } },
    { pluginId: 'fixture.unrelated', botProfileId: ownScope.id, enabled: false, configJson: { secret: 'disabled-layer' } },
    { pluginId: 'other.plugin', botProfileId: ownScope.id, enabled: true, configJson: { secret: 'other-plugin' } }
  ];
  const db = {
    identityAccessRecord: { findMany: vi.fn(async () => [{ group }, { group }]) },
    botProfile: { findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId: string } }) =>
      [ownScope, foreignScope].find(scope => scope.id === where.id && scope.whatsAppAccountId === where.whatsAppAccountId) ?? null) },
    pluginInstance: { findMany: vi.fn(async ({ where }: { where: { pluginId: string; enabled: boolean; botProfileId: { in: string[] } } }) =>
      rows.filter(row => row.pluginId === where.pluginId && row.enabled === where.enabled && where.botProfileId.in.includes(row.botProfileId))) }
  };
  vi.spyOn(PluginScopeResolver.prototype, 'resolveGroupScopes').mockResolvedValue([
    { unitId: ownScope.id, groupId: group.id, groupWid: group.chatId, managementMode: 'MANAGE' },
    { unitId: foreignScope.id, groupId: group.id, groupWid: group.chatId, managementMode: 'MANAGE' }
  ]);
  const lineage = vi.spyOn(PluginScopeResolver.prototype, 'resolveEffectiveUnitIds').mockResolvedValue(['ancestor', ownScope.id]);
  const link = { issuer, subject: 'subject', accountId: '22222222-2222-4222-8222-222222222222', topomareUserId: '22222222-2222-4222-8222-222222222222', identityId: 'identity-1', verifiedAt: new Date(), revokedAt: null };
  const links = { resolveSubjectForIdentity: vi.fn(async () => link) };
  return { db, links, lineage, access: new AccountPluginIdentityAccess(db as unknown as PrismaClient, 'account-1', 'runtime-1', 'fixture.unrelated', issuer, links) };
}
afterEach(() => vi.restoreAllMocks());
describe('host-bound plugin identity access', () => {
  it('binds current membership to the runtime and returns only the owning account and plugin layers', async () => {
    const { access, db, lineage } = fixture();
    const result = await access.listEnabledUnitMemberships('identity-1');
    expect(result).toEqual([{ unitId: 'scope-1', groupId: 'group-1', groupWid: 'fixture@g.us', label: 'Fixture group', unitLabel: 'Fixture scope',
      managementMode: 'MANAGE', enabledConfigLayers: [{ enabled: true, value: 'parent' }, { value: 'child' }] }]);
    expect(db.identityAccessRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ runtimeBindingId: 'runtime-1', identityId: 'identity-1', active: true,
      sourceKind: { in: ['MANAGED_GROUP_ADMIN', 'MANAGED_GROUP_MEMBER'] }, group: { is: { runtimeBindingId: 'runtime-1', enrollmentStatus: 'ENROLLED' } } }) }));
    expect(lineage).toHaveBeenCalledTimes(1);
    expect(db.pluginInstance.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ pluginId: 'fixture.unrelated', botProfile: { whatsAppAccountId: 'account-1' } }) }));
  });

  it('has no address lookup path and does not return a subject after membership disappears or the issuer changes', async () => {
    const { access, db, links } = fixture();
    await expect(access.listEnabledUnitMemberships('actor@lid')).rejects.toThrow('stable identity');
    expect(db.identityAccessRecord.findMany).not.toHaveBeenCalled();
    await expect(access.resolveSubjectForIdentity({ issuer: 'https://other.example', identityId: 'identity-1' })).rejects.toThrow('issuer');
    expect(links.resolveSubjectForIdentity).not.toHaveBeenCalled();
    await expect(access.resolveSubjectForIdentity({ issuer, identityId: 'identity-1' })).resolves.toMatchObject({ identityId: 'identity-1', revokedAt: null });
    db.identityAccessRecord.findMany.mockResolvedValue([]);
    await expect(access.resolveSubjectForIdentity({ issuer, identityId: 'identity-1' })).rejects.toThrow('no enabled plugin membership');
    expect(links.resolveSubjectForIdentity).toHaveBeenCalledTimes(1);
  });

  it('propagates revoked subject and invalid inheritance failures without returning an unverified fallback', async () => {
    const { access, links, lineage } = fixture();
    links.resolveSubjectForIdentity.mockRejectedValue(new Error('Revoked subject'));
    await expect(access.resolveSubjectForIdentity({ issuer, identityId: 'identity-1' })).rejects.toThrow('Revoked subject');
    lineage.mockRejectedValue(new Error('Invalid scope ownership'));
    await expect(access.listEnabledUnitMemberships('identity-1')).rejects.toThrow('Invalid scope ownership');
  });
  it('reports a linked account only for a verified, unrevoked link with the runtime issuer', async () => {
    const findFirst = vi.fn(async ({ where }: { where: { identityId: string; issuer: string } }) =>
      where.identityId === 'identity-linked' && where.issuer === issuer ? { identityId: where.identityId } : null);
    const db = { federatedSubjectLink: { findFirst } } as unknown as PrismaClient;
    const access = new AccountPluginIdentityAccess(db, 'account-1', 'runtime-1', 'fixture.unrelated', issuer);
    await expect(access.hasLinkedAccount('identity-linked')).resolves.toBe(true);
    await expect(access.hasLinkedAccount('identity-unlinked')).resolves.toBe(false);
    await expect(access.hasLinkedAccount('351900000001@s.whatsapp.net')).resolves.toBe(false);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ revokedAt: null, issuer }) }));
    const unconfigured = new AccountPluginIdentityAccess(db, 'account-1', 'runtime-1', 'fixture.unrelated', '');
    await expect(unconfigured.hasLinkedAccount('identity-linked')).resolves.toBe(false);
  });
});
