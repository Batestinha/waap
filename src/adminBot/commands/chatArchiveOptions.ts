import type { CommandContext, CommandResult } from '../router/commandRouter';

export interface ArchiveOptions {
  memberScopes(identityId: string, groupWid?: string): Promise<Array<{ id: string; name: string; sourceScopeIds?: string[] }>>;
  preference(scopeId: string, identityId: string, value?: boolean): Promise<boolean>;
  canSend(identityId: string, scopeId?: string): Promise<boolean>;
  canGet?(identityId: string, scopeId: string): Promise<boolean>;
  send(scopeId: string, chatId: string, recipientWid: string, requestId: string): Promise<boolean>;
  webChats(identityId: string, scopes: Array<{ scopeId: string; chatIds: string[] }>): Promise<Record<string, string[]>>;
  webLink(scopeId: string, chatId: string, actorWid: string, identityId: string, purpose: 'menu' | 'notice'): Promise<string | undefined>;
}

export async function archiveDeliveryCommand(ctx: CommandContext, options: ArchiveOptions): Promise<CommandResult> {
  const actor = ctx.actor;
  const words = ctx.command.rawArgs.trim().split(/\s+/u).slice(1);
  if (!actor || words.length > 1 || (words.length && !['on', 'off'].includes(words[0]!))) {
    return { handled: true, text: ctx.t('core.archive.deliveryUsage'), messageSlot: { key: 'core.archive.deliveryUsage' } };
  }
  const id = actor.identityAddress.identityId;
  const groupWid = ctx.message.context === 'group' ? ctx.message.chatId : undefined;
  const scopes = await options.memberScopes(id, groupWid);
  const current = ctx.privateManagedTargetId ?? (groupWid && scopes.some(scope => scope.id === ctx.scopeId) ? ctx.scopeId : undefined);
  const privateText = (text: string): CommandResult => ({ handled: true, response: { kind: 'text', text,
    chatId: actor.identityAddress.deliveryChatId, disablePrivateDeliveryFallback: true } });
  const selected = current ? scopes.find(scope => scope.id === current) : scopes.length === 1 ? scopes[0] : undefined;
  if (!selected) {
    if (!current && scopes.length > 1) return {
      handled: true, privateManagedTargetSelection: {
        question: ctx.t('core.archive.flow.scopePrompt'),
        choices: scopes.map(scope => ({ id: scope.id, scopeId: scope.id, label: scope.name }))
      }
    };
    return privateText(ctx.t('core.archive.deliveryUnavailable'));
  }
  const enabled = await options.preference(selected.id, id, words.length ? words[0] === 'on' : undefined);
  const text = ctx.t(enabled ? 'core.archive.deliveryOn' : 'core.archive.deliveryOff', { scope: selected.name });
  return privateText(text);
}
