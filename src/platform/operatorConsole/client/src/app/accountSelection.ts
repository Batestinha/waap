import type { WhatsAppAccountGroup } from '../pages/sessions/accountModel';
import { selectAccountRuntime } from '../pages/sessions/accountModel';

export function resolveAccountSelection(accounts: WhatsAppAccountGroup[], params: URLSearchParams, rememberedId: string, runtimeBindingId: string): WhatsAppAccountGroup | null {
  const sessionId = params.get('session');
  if (sessionId) return accounts.find(account => account.sessions.some(session => session.whatsAppSessionId === sessionId)) ?? null;
  const requestedAccount = params.get('account');
  if (requestedAccount) return accounts.find(account => account.id === requestedAccount) ?? null;
  const requestedRuntime = params.get('runtimeBindingId');
  if (requestedRuntime) return accounts.find(account => account.runtimes.some(runtime => runtime.runtimeBindingId === requestedRuntime)) ?? null;
  return accounts.find(account => account.id === rememberedId)
    ?? accounts.find(account => account.runtimes.some(runtime => runtime.runtimeBindingId === runtimeBindingId))
    ?? accounts[0] ?? null;
}

/** Page-local selections must never cross an account boundary. */
export function accountNavigationParams(current: URLSearchParams, account: WhatsAppAccountGroup, changedAccount: boolean): URLSearchParams {
  const next = new URLSearchParams(current);
  if (changedAccount) {
    for (const key of ['chatId', 'scopeId', 'groupId', 'communityId', 'cursor', 'messageSnapshot', 'mediaCursor', 'mediaSnapshot', 'focusMessage', 'messageId', 'panel', 'person', 'forAccount', 'toolProfile', 'target', 'targetId', 'targetSearch', 'unitId', 'inbox', 'filter', 'query', 'info']) next.delete(key);
  }
  if (account.whatsAppAccountId) {
    next.delete('session');
    next.set('account', account.id);
  } else {
    // Pending links acquire their account ID only after WhatsApp confirms them.
    next.delete('account');
    next.set('session', account.whatsAppSessionId);
  }
  const runtime = selectAccountRuntime(account.runtimes);
  if (runtime) next.set('runtimeBindingId', runtime.runtimeBindingId); else next.delete('runtimeBindingId');
  return next;
}
