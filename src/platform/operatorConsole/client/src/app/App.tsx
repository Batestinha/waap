import { ChatNotifications } from '../pages/notifications/ChatNotifications';
import { ChatNotificationOwner } from '../pages/notifications/chatNotifications';
import { ActionIcon } from '../components/ActionIcon';
import { clearPageReads } from './pageReadCache';
import { AccountContextProvider } from './AccountContext';
import { sessionDrafts } from './sessionDrafts';
import { AUTH_INVALID_EVENT, SIGNED_OUT_EVENT, resetLoginAttempt, setAuthProductLabel } from "../api/browser-auth";
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Application, AdwaitaBanner, Button, Result, AppearanceProvider, LoadingIndicator, type AppearanceSync } from '#ui';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor, OperatorConsoleSession, RuntimeContextSelection, RuntimeContextState } from '../types';
import { ApiError, api, errorMessage, onFrontendStale } from '../api/client';
import { logoutOperator } from '../api/authProvider';
import { OperatorLayout } from '../layout/OperatorLayout';
import { LoginPage } from '../pages/LoginPage';
import { WhatsAppWebOverlayProvider } from '../pages/whatsappWeb/WhatsAppWebOverlay';
import { pageIdForPath, routeForPage } from './paths';
import { PageRouter } from './routes';
import { OperatorEditActivityProvider, useOperatorEditActivity } from './editActivity';

const RUNTIME_SELECTION_STORAGE_KEY = 'operator-console.selectedRuntimeBindingId';

const FRONTEND_STALE_CHECK_INTERVAL_MS = 60000;

const appearancePath = '/api/v1/operator-console/appearance';
const syncAppearance: Omit<AppearanceSync, 'owner'> = {
  load: signal => api(appearancePath, { signal }),
  patch: (profile, fields, signal) => api(`${appearancePath}/${profile}`, { method: 'PATCH', bodyJson: fields, signal })
};

export function App(): ReactElement {
  useEffect(() => {
    const scope = new URL('/whatsapp-web-alerts/', window.location.origin).href;
    void navigator.serviceWorker?.getRegistration(scope).then(registration => {
      if (registration?.scope === scope) return registration.unregister();
      return undefined;
    }).catch(() => undefined);
  }, []);
  const [appearanceOwner, setAppearanceOwner] = useState<string | null>();
  return (
    <AppearanceProvider app="wabp-console" sync={{ ...syncAppearance, owner: appearanceOwner }}>
        <Application>
          <OperatorEditActivityProvider>
            <BrowserRouter>
              <OperatorConsoleApp onAppearanceOwner={setAppearanceOwner} />
            </BrowserRouter>
          </OperatorEditActivityProvider>
        </Application>
    </AppearanceProvider>
  );
}

function OperatorConsoleApp({ onAppearanceOwner }: { onAppearanceOwner: (owner: string | null | undefined) => void }): ReactElement {
  const authEpoch = useRef(0);
  const principalKey = useRef('');
  const lastManifest = useRef<OperatorConsoleManifest | null>(null);
  const signedOutRef = useRef(false);
  const [signedOut, setSignedOut] = useState(false);
  const [manifest, setManifest] = useState<OperatorConsoleManifest | null>(null);
  const [session, setSession] = useState<OperatorConsoleSession | null>(null);
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  useEffect(() => {
    if (authenticated === false) onAppearanceOwner(null);
    if (authenticated === true && session) onAppearanceOwner(`${session.provider}:${session.operatorId}`);
  }, [authenticated, onAppearanceOwner, session]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [bootstrapError, setBootstrapError] = useState('');
  const [runtimeContext, setRuntimeContext] = useState<RuntimeContextState | null>(null);
  const [runtimeContextLoading, setRuntimeContextLoading] = useState(false);
  const [selectedRuntimeBindingId, setSelectedRuntimeBindingIdState] = useState<string>(() => readSelectedRuntimeBindingId());
  const location = useLocation();
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const { isActive: isOperatorEditingActive } = useOperatorEditActivity();

  const applyRuntimeContext = useCallback((nextContext: RuntimeContextState) => {
    setRuntimeContext(nextContext);
    setSelectedRuntimeBindingIdState((current) => reconcileRuntimeSelection(current, nextContext));
  }, []);

  const setSelectedRuntimeBindingId = useCallback((runtimeBindingId: string) => {
    setSelectedRuntimeBindingIdState(runtimeBindingId.trim());
  }, []);

  useEffect(() => {if(authenticated === false){sessionDrafts.clear();clearPageReads();principalKey.current = '';}},[authenticated]);
  const onAuthLost = useCallback(() => setAuthenticated(false), []);

  const reloadRuntimeContext = useCallback(async (background = false) => {
    if (authenticated !== true) {
      return;
    }
    if (!background) setRuntimeContextLoading(true);
    try {
      applyRuntimeContext(await api<RuntimeContextState>('/api/v1/runtime-context'));
    } catch (error) {
      setBootstrapError(errorMessage(error));
    } finally {
      if (!background) setRuntimeContextLoading(false);
    }
  }, [authenticated, applyRuntimeContext]);

  const reloadBootstrap = useCallback((authorizationOnly = false) => {
    if (signedOutRef.current) return;
    const epoch = ++authEpoch.current;
    setBootstrapError('');
    void (async () => {
      try {
        const [nextManifest, nextSession] = await Promise.all([
          authorizationOnly && lastManifest.current ? Promise.resolve(lastManifest.current)
            : api<OperatorConsoleManifest>('/api/v1/operator-console/manifest', { authOptional: true, signal: AbortSignal.timeout(10_000) }),
          api<OperatorConsoleSession>('/api/v1/operator-console/session', { authOptional: true, signal: AbortSignal.timeout(10_000) })
        ]);
        if (epoch !== authEpoch.current) return;
        const identity = JSON.stringify([nextSession.provider, nextSession.operatorId, nextSession.authorizationKind, nextSession.permissions]);
        if (identity !== principalKey.current) {
          sessionDrafts.clear(); clearPageReads(); principalKey.current = identity;
        }
        resetLoginAttempt();
        lastManifest.current = nextManifest;
        setManifest(nextManifest);
        setAuthProductLabel(nextSession.provider === 'topomare-session' ? 'Topo & Maré' : 'WAAP');
        setSession(nextSession);
        setAuthenticated(true);
      } catch (error) {
        if (epoch !== authEpoch.current) return;
        setManifest(null);
        setSession(null);
        if (error instanceof ApiError && error.status === 401) {
          setAuthenticated(false);
          return;
        }
        setBootstrapError(errorMessage(error));
        setAuthenticated(null);
      }
    })();
  }, []);

  useEffect(() => {
    const check = () => reloadBootstrap(true);
    const visible = () => { if (document.visibilityState === 'visible') check(); };
    const signOut = () => {
      signedOutRef.current = true;
      lastManifest.current = null;
      ++authEpoch.current;
      setSignedOut(true);
      setAuthenticated(false);
      setSession(null);
      setManifest(null);
    };
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener(AUTH_INVALID_EVENT, check);
    window.addEventListener(SIGNED_OUT_EVENT, signOut);
    return () => {
      ++authEpoch.current;
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener(AUTH_INVALID_EVENT, check);
      window.removeEventListener(SIGNED_OUT_EVENT, signOut);
    };
  }, [reloadBootstrap]);

  useEffect(() => onFrontendStale(() => setUpdateAvailable(true)), []);

  useEffect(() => {
    const handle = window.setInterval(() => {
      if (document.visibilityState !== 'visible') {
        return;
      }
      void api('/api/v1/health', { authOptional: true }).catch(() => undefined);
    }, FRONTEND_STALE_CHECK_INTERVAL_MS);
    return () => window.clearInterval(handle);
  }, []);

  useEffect(() => {
    reloadBootstrap();
  }, [reloadBootstrap]);

  useEffect(() => {
    if (authenticated === true) {
      // Follow the page's metadata-defined refresh cadence without disabling
      // the account selector during background status updates.
      void reloadRuntimeContext(refreshKey > 0);
      return;
    }
    setRuntimeContext(null);
  }, [authenticated, reloadRuntimeContext, refreshKey]);

  useEffect(() => {
    try { window.localStorage.setItem(RUNTIME_SELECTION_STORAGE_KEY, selectedRuntimeBindingId); } catch { /* Storage may be disabled. */ }
  }, [selectedRuntimeBindingId]);

  useEffect(() => {
    const requested=new URLSearchParams(location.search).get('runtimeBindingId');
    if(requested && runtimeContext?.bots.some(bot => bot.runtimeBindingId === requested))setSelectedRuntimeBindingIdState(requested);
  },[location.search,runtimeContext]);

  const pages = useMemo(() => allPages(manifest), [manifest]);
  const defaultPage = pages.find(page => page.defaultPage) ?? pages[0];
  const activePageId = pageIdForPath(location.pathname, pages) || defaultPage?.id || '';
  const activePage = pages.find((page) => page.id === activePageId);

  useEffect(() => {
    const interval = activePage?.refreshIntervalMs;
    if (!interval || authenticated !== true) {
      return;
    }
    const handle = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || isOperatorEditingActive()) {
        return;
      }
      setRefreshKey((value) => value + 1);
    }, interval);
    return () => window.clearInterval(handle);
  }, [authenticated, activePage, isOperatorEditingActive]);

  if (authenticated === null) {
    return bootstrapError
      ? <Result status="error" title="Unable to load operator console" subTitle={bootstrapError} />
      : <div className="splash"><LoadingIndicator size="large" /></div>;
  }

  if (authenticated === false || location.pathname === '/login') {
    if (authenticated && location.pathname === '/login') {
      return <Navigate to="/" replace />;
    }
    return <LoginPage signedOut={signedOut} />;
  }

  if (!manifest || !session) {
    return bootstrapError
      ? <Result status="error" title="Unable to load operator console" subTitle={bootstrapError} />
      : <div className="splash"><LoadingIndicator size="large" /></div>;
  }

  const runtimeSelection: RuntimeContextSelection = {
    state: runtimeContext,
    loading: runtimeContextLoading,
    selectedRuntimeBindingId,
    setSelectedRuntimeBindingId,
    reload: reloadRuntimeContext,
    replaceState: applyRuntimeContext
  };
  const refreshAll = () => {
    setRefreshKey((value) => value + 1);
  };

  return (
      <AccountContextProvider key={principalKey.current} pages={pages} runtimeContext={runtimeSelection} refreshKey={refreshKey} onAuthLost={onAuthLost}>
        {accountRuntimeSelection => <OperatorLayout
          manifest={manifest}
          pages={pages}
          refresh={refreshAll}
          logout={() => void logoutOperator(setAuthenticated)}
          session={session}
          runtimeContext={accountRuntimeSelection}
        >
          {updateAvailable && <AdwaitaBanner action={<Button icon={<ActionIcon name="refresh" />}
            onClick={() => window.location.reload()}>Refresh</Button>}>Console update available</AdwaitaBanner>}
          <ChatNotificationOwner.Provider value={session.permissions.full ? `${session.provider}:${session.operatorId}` : ''}>
          <ChatNotifications path={pages.find(page => page.renderer === 'conversations')?.path ?? ''} runtimeContext={accountRuntimeSelection} />
          <WhatsAppWebOverlayProvider runtimeContext={accountRuntimeSelection} pages={pages}>
            <Routes>
              <Route path="/" element={<Navigate to={defaultPage ? routeForPage(defaultPage) : '/'} replace />} />
              <Route path="/login" element={<Navigate to={defaultPage ? routeForPage(defaultPage) : '/'} replace />} />
              <Route path="*" element={<PageRouter reloadManifest={reloadBootstrap} canAggregate={session?.permissions.full === true} manifest={manifest} pages={pages} refreshKey={refreshKey} runtimeContext={accountRuntimeSelection} onAuthLost={onAuthLost} />} />
            </Routes>
          </WhatsAppWebOverlayProvider>
          </ChatNotificationOwner.Provider>
        </OperatorLayout>}
      </AccountContextProvider>
  );
}

function allPages(manifest: OperatorConsoleManifest | null): OperatorConsolePageDescriptor[] {
  return (manifest?.modules ?? [])
    .flatMap((module) => module.pages.map((page) => ({ ...page })))
    .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title));
}

function readSelectedRuntimeBindingId(): string {
  try {
    const raw = window.localStorage.getItem(RUNTIME_SELECTION_STORAGE_KEY);
    return raw?.trim() ?? '';
  } catch {
    return '';
  }
}

function reconcileRuntimeSelection(current: string, context: RuntimeContextState): string {
  const validIds = new Set(context.bots.map((bot) => bot.runtimeBindingId));
  const selected = current.trim();
  const onlyBot = context.bots.length === 1 ? context.bots[0] : undefined;
  if (selected && validIds.has(selected)) {
    return selected;
  }
  if (onlyBot) {
    return onlyBot.runtimeBindingId;
  }
  return '';
}
