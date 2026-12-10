import type { AccountRuntimeState, WhatsAppAccountSummary, WhatsAppSessionSummary, WhatsAppProviderLinkSummary } from '../../types';
import { whatsAppAccountOperationalState } from './whatsAppAccountState';

export interface WhatsAppAccountGroup {
  id: string;
  displayLabel: string;
  whatsAppAccountId: string | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppAccountPhoneNumber: string | null;
  whatsAppAccountFormattedPhoneNumber: string | null;
  appType?: string | undefined;
  profilePictureUrl?: string | null;
  providerLinks: WhatsAppProviderLinkSummary[];
  viewerLink?: WhatsAppAccountSummary['viewerLink'];
  whatsAppSessionId: string;
  whatsAppSessionDisplayName: string | null;
  wid: string | null;
  state: string | null;
  /** WhatsApp logged the selected session's linked device out; only linking the phone again reconnects it. */
  loggedOut?: boolean | undefined;
  lastReadyAt: string | null;
  sessionCount: number;
  runtimeCount: number;
  runningRuntimes: number;
  enabledRuntimes: number;
  sessions: WhatsAppSessionSummary[];
  runtimes: AccountRuntimeState[];
}

export function whatsAppAccountGroups(
  accounts: WhatsAppAccountSummary[],
  runtimes: AccountRuntimeState[],
  sessions: WhatsAppSessionSummary[]
): WhatsAppAccountGroup[] {
  const sessionsByAccountId = new Map<string, WhatsAppSessionSummary[]>();
  for (const session of sessions) {
    if (!session.whatsAppAccountId) {
      continue;
    }
    sessionsByAccountId.set(session.whatsAppAccountId, [
      ...(sessionsByAccountId.get(session.whatsAppAccountId) ?? []),
      session
    ]);
  }
  const linked = accounts
    .filter((account) => visibleWhatsAppAccount(account) ||
      runtimes.some(runtime => runtime.whatsAppAccountId === account.whatsAppAccountId) ||
      account.providerLinks.some(link => link.status === 'LINKING') ||
      sessions.some(session => (session.whatsAppAccountId === account.whatsAppAccountId || account.sessionIds.includes(session.whatsAppSessionId)) && sessionIsActiveLinkState(session.whatsAppSessionState)))
    .map((account) => {
      const accountRuntimes = runtimes.filter((runtime) => runtime.whatsAppAccountId === account.whatsAppAccountId);
      const accountSessions = uniqueSessionSummaries([
        ...(sessionsByAccountId.get(account.whatsAppAccountId) ?? []),
        ...sessions.filter((session) => account.sessionIds.includes(session.whatsAppSessionId))
      ]);
      const activeSession = selectActiveLinkSession(accountSessions);
      const runtime = selectAccountRuntime(accountRuntimes);
      const selectedSession = activeSession ?? (runtime
        ? sessionSummaryForRuntime(runtime)
        : selectAccountSession(accountSessions));
      return {
        id: account.whatsAppAccountId,
        displayLabel: accountDisplayLabel(account.displayName, account.formattedPhoneNumber, account.wid, account.whatsAppAccountId),
        whatsAppAccountId: account.whatsAppAccountId,
        whatsAppAccountDisplayName: account.displayName,
        whatsAppAccountWid: account.wid,
        whatsAppAccountPhoneNumber: account.phoneNumber,
        whatsAppAccountFormattedPhoneNumber: account.formattedPhoneNumber,
        appType:account.appType,
        profilePictureUrl: account.profilePictureUrl ?? null,
        providerLinks: account.providerLinks,
        viewerLink: account.viewerLink,
        whatsAppSessionId: selectedSession?.whatsAppSessionId ?? account.sessionIds[0] ?? account.whatsAppAccountId,
        whatsAppSessionDisplayName: selectedSession?.whatsAppSessionDisplayName ?? account.displayName,
        wid: selectedSession?.whatsAppSessionWid ?? account.wid,
        state: selectedSession?.whatsAppSessionState ?? null,
        loggedOut: Boolean(selectedSession?.whatsAppSessionLoggedOut),
        lastReadyAt: latestTimestamp(
          latestTimestamp(account.lastReadyAt, latestSessionReadyAt(accountSessions)),
          latestRuntimeReadyAt(accountRuntimes)
        ),
        sessionCount: uniqueStrings([...account.sessionIds, ...accountSessions.map((session) => session.whatsAppSessionId)]).length,
        runtimeCount: accountRuntimes.length,
        runningRuntimes: accountRuntimes.filter((candidate) => candidate.bot.running).length,
        enabledRuntimes: accountRuntimes.length,
        sessions: accountSessions,
        runtimes: accountRuntimes
      };
    })
    .sort((left, right) => left.displayLabel.localeCompare(right.displayLabel) || left.id.localeCompare(right.id));
  const ownedSessions = new Set(linked.flatMap(account => account.sessions.map(session => session.whatsAppSessionId)));
  const pending = sessions.filter(session => !session.whatsAppAccountId && !ownedSessions.has(session.whatsAppSessionId) && sessionIsActiveLinkState(session.whatsAppSessionState))
    .map((session): WhatsAppAccountGroup => ({
      id: `session:${session.whatsAppSessionId}`,
      displayLabel: readableAccountDisplayName(session.whatsAppSessionDisplayName, [session.whatsAppSessionId]) || 'New account',
      whatsAppAccountId: null, whatsAppAccountDisplayName: null, whatsAppAccountWid: null,
      whatsAppAccountPhoneNumber: null, whatsAppAccountFormattedPhoneNumber: null, profilePictureUrl: null,
      providerLinks: [], whatsAppSessionId: session.whatsAppSessionId,
      whatsAppSessionDisplayName: session.whatsAppSessionDisplayName, wid: session.whatsAppSessionWid,
      state: session.whatsAppSessionState, lastReadyAt: session.whatsAppSessionLastReadyAt,
      sessionCount: 1, runtimeCount: 0, runningRuntimes: 0, enabledRuntimes: 0, sessions: [session], runtimes: []
    }));
  return [...linked, ...pending];
}

export function visibleWhatsAppAccount(account: WhatsAppAccountSummary): boolean {
  return Boolean(account.phoneNumber?.trim() || account.formattedPhoneNumber?.trim() || account.wid?.trim());
}

export function selectAccountRuntime(runtimes: AccountRuntimeState[]): AccountRuntimeState | null {
  return [...runtimes].sort((left, right) =>
    Number(right.bot.running) - Number(left.bot.running) ||
    compareNullableTimestamp(right.whatsAppSessionLastReadyAt, left.whatsAppSessionLastReadyAt) ||
    left.whatsAppSessionId.localeCompare(right.whatsAppSessionId)
  )[0] ?? null;
}

export function selectActiveLinkSession(sessions: WhatsAppSessionSummary[]): WhatsAppSessionSummary | null {
  return [...sessions].filter((session) => sessionIsActiveLinkState(session.whatsAppSessionState)).sort((left, right) =>
    compareNullableTimestamp(right.whatsAppSessionLastReadyAt, left.whatsAppSessionLastReadyAt) ||
    left.whatsAppSessionId.localeCompare(right.whatsAppSessionId)
  )[0] ?? null;
}

export function selectAccountSession(sessions: WhatsAppSessionSummary[]): WhatsAppSessionSummary | null {
  return [...sessions].sort((left, right) =>
    sessionStatePriority(right.whatsAppSessionState) - sessionStatePriority(left.whatsAppSessionState) ||
    compareNullableTimestamp(right.whatsAppSessionLastReadyAt, left.whatsAppSessionLastReadyAt) ||
    left.whatsAppSessionId.localeCompare(right.whatsAppSessionId)
  )[0] ?? null;
}

export function sessionStatePriority(state: string | null): number {
  if (state === 'READY') return 4;
  if (state === 'PAIRING_CODE_WAITING' || state === 'QR_WAITING' || state === 'STARTING') return 3;
  if (state === 'DISCONNECTED') return 2;
  if (state === 'UNLINKED') return 1;
  return 0;
}

export function sessionIsActiveLinkState(state: string | null): boolean {
  return state === 'STARTING' ||
    state === 'QR_WAITING' ||
    state === 'PAIRING_CODE_WAITING' ||
    state === 'UNLINKING';
}

export function sessionSummaryForRuntime(runtime: AccountRuntimeState): WhatsAppSessionSummary {
  return {
    whatsAppSessionId: runtime.whatsAppSessionId,
    whatsAppAccountId: runtime.whatsAppAccountId,
    whatsAppAccountDisplayName: runtime.whatsAppAccountDisplayName,
    whatsAppAccountWid: runtime.whatsAppAccountWid,
    whatsAppAccountPhoneNumber: runtime.whatsAppAccountPhoneNumber,
    whatsAppAccountFormattedPhoneNumber: runtime.whatsAppAccountFormattedPhoneNumber,
    whatsAppSessionRole: runtime.whatsAppSessionRole,
    whatsAppSessionDisplayName: runtime.whatsAppSessionDisplayName,
    whatsAppSessionWid: runtime.whatsAppSessionWid,
    whatsAppSessionState: runtime.whatsAppSessionState,
    whatsAppSessionLastReadyAt: runtime.whatsAppSessionLastReadyAt,
    whatsAppSessionLoggedOut: runtime.whatsAppSessionLoggedOut
  };
}

export function uniqueSessionSummaries(sessions: WhatsAppSessionSummary[]): WhatsAppSessionSummary[] {
  const byId = new Map<string, WhatsAppSessionSummary>();
  for (const session of sessions) {
    byId.set(session.whatsAppSessionId, session);
  }
  return [...byId.values()];
}

export function latestSessionReadyAt(sessions: WhatsAppSessionSummary[]): string | null {
  return sessions.reduce((latest, session) => latestTimestamp(latest, session.whatsAppSessionLastReadyAt), null as string | null);
}

export function latestRuntimeReadyAt(runtimes: AccountRuntimeState[]): string | null {
  return runtimes.reduce((latest, runtime) => latestTimestamp(latest, runtime.whatsAppSessionLastReadyAt), null as string | null);
}

export function compareNullableTimestamp(left: string | null, right: string | null): number {
  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;
  return left.localeCompare(right);
}

export function accountSubtitle(account: WhatsAppAccountGroup): string {
  return [
    accountReadiness(account).shortLabel,
    account.whatsAppAccountFormattedPhoneNumber ?? account.whatsAppAccountPhoneNumber,
    account.whatsAppAccountWid
  ].filter(Boolean).join(' / ');
}

export function runtimeSummary(account: WhatsAppAccountGroup): string {
  const operationalState = whatsAppAccountOperationalState({
    sessionState: account.state,
    runtimeCount: account.runtimeCount,
    runningRuntimeCount: account.runningRuntimes
  });
  if (operationalState === 'runtime_missing') {
    return 'Not configured';
  }
  if (operationalState === 'runtime_stopped') {
    return account.runtimeCount === 1
      ? '1 configured runtime, bot stopped'
      : `${account.runtimeCount} configured runtimes, bots stopped`;
  }
  if (operationalState === 'ready') {
    return account.runningRuntimes === 1 ? '1 ready runtime' : `${account.runningRuntimes} ready runtimes`;
  }
  return account.runningRuntimes === 1
    ? '1 running runtime, WhatsApp not ready'
    : `${account.runningRuntimes} running runtimes, WhatsApp not ready`;
}

export function accountSearchText(account: WhatsAppAccountGroup): string {
  return [
    account.displayLabel,
    account.whatsAppAccountFormattedPhoneNumber,
    account.whatsAppAccountPhoneNumber,
    account.whatsAppAccountWid,
    account.whatsAppAccountId,
    account.whatsAppSessionId
  ].filter(Boolean).join(' ');
}

export function accountWhatsappReady(account: WhatsAppAccountGroup): boolean {
  return whatsAppAccountOperationalState({
    sessionState: account.state,
    runtimeCount: account.runtimeCount,
    runningRuntimeCount: account.runningRuntimes
  }) === 'ready';
}

export function accountHasPriorLinkedIdentity(account: WhatsAppAccountGroup): boolean {
  return Boolean(
    account.whatsAppAccountWid?.trim() ||
    account.wid?.trim()
  );
}

export function accountReadiness(account: WhatsAppAccountGroup, lastError?: string | null | undefined): {
  ready: boolean;
  shortLabel: string;
  message: string;
  description: string;
} {
  const operationalState = whatsAppAccountOperationalState({
    sessionState: account.state,
    runtimeCount: account.runtimeCount,
    runningRuntimeCount: account.runningRuntimes
  });
  if (operationalState === 'ready') {
    return {
      ready: true,
      shortLabel: 'WhatsApp ready',
      message: 'WhatsApp is ready.',
      description: 'The account bot runtime is healthy and the selected WhatsApp session is ready.'
    };
  }
  const sessionState = account.state ? account.state.toLowerCase().replaceAll('_', ' ') : 'unknown';
  if (account.loggedOut) {
    return {
      ready: false,
      shortLabel: 'Logged out',
      message: 'WhatsApp logged this account\'s linked device out.',
      description: `Selected session ${account.whatsAppSessionId} can't reconnect: restarting the bot won't help. Link the primary device again.${lastError ? ` Last error: ${lastError}` : ''}`
    };
  }
  if (operationalState === 'runtime_missing') {
    return {
      ready: false,
      shortLabel: 'Bot not configured',
      message: 'No bot is configured for this account.',
      description: `No bot runtime can bring selected session ${account.whatsAppSessionId} online.`
    };
  }
  if (operationalState === 'runtime_stopped') {
    return {
      ready: false,
      shortLabel: 'Bot stopped',
      message: 'The bot is stopped for this account.',
      description: `Selected session ${account.whatsAppSessionId} is ${sessionState}. Start the configured bot to bring WhatsApp online.`
    };
  }
  const errorText = lastError ? ` Last error: ${lastError}` : '';
  return {
    ready: false,
    shortLabel: account.state === 'DISCONNECTED' ? 'WhatsApp disconnected' : 'WhatsApp not ready',
    message: 'WhatsApp is not ready for this account.',
    description: `Selected session ${account.whatsAppSessionId} is ${sessionState}. ${runtimeSummary(account)}.${errorText}`
  };
}

/** The account rail's one-word connection state. A logged-out device is not "Linked", even with a saved WhatsApp ID. */
export function accountConnectionLabel(input: { activeLink: boolean; needsLink: boolean; loggedOut: boolean; connected: boolean }):
  'Linking' | 'Not linked' | 'Logged out' | 'Connected' | 'Linked' {
  if (input.activeLink) return 'Linking';
  if (input.needsLink) return 'Not linked';
  if (input.loggedOut) return 'Logged out';
  return input.connected ? 'Connected' : 'Linked';
}

export function linkedConnectionDescription(account: WhatsAppAccountGroup, linkingActive: boolean): string {
  if (linkingActive) {
    return 'Linking is in progress. Finish or cancel it before starting the bot.';
  }
  const operationalState = whatsAppAccountOperationalState({
    sessionState: account.state,
    runtimeCount: account.runtimeCount,
    runningRuntimeCount: account.runningRuntimes
  });
  if (operationalState === 'runtime_missing') {
    return 'No bot runtime is configured for this linked account.';
  }
  if (operationalState === 'runtime_stopped') {
    return 'The bot runtime is stopped. Start the bot to bring WhatsApp online.';
  }
  return 'The bot is running, but WhatsApp is not ready. Restart the bot to retry the connection.';
}

export function accountDisplayLabel(
  displayName: string | null | undefined,
  formattedPhoneNumber: string | null | undefined,
  wid: string | null | undefined,
  fallback: string
): string {
  return readableAccountDisplayName(displayName, [formattedPhoneNumber, wid, fallback])
    || formattedPhoneNumber?.trim()
    || wid?.trim()
    || fallback;
}

export function readableAccountDisplayName(value: string | null | undefined, placeholders: Array<string | null | undefined>): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  const normalizedValues = normalizeLabelPlaceholderCandidates(trimmed);
  if (/^wa-(?:link|session)-[a-z0-9-]+$/i.test(trimmed)) {
    return null;
  }
  for (const placeholder of placeholders) {
    const candidate = placeholder?.trim();
    if (candidate && normalizedValues.some((valueCandidate) => normalizeLabelPlaceholderCandidates(candidate).includes(valueCandidate))) {
      return null;
    }
  }
  return trimmed;
}

export function normalizeLabelPlaceholderCandidates(value: string): string[] {
  const normalized = value.trim().toLowerCase().replace(/[^\da-z@.]/gi, '');
  const values = [normalized];
  const [localPart, server] = normalized.split('@', 2);
  if (server && localPart && /^\d{7,15}$/.test(localPart)) {
    values.push(localPart);
  }
  return [...new Set(values.filter(Boolean))];
}

export function latestTimestamp(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return right > left ? right : left;
}


function uniqueStrings(values: readonly string[]): string[] { return [...new Set(values.filter(Boolean))]; }
