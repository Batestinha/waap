import { memberSubscriptionState, type MemberSubscription, type MemberSubscriptionState } from '../../../../packages/plugin-sdk/src/member-subscriptions';
import type { PluginManager } from '../manager/pluginManager';
import type { PluginServiceRegistry } from './pluginServiceRegistry';
import { privateManagedTargetLabels, type PrivateManagedTargetResolver, type PrivateManagedTarget } from '../../../adminBot/router/privateManagedTargetResolver';

type Scope = { id: string; name: string };
export type MemberOffer = { key: string; declaration: MemberSubscription; state: MemberSubscriptionState; unavailable?: boolean };
type Dependencies = {
  plugins: Pick<PluginManager, 'getManifest' | 'listEnabledPluginIds' | 'resolveConfig' | 'isEnabled'>;
  services: Pick<PluginServiceRegistry, 'callForMember'>;
  targets: Pick<PrivateManagedTargetResolver, 'list'>;
  members(scopeId: string): Promise<string[]>;
  memberScope(scopeId: string, pluginId: string): Promise<Scope>;
};

export class MemberSubscriptions {
  constructor(private readonly deps: Dependencies) {}

  async scopes(actor: string, groupWid?: string): Promise<Scope[]> {
    const targets = await this.deps.targets.list({ actorIdentityId: actor, collapseCommunities: true, preferCommunityParent: true });
    const byScope = new Map<string, PrivateManagedTarget>();
    for (const target of targets) {
      if (groupWid && groupWid !== target.groupWid && !target.memberGroups?.some(group => group.groupWid === groupWid)) continue;
      if (!byScope.has(target.scopeId)) byScope.set(target.scopeId, target);
    }
    const eligible: PrivateManagedTarget[] = [];
    let unreadable = 0;
    for (const target of byScope.values()) {
      try {
        if ((await this.deps.members(target.scopeId)).includes(actor)) eligible.push(target);
      } catch {
        unreadable++;
      }
    }
    if (unreadable && !eligible.length) throw new Error('Current membership is unavailable.');
    const labels = privateManagedTargetLabels(eligible);
    return eligible.map((target, i) => ({ id: target.scopeId, name: labels[i] ?? target.displayName }));
  }

  private async invoke(actor: string, source: string, pluginId: string, offer: MemberSubscription, choice?: string) {
    const plugins = this.deps.plugins;
    if (!await plugins.isEnabled(pluginId, source) || (await plugins.resolveConfig(pluginId, source, actor)).config.enabled === false) return null;
    const owner = offer.scope === 'community' ? (await this.deps.memberScope(source, pluginId)).id : source;
    if (choice !== undefined && owner !== source && !(await this.deps.members(source)).includes(actor)) return null;
    if (!(await this.deps.members(owner)).includes(actor)) return null;
    if (choice !== undefined && (offer.kind !== 'internal' || !offer.choices.some(c => c.id === choice))) throw new Error('Invalid subscription choice.');
    const state = memberSubscriptionState.parse(await this.deps.services.callForMember({
      scopeId: owner, actorIdentityId: actor, serviceId: offer.serviceId,
      method: choice === undefined ? 'read' : 'set', input: choice === undefined ? {} : { choice }
    }));
    if (state && (offer.kind === 'internal'
      ? state.manageUrl !== undefined || !offer.choices.some(c => c.id === state.choice)
      : !state.manageUrl || ![null, 'on', 'off'].includes(state.choice))) throw new Error('Invalid subscription state.');
    return state;
  }

  async list(actor: string, source: string): Promise<MemberOffer[]> {
    if (!(await this.deps.members(source)).includes(actor)) return [];
    const ids = await this.deps.plugins.listEnabledPluginIds(source);
    const reads = ids.flatMap(id => (this.deps.plugins.getManifest(id)?.memberSubscriptions ?? []).map(async declaration => {
      const key = id + '.' + declaration.id;
      try {
        const state = await this.invoke(actor, source, id, declaration);
        return state ? { key, declaration, state } : undefined;
      } catch {
        return { key, declaration, state: null, unavailable: true };
      }
    }));
    return (await Promise.all(reads)).flatMap(row => row ? [row] : []);
  }

  async set(actor: string, source: string, key: string, choice: string) {
    if (!(await this.deps.members(source)).includes(actor)) return null;
    const split = key.lastIndexOf('.');
    const pluginId = key.slice(0, split);
    const offer = this.deps.plugins.getManifest(pluginId)?.memberSubscriptions?.find(o => o.id === key.slice(split + 1));
    if (!offer || offer.kind !== 'internal') return null;
    const previous = await this.invoke(actor, source, pluginId, offer);
    if (!previous || previous.choice === choice) return previous;
    return this.invoke(actor, source, pluginId, offer, choice);
  }
}
