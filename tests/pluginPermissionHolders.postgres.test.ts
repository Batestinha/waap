import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PolicyEngine } from '../src/platform/governance/authz/policyEngine';
import { createPluginPermissionHolders } from '../src/platform/governance/authz/pluginPermissionHolders';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
const pluginId = 'test.moderation';
const action = 'test.moderation.manage';
const past = new Date('2020-01-01T00:00:00.000Z');
const future = new Date('2099-01-01T00:00:00.000Z');

database('plugin permission holders with PostgreSQL', () => {
  let db: PrismaClient;
  const accounts: string[] = [];
  beforeAll(async () => {
    db = new PrismaClient({ datasourceUrl: url! });
    await db.permission.upsert({ where: { action }, create: { action, description: 'test' }, update: {} });
  });
  afterAll(async () => {
    for (const id of accounts) await db.whatsAppAccount.delete({ where: { id } });
    await db.$disconnect();
  });

  async function fixture() {
    const id = `holders-${randomUUID()}`; accounts.push(id);
    const person = (name: string) => db.waIdentity.create({ data: { wid: `${id}-${name}@c.us`, displayName: name } });
    const owner = await person('owner');
    await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: `/unused/${id}`, wid: owner.wid } } } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
    const scope = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'GROUP_BUNDLE', memberCollection: true, name: 'Moderated',
      pluginInstances: { create: { pluginId, enabled: true } } } });
    const other = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'STANDALONE_GROUP', name: 'Elsewhere',
      pluginInstances: { create: { pluginId, enabled: true } } } });
    const disabled = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'STANDALONE_GROUP', name: 'Plugin off',
      pluginInstances: { create: { pluginId, enabled: false } } } });
    const permission = await db.permission.findUniqueOrThrow({ where: { action } });
    const role = await db.role.create({ data: { name: `${pluginId}:group-admin-${id}`, description: 'Group Admin', builtIn: false,
      permissions: { create: { permissionId: permission.id, effect: 'ALLOW' } } } });
    const emptyRole = await db.role.create({ data: { name: `member-${id}`, description: 'no grants' } });

    const people = {
      owner,
      subowner: await person('subowner'),
      revokedSubowner: await person('revoked-subowner'),
      botAdmin: await person('bot-admin'),
      inactiveBotAdmin: await person('inactive-bot-admin'),
      exception: await person('exception'),
      expiredException: await person('expired-exception'),
      otherScopeException: await person('other-scope-exception'),
      role: await person('role'),
      revokedRole: await person('revoked-role'),
      emptyRole: await person('empty-role'),
      deniedSubowner: await person('denied-subowner'),
      exceptionAndRole: await person('exception-and-role'),
      nobody: await person('nobody')
    };
    await db.subowner.createMany({ data: [
      { whatsAppAccountId: id, identityId: people.subowner.id },
      { whatsAppAccountId: id, identityId: people.revokedSubowner.id, status: 'REVOKED', revokedAt: past },
      { whatsAppAccountId: id, identityId: people.deniedSubowner.id }
    ] });
    await db.identityAccessRecord.createMany({ data: [
      { runtimeBindingId: id, identityId: people.botAdmin.id, plane: 'BOT_ADMIN', sourceKind: 'OWNER' },
      { runtimeBindingId: id, identityId: people.inactiveBotAdmin.id, plane: 'BOT_ADMIN', sourceKind: 'OWNER', active: false }
    ] });
    await db.permissionOverride.createMany({ data: [
      { identityId: people.exception.id, permissionId: permission.id, scopeId: scope.id, effect: 'ALLOW' },
      { identityId: people.expiredException.id, permissionId: permission.id, scopeId: scope.id, effect: 'ALLOW', expiresAt: past },
      { identityId: people.otherScopeException.id, permissionId: permission.id, scopeId: other.id, effect: 'ALLOW' },
      { identityId: people.deniedSubowner.id, permissionId: permission.id, scopeId: scope.id, effect: 'DENY' },
      { identityId: people.exceptionAndRole.id, permissionId: permission.id, scopeId: scope.id, effect: 'ALLOW', expiresAt: future }
    ] });
    await db.roleAssignment.createMany({ data: [
      { identityId: people.role.id, roleId: role.id, scopeId: scope.id },
      { identityId: people.revokedRole.id, roleId: role.id, scopeId: scope.id, revokedAt: past },
      { identityId: people.emptyRole.id, roleId: emptyRole.id, scopeId: scope.id },
      { identityId: people.exceptionAndRole.id, roleId: role.id, scopeId: scope.id }
    ] });

    const holdersFor = createPluginPermissionHolders({
      db, whatsAppAccountId: id, runtimeBindingId: id,
      ownerIdentityId: async () => owner.id,
      listEnabledScopes: async () => (await db.pluginInstance.findMany({ where: { pluginId, enabled: true, botProfile: { whatsAppAccountId: id } } }))
        .map((instance) => ({ scopeId: instance.botProfileId }))
    })(pluginId, [action]);
    return { id, scope, other, disabled, people, holdersFor };
  }

  it('lists exactly the identities the host command check allows, and how each holds the permission', async () => {
    const { id, scope, people, holdersFor } = await fixture();
    const holders = await holdersFor({ scopeId: scope.id, permission: action });
    const policy = new PolicyEngine(db, id, id);
    for (const [name, identity] of Object.entries(people)) {
      const decision = await policy.explainIdentity({ actorIdentityId: identity.id, action, scopeId: scope.id, pluginId });
      expect({ name, listed: holders.some((holder) => holder.identityId === identity.id) })
        .toEqual({ name, listed: decision.allowed });
    }
    const via = Object.fromEntries(Object.entries(people).map(([name, identity]) =>
      [name, holders.find((holder) => holder.identityId === identity.id)?.via ?? null]));
    expect(via).toEqual({
      owner: ['owner'], subowner: ['subowner'], revokedSubowner: null, botAdmin: null, inactiveBotAdmin: null,
      exception: ['exception'], expiredException: null, otherScopeException: null, role: ['role'], revokedRole: null,
      emptyRole: null, deniedSubowner: null, exceptionAndRole: ['exception', 'role'], nobody: null
    });
  });

  it('is limited to the plugin\'s own declared permissions and to scopes where it is enabled', async () => {
    const { scope, other, disabled, people, holdersFor } = await fixture();
    await expect(holdersFor({ scopeId: scope.id, permission: 'plugin.enable' })).rejects.toThrow(/not declared/);
    await expect(holdersFor({ scopeId: disabled.id, permission: action })).rejects.toThrow(/enabled/);
    const elsewhere = await holdersFor({ scopeId: other.id, permission: action });
    expect(elsewhere.map((holder) => holder.identityId)).toContain(people.otherScopeException.id);
    expect(elsewhere.map((holder) => holder.identityId)).not.toContain(people.exception.id);
  });
});
