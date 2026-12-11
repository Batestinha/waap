import { clearPageReads } from './pageReadCache';
import { AccountContextProvider } from './AccountContext';
import { sessionDrafts } from './sessionDrafts';
import { AUTH_INVALID_EVENT, SIGNED_OUT_EVENT, resetLoginAttempt, setAuthProductLabel } from "../api/browser-auth";
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Refine } from '@refinedev/core';
import routerProvider from '@refinedev/react-router';
import { App as AntApp, Button, ConfigProvider, Result, Spin, theme } from 'antd';
import { RefreshCw } from 'lucide-react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor, OperatorConsoleSession, RuntimeContextSelection, RuntimeContextState } from '../types';
import { ApiError, api, errorMessage, onFrontendStale } from '../api/client';
import { createAccessControlProvider } from '../api/accessControlProvider';
import { createOperatorAuthProvider } from '../api/authProvider';
import { createOperatorDataProvider } from '../api/dataProvider';
import { operatorNotificationProvider } from '../api/notificationProvider';
import { OperatorLayout } from '../layout/OperatorLayout';
import { LoginPage } from '../pages/LoginPage';
import { WhatsAppWebOverlayProvider } from '../pages/whatsappWeb/WhatsAppWebOverlay';
import { resourcesFromManifest } from './resources';
import { pageIdForPath, routeForPage } from './paths';
import { PageRouter } from './routes';
import { OperatorEditActivityProvider, useOperatorEditActivity } from './editActivity';

const RUNTIME_SELECTION_STORAGE_KEY = 'operator-console.selectedRuntimeBindingId';
const FRONTEND_UPDATE_NOTIFICATION_KEY = 'operator-console.frontend-update';
const FRONTEND_STALE_CHECK_INTERVAL_MS = 60000;

export function App(): ReactElement {
  return (
    <ConfigProvider
      theme={{
        algorithm: theme.darkAlgorithm,
        token: {
          colorPrimary: '#58c59d',
          colorBgBase: '#0d1512',
          colorBgContainer: '#16231e',
          colorBorder: '#30493f',
          borderRadius: 10,
          fontSize: 14
        },
        components: {
          Button: { primaryColor:'#0d1512' },
          Menu: {darkItemSelectedBg:'#203e32',darkItemSelectedColor:'#8be0bc'},
          Layout: {
            bodyBg: '#101b17',
            headerBg: '#16231e',
            siderBg: '#101b17'
          },
          Card: {
            borderRadiusLG: 8
          }
        }
      }}
    >
      <AntApp>
        <OperatorEditActivityProvider>
          <BrowserRouter>
            <OperatorConsoleApp />
          </BrowserRouter>
        </OperatorEditActivityProvider>
      </AntApp>
    </ConfigProvider>
  );
}

function OperatorConsoleApp(): ReactElement {
  const authEpoch = useRef(0);
  const principalKey = useRef('');
  const lastManifest = useRef<OperatorConsoleManifest | null>(null);
  const signedOutRef = useRef(false);
  const [signedOut, setSignedOut] = useState(false);
  const [manifest, setManifest] = useState<OperatorConsoleManifest | null>(null);
  const [session, setSession] = useState<OperatorConsoleSession | null>(null);
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [bootstrapError, setBootstrapError] = useState('');
  const [runtimeContext, setRuntimeContext] = useState<RuntimeContextState | null>(null);
  const [runtimeContextLoading, setRuntimeContextLoading] = useState(false);
  const [selectedRuntimeBindingId, setSelectedRuntimeBindingIdState] = useState<string>(() => readSelectedRuntimeBindingId());
  const location = useLocation();
  const { notification } = AntApp.useApp();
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
        setAuthProductLabel(nextSession.provider === 'topomare-session' ? 'Topo & Maré' : 'WABP');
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

  useEffect(() => onFrontendStale(() => {
    notification.warning({
      key: FRONTEND_UPDATE_NOTIFICATION_KEY,
      message: 'Operator console update available',
      description: 'The backend is serving a newer frontend. Refresh this browser tab to load it.',
      duration: 0,
      actions: (
        <Button type="primary" icon={<RefreshCw size={15} />} onClick={() => window.location.replace(window.location.href)}>
          Refresh
        </Button>
      )
    });
  }), [notification]);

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
      : <div className="splash"><Spin size="large" /></div>;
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
      : <div className="splash"><Spin size="large" /></div>;
  }

  const endpoints = Object.fromEntries(pages.map((page) => [page.id, page.apiPath]));
  const authProvider = createOperatorAuthProvider({ manifest, session, onAuthenticatedChange: setAuthenticated });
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
    <Refine
      resources={resourcesFromManifest(manifest)}
      routerProvider={routerProvider}
      dataProvider={createOperatorDataProvider(endpoints)}
      authProvider={authProvider}
      accessControlProvider={createAccessControlProvider(manifest)}
      notificationProvider={operatorNotificationProvider}
      options={{ syncWithLocation: true, warnWhenUnsavedChanges: true, disableTelemetry: true }}
    >
      <AccountContextProvider key={principalKey.current} pages={pages} runtimeContext={runtimeSelection} refreshKey={refreshKey} onAuthLost={onAuthLost}>
        {accountRuntimeSelection => <OperatorLayout
          manifest={manifest}
          pages={pages}
          refresh={refreshAll}
          logout={() => void authProvider.logout({})}
          session={session}
          runtimeContext={accountRuntimeSelection}
        >
          <WhatsAppWebOverlayProvider runtimeContext={accountRuntimeSelection}>
            <Routes>
              <Route path="/" element={<Navigate to={defaultPage ? routeForPage(defaultPage) : '/'} replace />} />
              <Route path="/login" element={<Navigate to={defaultPage ? routeForPage(defaultPage) : '/'} replace />} />
              <Route path="*" element={<PageRouter canAggregate={session?.permissions.full === true} manifest={manifest} pages={pages} refreshKey={refreshKey} runtimeContext={accountRuntimeSelection} onAuthLost={onAuthLost} />} />
            </Routes>
          </WhatsAppWebOverlayProvider>
        </OperatorLayout>}
      </AccountContextProvider>
    </Refine>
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
