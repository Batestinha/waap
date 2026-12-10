import type { MemberOffer, MemberSubscriptions } from '../../platform/pluginRuntime/runtime/memberSubscriptions';
import type { CommandContext, CommandRouter } from '../router/commandRouter';
import type { HelpNavigationPromptStartInput } from '../router/helpNavigationPrompt';

type Navigation = (input: HelpNavigationPromptStartInput) => Promise<void>;
export function registerSubscriptions(router: CommandRouter, manager?: MemberSubscriptions, present?: Navigation) {
  router.register('subscriptions', '*', {
    plane: 'system', invocation: 'either', conversation: 'same_chat', mutation: 'durable', auditAction: 'member.subscriptions',
    help: { familyKey: 'core.subscriptions.title', descriptionKey: 'core.subscriptions.help', usage: '/subscriptions' }
  }, async ctx => {
    const actor = ctx.actor?.identityAddress;
    if (!actor) return { handled: true, response: { kind: 'none' } };
    const reply = (text: string) => ({ handled: true, response: { kind: 'text' as const, text, chatId: actor.deliveryChatId, disablePrivateDeliveryFallback: true } });
    if (!manager) return reply(ctx.t('core.subscriptions.unavailable'));
    try {
      const request = manager.forRequest();
      const selectedId = ctx.privateManagedTargetId ?? (ctx.message.context === 'group' ? ctx.scopeId : undefined);
      const scopes = await request.scopes(actor.identityId, ctx.message.context === 'group' ? ctx.message.chatId : undefined, selectedId);
      const scope = scopes.find(s=>s.id===selectedId) ?? (scopes.length===1?scopes[0]:undefined);
      if (!scope) {
        if (scopes.length > 1) return { handled: true, privateManagedTargetSelection: {
          question: ctx.t('core.subscriptions.pickScope'), choices: scopes.map(s => ({ id: s.id, scopeId: s.scopeId ?? s.id, label: s.name }))
        } };
        return reply(ctx.t('core.subscriptions.empty'));
      }
      const words = ctx.command.rawArgs.trim().split(/\s+/).filter(Boolean);
      const key = words[0] === 'page' ? undefined : words[0];
      if (key && words.length > 1) {
        const declaration = request.declaration(key);
        if (words.length !== 2 || declaration?.kind !== 'internal') return reply(ctx.t('core.subscriptions.unavailable'));
        const state = await request.set(actor.identityId, scope.scopeId ?? scope.id, key, words[1]!,scope.groupWid);
        return reply(state ? ctx.t('core.subscriptions.saved', {
          name: ctx.t(declaration.labelKey), state: offerStatus(ctx, { key, declaration, state })
        }) : ctx.t('core.subscriptions.unavailable'));
      }
      const offers = await request.list(actor.identityId, scope.scopeId ?? scope.id, key,scope.groupWid);
      const page = words[0] === 'page' && /^\d+$/.test(words[1] ?? '')
        ? Math.min(Number(words[1]), Math.max(0, Math.ceil(offers.length / 6) - 1)) : 0;
      const selected = key ? offers[0] : undefined;
      if (key && (!selected || selected.unavailable)) return reply(ctx.t('core.subscriptions.unavailable'));
      const label = (o: MemberOffer) => ctx.t(o.declaration.labelKey);
      const status = (o: MemberOffer) => offerStatus(ctx, o);
      if (!offers.length) return reply(ctx.t('core.subscriptions.empty'));
      const selection = selected?.declaration;
      if (selected && selection?.kind === 'external') return reply([label(selected), status(selected), selected.state?.manageUrl].filter(Boolean).join('\n'));
      const visible = offers.slice(page * 6, page * 6 + 6);
      const sections = (['internal', 'external'] as const).flatMap(kind => {
        const entries = visible.filter(o => o.declaration.kind === kind);
        return entries.length ? [ctx.t('core.subscriptions.' + kind) + '\n' + entries.map(o => label(o) + ' — ' + status(o)).join('\n')] : [];
      });
      const question = selected ? label(selected) + ' — ' + status(selected) : [scope.name, ...sections].join('\n\n');
      const choices = selected && selection?.kind === 'internal'
        ? selection.choices.map(c => ({ label: ctx.t(c.labelKey), query: selected.key + ' ' + c.id }))
        : visible.filter(o => !o.unavailable).map(o => ({ label: label(o), query: o.key }));
      if (!selected && page > 0) choices.push({ label: ctx.t('core.subscriptions.previous'), query: 'page ' + (page - 1) });
      if (!selected && (page + 1) * 6 < offers.length) choices.push({ label: ctx.t('core.subscriptions.next'), query: 'page ' + (page + 1) });
      if (!present || !choices.length) return reply([question, ...choices.map(c => '/subscriptions ' + c.query)].join('\n'));
      await present({ namespace: 'subscriptions', message: ctx.message, actor: ctx.actor!, t: ctx.t, privateManagedTargetId: scope.id, page: { question, choices } });
      return { handled: true, response: { kind: 'none' } };
    } catch {
      return reply(ctx.t('core.subscriptions.unavailable'));
    }
  });
}

function offerStatus(ctx: CommandContext, offer: MemberOffer): string {
  if (offer.unavailable) return ctx.t('core.subscriptions.unavailable');
  if (offer.declaration.kind === 'external') {
    return ctx.t(offer.state?.choice === 'on' ? 'core.subscriptions.feedOn' : offer.state?.choice === 'off' ? 'core.subscriptions.feedOff' : 'core.subscriptions.externalStatus');
  }
  const choice = offer.declaration.choices.find(c => c.id === offer.state?.choice);
  return ctx.t(choice?.labelKey ?? 'core.subscriptions.unavailable');
}
