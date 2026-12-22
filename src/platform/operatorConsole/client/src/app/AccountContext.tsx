import { api } from '../api/client';
import { useCallback, useRef } from 'react';
const choicesPath='/api/v1/operator-console/choices';
export function useOperatorChoices(){ return useContext(AccountContext); }
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { NativeUiPlace, LauncherState, OperatorConsolePageDescriptor, RuntimeContextSelection } from '../types';
import type { AsyncState } from '../components/AsyncState';
import { useOptionalPageData } from './hooks';
import { accountNavigationParams, resolveAccountSelection } from './accountSelection';
import { selectAccountRuntime, whatsAppAccountGroups, type WhatsAppAccountGroup } from '../pages/sessions/accountModel';

const STORAGE_KEY = 'operator-console.selectedAccountId';
interface AccountContextValue {
  remotePlace: { current: NativeUiPlace | undefined };
  choices:Record<string,string>;
  remember:(key:string,value:string)=>void;
  chatSender:string;
  setChatSender:(id:string)=>void;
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
  const remotePlace = useRef<NativeUiPlace | undefined>(undefined);
  const [choices,setChoices]=useState<Record<string,string>>({});
  const [chatSender,setChatSender]=useState('');
  const pending=useRef(Promise.resolve());
  const remember=useCallback((key:string,value:string)=>{
    setChoices(old=>({...old,[key]:value}));
    pending.current=pending.current.then(async()=>{await api(choicesPath,{method:'PUT',bodyJson:{key,value}});})
      .catch(()=>console.warn('Could not sync operator preference'));
  },[]);
  useEffect(()=>{
    let active=true;
    const load=async()=>{
      await pending.current;
      const snapshot=pending.current;
      const data=await api<Record<string,string>>(choicesPath).catch(()=>null);
      if(active && snapshot===pending.current && data) setChoices(data);
    };
    void load();
    window.addEventListener('focus',load);
    return ()=>{active=false; window.removeEventListener('focus',load);};
  },[]);
  // Suggestions seed a page once. Changes from another tab or the floating
  // viewer must never retarget the mounted page.
  const page = props.pages.find(item => item.path === location.pathname);
  const local = useRef({ path: '', binding: '' });
  const explicit = params.has('account') || params.has('session') || params.has('runtimeBindingId');
  if (local.current.path !== location.pathname || explicit) {
    local.current = { path: location.pathname, binding: params.get('runtimeBindingId') ?? '' };
  }
  if (!explicit && !local.current.binding && page?.contextPicker && accounts.length) {
    const bots = props.runtimeContext.state?.bots ?? [];
    const anchor = bots.find(b => b.runtimeBindingId === choices.crew);
    const key = anchor?.crew?.crewId ?? anchor?.runtimeBindingId;
    const last = bots.find(b => b.runtimeBindingId === choices['bot/' + key] && (b.crew?.crewId ?? b.runtimeBindingId) === key);
    local.current.binding = (page.contextPicker === 'account' ? last?.runtimeBindingId : '') ||
      anchor?.runtimeBindingId || props.runtimeContext.selectedRuntimeBindingId;
  }
  const preferred = accounts.find(a => a.runtimes.some(r => r.runtimeBindingId === local.current.binding));
  const selectedAccount = resolveAccountSelection(accounts, params, preferred?.id ?? rememberedId, props.runtimeContext.selectedRuntimeBindingId);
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
    const binding=selectAccountRuntime(account.runtimes)?.runtimeBindingId;
    const member=props.runtimeContext.state?.bots.find(b=>b.runtimeBindingId===binding);
    if(binding && member && location.pathname !== settingsPage?.path) {
      remember('crew',member.crew?.employerBindingId ?? binding);
      if(extra?.crewOnly!=='yes') remember('bot/'+(member.crew?.crewId ?? binding),binding);
    }
    const next = accountNavigationParams(params, account, selectedAccount?.id !== account.id);
    if (page?.id === 'whatsapp-web' && remotePlace.current) next.set('place', remotePlace.current);
    for (const [key, value] of Object.entries(extra ?? {})) if(key!=="crewOnly") next.set(key, value);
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
  return <AccountContext.Provider value={{ remotePlace,choices,remember,chatSender,setChatSender,state, accounts, selectedAccount, settingsPage, runtimeContext, selectAccount, selectLinkSession, refresh }}>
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
