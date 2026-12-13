import { describe, expect, it, vi } from 'vitest';
import { IdentityAccessService } from '../src/platform/governance/authz/accessPlanes';
import { PolicyEngine } from '../src/platform/governance/authz/policyEngine';
import type { BotPlugin } from '../src/platform/pluginRuntime/types';

const request = { pluginId: 'company.owner', actorIdentityId: 'member', action: 'edit', groupId: 'chat', scopeId: 'unit' };
function setup(plugins: Partial<BotPlugin>[], enabled = true, config: unknown = {}) {
  const db = {
    identityAccessRecord: { findMany: vi.fn(async () => [{ sourceKind: 'MANAGED_GROUP_ADMIN' }]) },
    waIdentity: { findUnique: vi.fn(async () => null) }
  };
  const providers = { plugins: plugins.map(p => ({ manifest: { pluginId: request.pluginId }, ...p })) as BotPlugin[],
    enabledConfig: async () => enabled ? { config } : null, databases: () => undefined };
  return new PolicyEngine(db as never, 'account', 'runtime', providers);
}
describe('Plugin action decisions', () => {
  it('requires a current membership or verified resource for the matching declared operation', async () => {
    const member = vi.spyOn(IdentityAccessService.prototype, 'hasCurrentManagedGroupMembershipForIdentity').mockResolvedValue(false);
    const plugin = (defaultAccess: string, allowScopeMembersConfigPath?: string) => ({
      manifest: { pluginId: request.pluginId, operationPermissions: [{ action: request.action, defaultAccess, allowScopeMembersConfigPath }] }
    } as unknown as BotPlugin);
    try {
      expect((await setup([plugin('scope-member')]).explainIdentity(request)).allowed).toBe(false);
      member.mockResolvedValue(true);
      expect((await setup([plugin('scope-member')]).explainIdentity(request)).allowed).toBe(true);
      expect((await setup([plugin('bot-admin')]).explainIdentity(request)).allowed).toBe(false);
      expect((await setup([plugin('explicit', 'access.member')]).explainIdentity(request)).allowed).toBe(false);
      expect((await setup([plugin('explicit', 'access.member')], true, { access: { member: true } }).explainIdentity(request)).allowed).toBe(true);
      const resource = setup([plugin('resource-visibility')]);
      expect((await resource.explainIdentity(request)).allowed).toBe(false);
      expect((await resource.explainIdentity({ ...request, resourceVisibilityGrantsAccess: true })).allowed).toBe(true);
      const veto = setup([{ ...plugin('scope-member'), authorizeAction: () => false }]);
      expect((await veto.explainIdentity(request)).allowed).toBe(false);
    } finally { member.mockRestore(); }
  });

  it('only accepts an explicit decision by the owning, enabled plugin', async () => {
    const authorizeAction = vi.fn(async () => true);
    expect((await setup([{authorizeAction}]).explainIdentity(request)).allowed).toBe(true);
    expect(authorizeAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'edit', groupAdmin: true, groupMember: true, scopeMember: false }));
    expect((await setup([{authorizeAction}]).explainIdentity({ ...request, pluginId: 'someone.else' })).allowed).toBe(false);
    expect((await setup([{authorizeAction}], false).explainIdentity(request)).allowed).toBe(false);
    expect((await setup([{authorizeAction}, {authorizeAction}]).explainIdentity(request)).allowed).toBe(false);
    expect(authorizeAction).toHaveBeenCalledOnce();
  });
  it('never promotes an old grant or an error to an allow decision', async () => {
    for (const owner of [{}, { authorizeAction: () => false }, { authorizeAction: () => { throw Error('offline'); } }]) {
      const result = await setup([owner]).explainIdentity({ ...request, permissionAllowedByDefault: true, resourceVisibilityGrantsAccess: true });
      expect(result.allowed).toBe(false);
    }
  });
  it('checks required bot capabilities and membership before invoking the owner', async () => {
    const authorizeAction = vi.fn(async () => true);
    const policy = setup([{authorizeAction}]);
    expect((await policy.explainIdentity({...request, requiredBotCapability: 'send'})).allowed).toBe(false);
    expect((await policy.explainIdentity({...request, requiresCurrentManagedGroupMembership: true})).allowed).toBe(false);
    expect(authorizeAction).not.toHaveBeenCalled();
  });
});
