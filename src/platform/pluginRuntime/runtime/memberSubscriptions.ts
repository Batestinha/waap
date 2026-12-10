import { memberSubscriptionState, type MemberSubscription, type MemberSubscriptionState } from '../../../../packages/plugin-sdk/src/member-subscriptions';
import type { PluginManager } from '../manager/pluginManager';
import type { PluginServiceRegistry } from './pluginServiceRegistry';
import { privateManagedTargetLabels, type PrivateManagedTargetResolver, type PrivateManagedTarget } from '../../../adminBot/router/privateManagedTargetResolver';

type Scope = { id: string; name: string; groupWid?: string; scopeId?:string };
function chatChoice(scope:string,chat:string) {return 'subscription-chat.'+Buffer.from(JSON.stringify([scope,chat])).toString('base64url');}
export type MemberOffer = { key: string; declaration: MemberSubscription; state: MemberSubscriptionState; unavailable?: boolean };
type Dependencies = {
  plugins: Pick<PluginManager, 'getManifest' | 'listEnabledPluginIds' | 'resolveConfig' | 'isEnabled'>;
  services: Pick<PluginServiceRegistry, 'callForMember'>;
  targets: Pick<PrivateManagedTargetResolver, 'list'>;
  isMember(scopeId: string, actor: string): Promise<boolean>;
  memberScope(scopeId: string, pluginId: string): Promise<Scope>;
};

export class MemberSubscriptions {
  constructor(private readonly deps: Dependencies, private readonly freshMember = deps.isMember) {}

  /** The scope picker and offer reads within one command may use the same live membership check. */
  forRequest(): MemberSubscriptions {
    const membership = new Map<string, Promise<boolean>>();
    return new MemberSubscriptions({ ...this.deps, isMember: (scope, actor) => {
      const key = JSON.stringify([scope, actor]);
      const pending = membership.get(key);
      if (pending) return pending;
      const read = this.deps.isMember(scope, actor);
      membership.set(key, read);
      return read;
    } }, this.freshMember);
  }

  async scopes(actor: string, groupWid?: string, selectedId?: string): Promise<Scope[]> {
    const targets = await this.deps.targets.list({ actorIdentityId: actor, collapseCommunities: true, preferCommunityParent: true });
    const byScope = new Map<string, PrivateManagedTarget>();
    for (const target of targets) {
      if (selectedId && target.scopeId !== selectedId && !selectedId.startsWith('subscription-chat.')) continue;
      if (groupWid && groupWid !== target.groupWid && !target.memberGroups?.some(group => group.groupWid === groupWid)) continue;
      if (!byScope.has(target.scopeId)) byScope.set(target.scopeId, target);
    }
    const eligible: PrivateManagedTarget[] = [];
    let unreadable = 0;
    for (const target of byScope.values()) {
      try {
        if (await this.deps.isMember(target.scopeId, actor)) eligible.push(target);
      } catch {
        unreadable++;
      }
    }
    if (unreadable && !eligible.length) throw new Error('Current membership is unavailable.');
    const labels = privateManagedTargetLabels(eligible);
    return eligible.flatMap((target,i):Scope[]=>{
      const groups=target.memberGroups?.length ? target.memberGroups : [target];
      if(groups.length===1) return [{id:target.scopeId,groupWid:groups[0]!.groupWid,name:labels[i] ?? target.displayName}];
      return groups.filter(g=>!groupWid || groupWid===g.groupWid).map(g=>({
        id:chatChoice(target.scopeId,g.groupWid),scopeId:target.scopeId,groupWid:g.groupWid,name:g.displayName
      }));
    }).filter(row=>!selectedId || row.id===selectedId || row.scopeId===selectedId);
  }

  private async invoke(actor: string, source: string, pluginId: string, offer: MemberSubscription, choice?: string, groupWid?:string) {
    const plugins = this.deps.plugins;
    if (!await plugins.isEnabled(pluginId, source) || (await plugins.resolveConfig(pluginId, source, actor)).config.enabled === false) return null;
    const owner = offer.scope === 'community' ? (await this.deps.memberScope(source, pluginId)).id : source;
    const check = choice === undefined ? this.deps.isMember : this.freshMember;
    if (owner !== source && !await check(owner, actor)) return null;
    if (choice !== undefined && (offer.kind !== 'internal' || !offer.choices.some(c => c.id === choice))) throw new Error('Invalid subscription choice.');
    const state = memberSubscriptionState.parse(await this.deps.services.callForMember({
      scopeId: owner, actorIdentityId: actor, serviceId: offer.serviceId,
      ...(groupWid && offer.scope==='current'?{groupWid}:{}),
      method: choice === undefined ? 'read' : 'set', input: choice === undefined ? {} : { choice }
    }));
    if (state && (offer.kind === 'internal'
      ? state.manageUrl !== undefined || !offer.choices.some(c => c.id === state.choice)
      : !state.manageUrl || ![null, 'on', 'off'].includes(state.choice))) throw new Error('Invalid subscription state.');
    return state;
  }

  declaration(key: string) {
    const split = key.lastIndexOf('.');
    const pluginId = key.slice(0, split);
    return this.deps.plugins.getManifest(pluginId)?.memberSubscriptions?.find(o => o.id === key.slice(split + 1));
  }

  async list(actor: string, source: string, selectedKey?: string, groupWid?:string): Promise<MemberOffer[]> {
    if (!await this.deps.isMember(source, actor)) return [];
    const ids = selectedKey ? [selectedKey.slice(0, selectedKey.lastIndexOf('.'))] : await this.deps.plugins.listEnabledPluginIds(source);
    const reads = ids.flatMap(id => (this.deps.plugins.getManifest(id)?.memberSubscriptions ?? []).map(async declaration => {
      const key = id + '.' + declaration.id;
      if (selectedKey && key !== selectedKey) return undefined;
      try {
        const state = await this.invoke(actor, source, id, declaration, undefined,groupWid);
        return state ? { key, declaration, state } : undefined;
      } catch {
        return { key, declaration, state: null, unavailable: true };
      }
    }));
    return (await Promise.all(reads)).flatMap(row => row ? [row] : []);
  }

  async set(actor: string, source: string, key: string, choice: string,groupWid?:string) {
    if (!await this.deps.isMember(source, actor)) return null;
    const split = key.lastIndexOf('.');
    const pluginId = key.slice(0, split);
    const offer = this.declaration(key);
    if (!offer || offer.kind !== 'internal' || !offer.choices.some(c => c.id === choice)) return null;
    const previous = await this.invoke(actor, source, pluginId, offer,undefined,groupWid);
    if (!previous || previous.choice === choice) return previous;
    if (!await this.freshMember(source, actor)) return null;
    return this.invoke(actor, source, pluginId, offer, choice,groupWid);
  }
}
