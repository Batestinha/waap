import { describe, expect, it, vi } from 'vitest';
import { PluginActionExecutor } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import {
  AccessRestrictionService,
  applyConfinements,
  confinedScopeGroups,
  pluginAccessRestrictionsReader,
  type AccessConfinement
} from '../../../src/platform/governance/access/accessRestrictionService';
import { createChatReadConfinements } from '../../../src/platform/governance/access/chatReadConfinements';
import { createPrivateCommandReach, privateCommandAllowed } from '../../../src/platform/governance/access/privateCommandReach';
import { IdentityAddressTestDouble } from '../../identityAddressTestDouble';
import { MockTransportAdapter } from '../../support/transportTypes';

const confinement = (input: Partial<AccessConfinement> & Pick<AccessConfinement, 'allowedGroupIds'>): AccessConfinement => ({
  scopeId: 'root', scopeIds: ['root', 'child'], identityId: 'identity', pluginId: 'test.archive', ref: 'case-1', ...input
});

describe('access confinement enforcement', () => {
  const linked = new Map([['root', ['a@g.us', 'b@g.us']], ['child', ['c@g.us']], ['other', ['x@g.us']]]);
  const chats = new Map([['group-a', 'a@g.us'], ['group-b', 'b@g.us'], ['group-c', 'c@g.us']]);

  it('keeps only the allowed groups of the scope tree and grants them without membership', () => {
    const readable = new Set(['b@g.us', 'c@g.us', 'x@g.us']);
    applyConfinements(readable, [confinement({ allowedGroupIds: ['group-a'] })], linked, chats);
    expect([...readable].sort()).toEqual(['a@g.us', 'x@g.us']);
  });

  it('removes the whole scope tree, groups the bot left included, when nothing is allowed', () => {
    const readable = new Set(['a@g.us', 'c@g.us', 'x@g.us']);
    applyConfinements(readable, [confinement({ allowedGroupIds: [] })], linked, chats);
    expect([...readable]).toEqual(['x@g.us']);
  });

  it('requires every confinement governing a chat to allow it', () => {
    const readable = new Set<string>();
    applyConfinements(readable, [
      confinement({ allowedGroupIds: ['group-a', 'group-c'] }),
      confinement({ scopeId: 'child', scopeIds: ['child'], allowedGroupIds: [], ref: 'case-2' })
    ], linked, chats);
    expect([...readable]).toEqual(['a@g.us']);
    expect(confinedScopeGroups([
      confinement({ allowedGroupIds: ['group-a', 'group-c'] }),
      confinement({ scopeId: 'child', scopeIds: ['child'], allowedGroupIds: [], ref: 'case-2' })
    ])).toEqual(new Map([['root', new Set(['group-a', 'group-c'])], ['child', new Set()]]));
  });

});

describe('chat read confinement source', () => {
  const own = [confinement({ allowedGroupIds: ['group-b'] })];

  it("enforces only the recorded plugin's restrictions when the binding chose one", async () => {
    const restrictions = { confinementsForIdentities: vi.fn(async () => own) };
    const source = createChatReadConfinements({ db: {} as never, whatsAppAccountId: 'a', runtimeBindingId: 'b',
      ownership: { read: async () => ({ pluginId: 'test.archive' }) }, restrictions });
    expect(await source.confinementsFor(['identity'])).toEqual(own);
    expect(restrictions.confinementsForIdentities).toHaveBeenCalledWith('chat-archive.read', ['identity'], 'test.archive');
  });

  it("enforces every plugin's restrictions when the binding recorded no choice", async () => {
    const restrictions = { confinementsForIdentities: vi.fn(async () => own) };
    const source = createChatReadConfinements({ db: {} as never, whatsAppAccountId: 'a', runtimeBindingId: 'b',
      ownership: { read: async () => ({}) }, restrictions });
    expect(await source.confinementsFor(['identity'])).toEqual(own);
    expect(restrictions.confinementsForIdentities).toHaveBeenCalledWith('chat-archive.read', ['identity'], undefined);
  });

  it('fails the read when the restrictions cannot be read', async () => {
    const source = createChatReadConfinements({ db: {} as never, whatsAppAccountId: 'a', runtimeBindingId: 'b',
      ownership: { read: async () => ({}) }, restrictions: { confinementsForIdentities: vi.fn(async () => { throw new Error('db down'); }) } });
    await expect(source.confinementsFor(['identity'])).rejects.toThrow('db down');
  });
});

describe('AccessRestrictionService', () => {
  function service(rows: Record<string, unknown>[] = []) {
    const db = {
      botProfile: {
        findFirst: vi.fn(async () => ({ id: 'root' })),
        findMany: vi.fn(async (args: { where: { parentScopeId: { in: string[] } } }) =>
          args.where.parentScopeId.in.includes('root') ? [{ id: 'child' }] : [])
      },
      waIdentity: { findUnique: vi.fn(async () => ({ id: 'identity' })) },
      chatProfile: { findMany: vi.fn(async () => [{ groupId: 'group-left', group: { chatId: 'left@g.us' } }]) },
      groupRegistry: { findMany: vi.fn(async () => [{ id: 'group-a', chatId: 'a@g.us' }]) },
      accessRestriction: {
        findUnique: vi.fn(async () => rows[0] ?? null),
        upsert: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
        findMany: vi.fn(async () => rows)
      }
    };
    const resolver = { resolveGroupsForEffectiveScope: vi.fn(async (scopeId: string) =>
      scopeId === 'child' ? [{ groupId: 'group-a', groupWid: 'a@g.us' }] : []) };
    return { db, service: new AccessRestrictionService(db as never, 'account', 'binding', resolver as never) };
  }

  it('records the allowed chats as groups of the scope tree, groups the bot left included', async () => {
    const { db, service: restrictions } = service();
    await expect(restrictions.restrict({ pluginId: 'test.archive', scopeId: 'root', capability: 'chat-archive.read',
      identityId: 'identity', ref: 'case-1', allowedChatIds: ['a@g.us', 'left@g.us'], reason: 'suspended' })).resolves.toBe('recorded');
    expect(db.accessRestriction.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ allowedGroupIds: ['group-a', 'group-left'], capability: 'chat-archive.read', scopeId: 'root' })
    }));
  });

  it('drops chats outside the scope tree and refuses unknown capabilities', async () => {
    const { db, service: restrictions } = service();
    db.chatProfile.findMany.mockResolvedValue([]);
    await expect(restrictions.restrict({ pluginId: 'p', scopeId: 'root', capability: 'chat-archive.read', identityId: 'identity',
      ref: 'r', allowedChatIds: ['elsewhere@g.us', 'a@g.us'], reason: 'x' })).resolves.toBe('recorded');
    expect(db.accessRestriction.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ allowedGroupIds: ['group-a'] }) }));
    db.accessRestriction.upsert.mockClear();
    await expect(restrictions.restrict({ pluginId: 'p', scopeId: 'root', capability: 'registration', identityId: 'identity',
      ref: 'r', allowedChatIds: [], reason: 'x' })).rejects.toThrow('Unknown host access capability');
    expect(db.accessRestriction.upsert).not.toHaveBeenCalled();
  });

  it('treats a replay of the same restriction as unchanged', async () => {
    const { db, service: restrictions } = service([{ scopeId: 'root', identityId: 'identity', active: true, allowedGroupIds: [], endsAt: null }]);
    await expect(restrictions.restrict({ pluginId: 'p', scopeId: 'root', capability: 'chat-archive.read', identityId: 'identity',
      ref: 'r', allowedChatIds: [], reason: 'x' })).resolves.toBe('unchanged');
    expect(db.accessRestriction.upsert).not.toHaveBeenCalled();
  });

  it("reads back the plugin's own restrictions with chat ids, only where the plugin is enabled", async () => {
    const { service: restrictions } = service([{ capability: 'chat-archive.read', identityId: 'identity', ref: 'case-1',
      allowedGroupIds: ['group-a'], startedAt: new Date('2026-11-29T00:00:00Z'), endsAt: null }]);
    const reader = pluginAccessRestrictionsReader({ pluginId: 'p', restrictions, enabledFor: async (scopeId) => scopeId === 'root' });
    expect(await reader('root')).toEqual([{ capability: 'chat-archive.read', identityId: 'identity', ref: 'case-1',
      allowedChatIds: ['a@g.us'], startedAt: new Date('2026-11-29T00:00:00Z') }]);
    await expect(reader('elsewhere')).rejects.toThrow('only readable');
  });
});

describe('PluginActionExecutor access restrictions', () => {
  function harness() {
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const accessRestrictions = { restrict: vi.fn().mockResolvedValue('recorded'), release: vi.fn().mockResolvedValue('released') };
    const executor = new PluginActionExecutor({
    coversGroup: async () => true,
      transport: new MockTransportAdapter(), queue: { add: vi.fn() } as never, audit, accessRestrictions,
      groups: { attach: vi.fn(), setGroupSubject: vi.fn(), registerLinkedCommunityChild: vi.fn() } as never,
      identityAddresses: new IdentityAddressTestDouble([]) as never
    });
    return { executor, audit, accessRestrictions };
  }
  const input = (dangerousActions: string[]) => ({
    pluginId: 'test.archive',
    manifest: { pluginId: 'test.archive', kind: 'service', version: '0.1.0', coreApiRange: '^0.3.36', messageNamespace: 'test.archive',
      commands: [], eventSubscriptions: ['plugin.job'], requiredPermissions: [], requiredBotCapabilities: [], dangerousActions, backgroundJobs: [] } as unknown as PluginManifest,
    scopeId: 'scope-1'
  });

  it('records and releases restrictions in the executing plugin scope', async () => {
    const { executor, accessRestrictions } = harness();
    const endsAt = new Date('2026-12-01T00:00:00Z');
    await executor.execute({ ...input(['access.restrict', 'access.release']), action: { type: 'access.restrict', capability: 'chat-archive.read',
      identityId: 'identity', ref: 'case-1', allowedChatIds: ['a@g.us'], endsAt, reason: 'suspended' } });
    await executor.execute({ ...input(['access.restrict', 'access.release']), action: { type: 'access.release', capability: 'chat-archive.read',
      identityId: 'identity', ref: 'case-1', reason: 'lifted' } });
    expect(accessRestrictions.restrict).toHaveBeenCalledWith({ pluginId: 'test.archive', scopeId: 'scope-1', capability: 'chat-archive.read',
      identityId: 'identity', ref: 'case-1', allowedChatIds: ['a@g.us'], reason: 'suspended', endsAt });
    expect(accessRestrictions.release).toHaveBeenCalledWith({ pluginId: 'test.archive', scopeId: 'scope-1', capability: 'chat-archive.read',
      identityId: 'identity', ref: 'case-1' });
  });

  it('rejects restrictions the manifest does not declare', async () => {
    const { executor, accessRestrictions, audit } = harness();
    await executor.execute({ ...input([]), action: { type: 'access.restrict', capability: 'chat-archive.read',
      identityId: 'identity', ref: 'case-1', allowedChatIds: [], reason: 'expelled' } });
    expect(accessRestrictions.restrict).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.rejected',
      metadataJson: { reason: 'Dangerous action access.restrict is not declared in plugin manifest' } }));
  });
});

describe('private command reach', () => {
  const recorded = [{ ...confinement({ allowedGroupIds: ['group-a'] }), pluginId: 'test.registration' }];

  it("grants a plugin's own commands its own recorded reach", async () => {
    const restrictions = { confinementsForIdentities: vi.fn(async () => recorded) };
    const reach = createPrivateCommandReach({ db: {} as never, whatsAppAccountId: 'a', runtimeBindingId: 'b',
      ownership: { read: async () => ({}) }, restrictions });
    expect(await reach.reachFor('identity', 'test.registration')).toEqual([{ scopeId: 'root', allowedGroupIds: ['group-a'] }]);
    expect(restrictions.confinementsForIdentities).toHaveBeenCalledWith('private-commands', ['identity'], 'test.registration');
  });

  it('grants nothing to other plugins when the binding recorded one plugin for the decision', async () => {
    const restrictions = { confinementsForIdentities: vi.fn(async () => recorded) };
    const reach = createPrivateCommandReach({ db: {} as never, whatsAppAccountId: 'a', runtimeBindingId: 'b',
      ownership: { read: async () => ({ pluginId: 'test.registration' }) }, restrictions });
    expect(await reach.reachFor('identity', 'test.registration')).toEqual([{ scopeId: 'root', allowedGroupIds: ['group-a'] }]);
    expect(await reach.reachFor('identity', 'other.plugin')).toEqual([]);
    expect(restrictions.confinementsForIdentities).toHaveBeenCalledTimes(1);
  });

  it('treats a restriction without groups as no reach', async () => {
    const reach = createPrivateCommandReach({ db: {} as never, whatsAppAccountId: 'a', runtimeBindingId: 'b',
      ownership: { read: async () => ({}) }, restrictions: { confinementsForIdentities: vi.fn(async () => [confinement({ allowedGroupIds: [] })]) } });
    expect(await reach.reachFor('identity', 'test.archive')).toEqual([]);
  });

  it('lets a private command through only when its plugin granted reach and the command accepts it', async () => {
    const commands = [
      { namespace: 'register', metadata: { pluginId: 'test.registration', privateManagedTarget: { acceptsGrantedReach: true } } },
      { namespace: 'workspace', metadata: { pluginId: 'test.registration', privateManagedTarget: {} } }
    ];
    const reach = { reachFor: vi.fn(async (_identityId: string, pluginId: string) => pluginId === 'test.registration' ? [{ scopeId: 'root', allowedGroupIds: [] }] : []) };
    const allowed = (body: string, archiveReach = async () => false) => privateCommandAllowed({ body, identityId: 'identity', commands, reach, archiveReach });
    expect(await allowed('/register')).toBe(true);
    expect(await allowed('/Register now')).toBe(true);
    expect(await allowed('/workspace status')).toBe(false);
    expect(await allowed('hello')).toBe(false);
    expect(await allowed('/chatarchive')).toBe(false);
    expect(await allowed('/chatarchive', async () => true)).toBe(true);
    reach.reachFor.mockResolvedValue([]);
    expect(await allowed('/register')).toBe(false);
  });
});
