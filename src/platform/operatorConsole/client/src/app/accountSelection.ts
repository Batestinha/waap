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
    for (const key of ['chatId', 'profileId', 'groupId', 'communityId', 'cursor', 'messageSnapshot', 'mediaCursor', 'mediaSnapshot', 'focusMessage', 'messageId', 'panel', 'person', 'forAccount', 'toolProfile', 'target', 'targetId', 'targetSearch', 'unitId', 'unit', 'inbox', 'filter', 'query', 'info', 'as', 'exclusive', 'botId', 'crewId', 'party', 'owners', 'nativePanel']) next.delete(key);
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

/** The context selector's rows: crews with their members nested, solo bots as one-member crews (USER 12-11). */
export interface ContextMember {
  account: WhatsAppAccountGroup;
  bindingId: string;
  name: string;
  standing: 'employer' | 'worker' | 'solo';
  running: boolean;
}
export interface ContextCrew {
  /** crewId, or the solo bot's binding. */
  key: string;
  name: string;
  solo: boolean;
  employerBindingId: string;
  members: ContextMember[];
}
export interface ContextBot {
  runtimeBindingId: string;
  label: string;
  whatsAppAccountDisplayName: string | null;
  running: boolean;
  crew?: { role: 'employer' | 'worker'; crewId: string; employerBindingId: string; name?: string } | undefined;
}

export function crewFaces(crew: ContextCrew) {
  return crew.members.map(m => ({ name: m.name, src: m.account.profilePictureUrl }));
}

export function contextCrews(accounts: WhatsAppAccountGroup[], bots: readonly ContextBot[]): { crews: ContextCrew[]; notRunning: WhatsAppAccountGroup[] } {
  const crews = new Map<string, ContextCrew>();
  const notRunning: WhatsAppAccountGroup[] = [];
  for (const account of accounts) {
    const bot = bots.find(candidate => account.runtimes.some(runtime => runtime.runtimeBindingId === candidate.runtimeBindingId));
    if (!bot) { notRunning.push(account); continue; }
    const key = bot.crew?.crewId ?? bot.runtimeBindingId;
    const crew = crews.get(key) ?? { key, name: bot.crew?.name ?? '', solo: !bot.crew, employerBindingId: bot.crew?.employerBindingId ?? bot.runtimeBindingId, members: [] };
    crew.members.push({ account, bindingId: bot.runtimeBindingId, name: bot.whatsAppAccountDisplayName ?? account.displayLabel ?? bot.label,
      standing: bot.crew ? bot.crew.role : 'solo', running: bot.running });
    crews.set(key, crew);
  }
  for (const crew of crews.values()) {
    crew.members.sort((a, b) => Number(b.standing === 'employer') - Number(a.standing === 'employer') || a.name.localeCompare(b.name));
    crew.name ||= crewDisplayName(crew.members.map(member => member.name));
  }
  return { crews: [...crews.values()].sort((a, b) => a.name.localeCompare(b.name)), notRunning };
}

/**
 * A crew page works as the crew's employer: going from one bot to its crew keeps that bot's crew, and going from a crew
 * back to one bot lands on the employer (USER 12-11).
 */
export function crewAnchor(bots: readonly ContextBot[], bindingId: string): string {
  const bot = bots.find(candidate => candidate.runtimeBindingId === bindingId);
  return bot?.crew?.employerBindingId ?? bindingId;
}

/** A crew is named by its members, employer first; past three, the employer and a count ("Ria + 5 others"). */
export function crewDisplayName(names: string[]): string {
  return names.length > 3 ? `${names[0]} + ${names.length - 1} others` : names.join(' + ');
}
