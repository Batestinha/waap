import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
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
          colorPrimary: '#4f8cff',
          borderRadius: 6,
          fontSize: 14
        },
        components: {
          Layout: {
            bodyBg: '#0f141b',
            headerBg: '#111820',
            siderBg: '#0b1118'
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

  const reloadRuntimeContext = useCallback(async () => {
    if (authenticated !== true) {
      return;
    }
    setRuntimeContextLoading(true);
    try {
      applyRuntimeContext(await api<RuntimeContextState>('/api/v1/runtime-context'));
    } catch (error) {
      setBootstrapError(errorMessage(error));
    } finally {
      setRuntimeContextLoading(false);
    }
  }, [authenticated, applyRuntimeContext]);

  const reloadBootstrap = useCallback(() => {
    setBootstrapError('');
    void (async () => {
      try {
        const [nextManifest, nextSession] = await Promise.all([
          api<OperatorConsoleManifest>('/api/v1/operator-console/manifest', { authOptional: true }),
          api<OperatorConsoleSession>('/api/v1/operator-console/session', { authOptional: true })
        ]);
        setManifest(nextManifest);
        setSession(nextSession);
        setAuthenticated(true);
      } catch (error) {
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

  const reloadPrivateManifest = useCallback(async () => {
    if (authenticated !== true) {
      return;
    }
    try {
      setManifest(await api<OperatorConsoleManifest>('/api/v1/operator-console/manifest'));
    } catch (error) {
      setBootstrapError(errorMessage(error));
    }
  }, [authenticated]);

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
      void reloadPrivateManifest();
      void reloadRuntimeContext();
      return;
    }
    setRuntimeContext(null);
  }, [authenticated, reloadPrivateManifest, reloadRuntimeContext]);

  useEffect(() => {
    window.localStorage.setItem(RUNTIME_SELECTION_STORAGE_KEY, selectedRuntimeBindingId);
  }, [selectedRuntimeBindingId]);

  const pages = useMemo(() => allPages(manifest), [manifest]);
  const defaultPage = pages[0];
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
    return <LoginPage />;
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
    void reloadRuntimeContext();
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
      <OperatorLayout
        manifest={manifest}
        pages={pages}
        refresh={refreshAll}
        logout={() => void authProvider.logout({})}
        runtimeContext={runtimeSelection}
      >
        <WhatsAppWebOverlayProvider runtimeContext={runtimeSelection}>
          <Routes>
            <Route path="/" element={<Navigate to={defaultPage ? routeForPage(defaultPage) : '/'} replace />} />
            <Route path="/login" element={<Navigate to={defaultPage ? routeForPage(defaultPage) : '/'} replace />} />
            <Route path="*" element={<PageRouter manifest={manifest} pages={pages} refreshKey={refreshKey} runtimeContext={runtimeSelection} onAuthLost={() => setAuthenticated(false)} />} />
          </Routes>
        </WhatsAppWebOverlayProvider>
      </OperatorLayout>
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
