import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { LauncherState, OperatorConsolePageDescriptor, RuntimeContextSelection } from '../types';
import type { AsyncState } from '../components/AsyncState';
import { useOptionalPageData } from './hooks';
import { accountNavigationParams, resolveAccountSelection } from './accountSelection';
import { selectAccountRuntime, whatsAppAccountGroups, type WhatsAppAccountGroup } from '../pages/sessions/accountModel';

const STORAGE_KEY = 'operator-console.selectedAccountId';
interface AccountContextValue {
  state: AsyncState<LauncherState>;
  accounts: WhatsAppAccountGroup[];
  selectedAccount: WhatsAppAccountGroup | null;
  settingsPage: OperatorConsolePageDescriptor | undefined;
  runtimeContext: RuntimeContextSelection;
  selectAccount: (account: WhatsAppAccountGroup, settings?: boolean, extra?: Record<string, string>) => void;
  selectLinkSession: (sessionId: string, device?: 'bot' | 'web') => void;
  refresh: () => void;
}
const AccountContext = createContext<AccountContextValue | null>(null);

export function AccountContextProvider(props: {
  pages: OperatorConsolePageDescriptor[];
  runtimeContext: RuntimeContextSelection;
  refreshKey: number;
  onAuthLost: () => void;
  children: (runtimeContext: RuntimeContextSelection) => ReactNode;
}) {
  const settingsPage = props.pages.find(page => page.accountNavigation);
  const state = useOptionalPageData<LauncherState>(settingsPage?.apiPath ?? null, props.refreshKey, props.onAuthLost);
  const accounts = useMemo(() => state.data ? whatsAppAccountGroups(state.data.accounts ?? [], state.data.runtimes, state.data.sessions ?? []) : [], [state.data]);
  const location = useLocation();
  const navigate = useNavigate();
  const [rememberedId, setRememberedId] = useState(() => { try { return localStorage.getItem(STORAGE_KEY) ?? ''; } catch { return ''; } });
  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const selectedAccount = resolveAccountSelection(accounts, params, rememberedId, props.runtimeContext.selectedRuntimeBindingId);
  const selectedRuntimeBindingId = settingsPage
    ? (selectedAccount ? selectAccountRuntime(selectedAccount.runtimes)?.runtimeBindingId ?? '' : '')
    : props.runtimeContext.selectedRuntimeBindingId;

  useEffect(() => {
    if (!state.data) return;
    if (selectedAccount) {
      setRememberedId(selectedAccount.id);
      try { localStorage.setItem(STORAGE_KEY, selectedAccount.id); } catch { /* Private browsing may disable storage. */ }
    }
    if (props.runtimeContext.selectedRuntimeBindingId !== selectedRuntimeBindingId) props.runtimeContext.setSelectedRuntimeBindingId(selectedRuntimeBindingId);
  }, [state.data, selectedAccount?.id, selectedRuntimeBindingId, props.runtimeContext.selectedRuntimeBindingId, props.runtimeContext.setSelectedRuntimeBindingId]);

  // Account URLs take precedence over a stale runtime query. Canonicalize them
  // before a runtime-specific page can act on the previous account.
  useEffect(() => {
    if (!selectedAccount || !params.has('account') || (params.get('runtimeBindingId') ?? '') === selectedRuntimeBindingId) return;
    const next = accountNavigationParams(params, selectedAccount, Boolean(params.get('runtimeBindingId')));
    navigate({ pathname: location.pathname, search: next.toString() }, { replace: true });
  }, [selectedAccount?.id, selectedRuntimeBindingId, params, location.pathname, navigate]);

  const refresh = () => { state.reload(); void props.runtimeContext.reload(); };
  const runtimeContext: RuntimeContextSelection = {
    ...props.runtimeContext,
    selectedRuntimeBindingId,
    loading: !state.data && state.loading,
    reload: async () => { state.reload(); await props.runtimeContext.reload(); }
  };
  const selectAccount = (account: WhatsAppAccountGroup, settings = false, extra?: Record<string, string>) => {
    const next = accountNavigationParams(params, account, selectedAccount?.id !== account.id);
    for (const [key, value] of Object.entries(extra ?? {})) next.set(key, value);
    const needsSetup = account.runtimeCount === 0;
    const pathname = (settings || needsSetup) && settingsPage ? settingsPage.path : location.pathname;
    if (needsSetup) next.set('tab', 'linked');
    setRememberedId(account.id);
    props.runtimeContext.setSelectedRuntimeBindingId(selectAccountRuntime(account.runtimes)?.runtimeBindingId ?? '');
    navigate({ pathname, search: next.toString() });
  };
  const selectLinkSession = (sessionId: string, device: 'bot' | 'web' = 'bot') => {
    refresh();
    const next = new URLSearchParams({ session: sessionId, tab: 'linked', device });
    navigate({ pathname: settingsPage?.path ?? location.pathname, search: next.toString() });
  };
  return <AccountContext.Provider value={{ state, accounts, selectedAccount, settingsPage, runtimeContext, selectAccount, selectLinkSession, refresh }}>
    {props.children(runtimeContext)}
  </AccountContext.Provider>;
}

export function useAccountContext(): AccountContextValue {
  const context = useContext(AccountContext);
  if (!context) throw new Error('Account context is unavailable.');
  return context;
}

/** Standalone Remote viewers have a session but no console account directory. */
export function useOptionalAccountDirectory() {
  return useContext(AccountContext)?.accounts;
}
