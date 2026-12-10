import { describe, expect, it, vi } from 'vitest';
import { memberSubscriptionService, validateMemberSubscriptions, type MemberSubscription } from '../packages/plugin-sdk/src/member-subscriptions';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { registerSubscriptions } from '../src/adminBot/commands/subscriptions';
import { testMessageActor } from './identityAddressTestDouble';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import type { PluginManifest } from '../packages/plugin-sdk/src/manifest';
import { MemberSubscriptions } from '../src/platform/pluginRuntime/runtime/memberSubscriptions';

const pluginId = 'example.garden';
const internal: MemberSubscription = { id: 'news', kind: 'internal', scope: 'current',
  labelKey: pluginId + '.news', serviceId: pluginId + '.news.v1',
  choices: ['off', 'weekly'].map(id => ({ id, labelKey: pluginId + '.' + id })) };
const external: MemberSubscription = { id: 'feed', kind: 'external', scope: 'community',
  labelKey: pluginId + '.feed', serviceId: pluginId + '.feed.v1' };
function fixture(targets: import('../src/adminBot/router/privateManagedTargetResolver').PrivateManagedTarget[] = []) {
  const offers = [internal, external];
  const manifest = { pluginId, memberSubscriptions: offers, services: offers.map(memberSubscriptionService) } as PluginManifest;
  const enabled = vi.fn(async () => true);
  const members = vi.fn(async (_scope: string) => ['alice']);
  let value = 'off';
  const call = vi.fn(async (input: { actorIdentityId: string; scopeId: string; serviceId: string; method: string; input: unknown }) => {
    if (input.serviceId === external.serviceId) return { choice: null, manageUrl: 'https://garden.example/account' };
    if (input.method === 'set') value = (input.input as { choice: string }).choice;
    return { choice: value };
  });
  const manager = new MemberSubscriptions({ plugins: { isEnabled: enabled, resolveConfig: async () => ({ config: {}, sources: [] }),
    listEnabledPluginIds: async () => [pluginId], getManifest: id => id === pluginId ? manifest : undefined },
    services: { callForMember: call }, targets: { list: async () => targets },
    isMember: async (scope, actor) => (await members(scope)).includes(actor),
    memberScope: async () => ({ id: 'community', name: 'Garden' }) });
  return { manager, members, enabled, call, manifest };
}

describe('member subscriptions', () => {
  it('routes group requests to private navigation and rechecks the selected scope for typed changes', async () => {
    const { manager } = fixture();
    vi.spyOn(manager, 'forRequest').mockReturnValue(manager);
    vi.spyOn(manager, 'scopes').mockResolvedValue([{ id: 'beds', name: 'Garden beds', groupWid:'group@g.us' }]);
    const actor = await testMessageActor('alice@c.us');
    const id = actor.identityAddress!.identityId;
    const list = vi.spyOn(manager, 'list').mockResolvedValue([{ key: pluginId + '.news', declaration: internal, state: { choice: 'off' } }]);
    const set = vi.spyOn(manager, 'set').mockResolvedValue({ choice: 'weekly' });
    const present = vi.fn().mockResolvedValue(undefined);
    const router = new CommandRouter({ authorize: async () => ({ allowed: true, scopeId: 'beds' }) } as never);
    registerSubscriptions(router, manager, present);
    const route = (body: string) => router.route({ actor, command: parseCommand(body)!, transport: new MockTransportAdapter(),
      message: { id: 'm', chatId: 'group@g.us', context: 'group', body, fromMe: false } as NormalizedMessage });
    await route('/subscriptions');
    expect(list).toHaveBeenCalledWith(id, 'beds', undefined,'group@g.us');
    expect(present).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'subscriptions', actor, privateManagedTargetId: 'beds' }));
    const result = await route('/subscriptions example.garden.news weekly');
    expect(set).toHaveBeenCalledWith(id, 'beds', pluginId + '.news', 'weekly','group@g.us');
    expect(list).toHaveBeenCalledTimes(1);
    expect(result.response).toMatchObject({ kind: 'text', chatId: actor.identityAddress!.deliveryChatId, disablePrivateDeliveryFallback: true });
  });

  it('reads only a selected offer and shares membership within a single interaction', async () => {
    const { manager, members, call } = fixture();
    const request = manager.forRequest();
    const key = pluginId + '.news';
    expect(await request.list('alice', 'beds', key)).toHaveLength(1);
    expect(await request.list('alice', 'beds', key)).toHaveLength(1);
    expect(members.mock.calls).toEqual([['beds']]);
    expect(call.mock.calls.every(([input]) => input.serviceId === internal.serviceId)).toBe(true);
    members.mockResolvedValue([]);
    expect(await request.set('alice', 'beds', key, 'weekly')).toBeNull();
    expect(call.mock.calls.some(([input]) => input.method === 'set')).toBe(false);
    expect(await manager.forRequest().list('alice', 'beds', key)).toEqual([]);
  });

  it('discovers third-party declarations, binds each to the member and its declared scope, and preserves external uncertainty', async () => {
    const { manager, call } = fixture();
    const rows = await manager.list('alice', 'beds');
    expect(rows.map(row => [row.key, row.state?.choice])).toEqual([[pluginId + '.news', 'off'], [pluginId + '.feed', null]]);
    expect(call.mock.calls.map(([input]) => [input.actorIdentityId, input.scopeId])).toEqual([['alice', 'beds'], ['alice', 'community']]);
    expect(await manager.set('alice', 'beds', pluginId + '.news', 'weekly')).toEqual({ choice: 'weekly' });
    expect(await manager.set('alice', 'beds', pluginId + '.news', 'weekly')).toEqual({ choice: 'weekly' });
    expect(call.mock.calls.filter(([input]) => input.method === 'set')).toHaveLength(1);
    expect(await manager.set('alice', 'beds', pluginId + '.feed', 'on')).toBeNull();
  });

  it('rechecks a disabled plugin, a departed actor and an owner-scope mismatch before mutation', async () => {
    const { manager, enabled, members, call } = fixture();
    enabled.mockResolvedValue(false);
    expect(await manager.list('alice', 'beds')).toEqual([]);
    enabled.mockResolvedValue(true);
    members.mockImplementation(async id => id === 'community' ? [] : ['alice']);
    expect((await manager.list('alice', 'beds')).map(row => row.key)).toEqual([pluginId + '.news']);
    members.mockResolvedValue([]);
    expect(await manager.set('alice', 'beds', pluginId + '.news', 'weekly')).toBeNull();
    expect(call.mock.calls.some(([input]) => input.method === 'set')).toBe(false);
  });

  it('keeps preferences separate for physical groups covered by one community', async () => {
    const groups = ['north','south'].map(id => ({groupId:id,groupWid:id+'@g.us',displayName:id}));
    const target = {id:'beds',scopeId:'beds',groupId:'beds',groupWid:'beds@g.us',displayName:'Beds',
      managementMode:'MANAGE' as const,internalMatchIds:[],matchNames:[],memberGroups:groups};
    const {manager,call} = fixture([target]);
    const choices = await manager.scopes('alice');
    expect(new Set(choices.map(c=>c.id)).size).toBe(2);
    const [south] = await manager.scopes('alice','south@g.us');
    expect(await manager.scopes('alice',undefined,south!.id)).toEqual([south]);
    await manager.set('alice',south!.scopeId!,pluginId+'.news','weekly',south!.groupWid);
    expect(call.mock.calls.at(-1)?.[0]).toMatchObject({scopeId:'beds',groupWid:'south@g.us',method:'set'});
  });

  it('isolates a failed provider without reporting that the member opted out', async () => {
    const { manager, call } = fixture();
    call.mockRejectedValueOnce(new Error('timeout'));
    const rows = await manager.list('alice', 'beds');
    expect(rows[0]).toMatchObject({ unavailable: true, state: null });
    expect(rows[1]?.state?.manageUrl).toBe('https://garden.example/account');
  });

  it('requires distinct, owned offers with matching method contracts', () => {
    const { manifest } = fixture();
    expect(() => validateMemberSubscriptions(manifest)).not.toThrow();
    expect(() => validateMemberSubscriptions({ ...manifest, memberSubscriptions: [internal, internal] })).toThrow();
    expect(() => validateMemberSubscriptions({ ...manifest, services: [] })).toThrow();
    expect(() => validateMemberSubscriptions({ ...manifest, memberSubscriptions: [{ ...external, serviceId: 'other.feed' }] })).toThrow();
  });
});
