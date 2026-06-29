import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Refine } from '@refinedev/core';
import routerProvider from '@refinedev/react-router';
import { App as AntApp, ConfigProvider, Result, Spin, theme } from 'antd';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { AuthStatus, OperatorConsoleManifest, OperatorConsolePageDescriptor } from '../types';
import { api, checkSession, errorMessage } from '../api/client';
import { createAccessControlProvider } from '../api/accessControlProvider';
import { createOperatorAuthProvider } from '../api/authProvider';
import { createOperatorDataProvider } from '../api/dataProvider';
import { operatorNotificationProvider } from '../api/notificationProvider';
import { OperatorLayout } from '../layout/OperatorLayout';
import { LoginPage } from '../pages/LoginPage';
import { resourcesFromManifest } from './resources';
import { hashPageId, pageIdForPath, routeForPage } from './paths';
import { PageRouter } from './routes';

const PAGE_REFRESH_INTERVALS_MS: Record<string, number> = {
  overview: 15000,
  database: 30000,
  'wa-accounts-bot-profiles': 5000,
  groups: 15000,
  scopes: 15000,
  'groups-scopes': 15000,
  'access-permissions': 20000,
  permissions: 20000,
  'chat-archive': 15000,
  'audit-ops': 20000,
  audit: 20000,
  outbox: 20000
};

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
        <BrowserRouter>
          <OperatorConsoleApp />
        </BrowserRouter>
      </AntApp>
    </ConfigProvider>
  );
}

function OperatorConsoleApp(): ReactElement {
  const [manifest, setManifest] = useState<OperatorConsoleManifest | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [bootstrapError, setBootstrapError] = useState('');
  const location = useLocation();
  const navigate = useNavigate();

  const reloadBootstrap = useCallback(() => {
    setBootstrapError('');
    void (async () => {
      try {
        const [nextManifest, nextAuthStatus] = await Promise.all([
          api<OperatorConsoleManifest>('/api/v1/operator-console/manifest', { authOptional: true }),
          api<AuthStatus>('/api/v1/auth/status', { authOptional: true })
        ]);
        setManifest(nextManifest);
        setAuthStatus(nextAuthStatus);
        setAuthenticated(await checkSession(nextAuthStatus.required));
      } catch (error) {
        setBootstrapError(errorMessage(error));
        setAuthenticated(false);
      }
    })();
  }, []);

  useEffect(() => {
    reloadBootstrap();
  }, [reloadBootstrap]);

  const pages = useMemo(() => allPages(manifest), [manifest]);
  const activePageId = pageIdForPath(location.pathname, pages) || 'overview';

  useEffect(() => {
    const legacyPageId = hashPageId();
    if (legacyPageId && pages.length) {
      const page = pageForId(pages, legacyPageId);
      if (page) {
        navigate(routeForPage(page), { replace: true });
      }
    }
  }, [navigate, pages]);

  useEffect(() => {
    const interval = PAGE_REFRESH_INTERVALS_MS[activePageId];
    if (!interval || authenticated !== true) {
      return;
    }
    const handle = window.setInterval(() => setRefreshKey((value) => value + 1), interval);
    return () => window.clearInterval(handle);
  }, [authenticated, activePageId]);

  if (!manifest || !authStatus || authenticated === null) {
    return bootstrapError
      ? <Result status="error" title="Unable to load operator console" subTitle={bootstrapError} />
      : <div className="splash"><Spin size="large" /></div>;
  }

  if (authenticated === false || location.pathname === '/login') {
    if (authenticated && location.pathname === '/login') {
      return <Navigate to="/" replace />;
    }
    return <LoginPage authStatus={authStatus} onAuthenticated={() => {
      setAuthenticated(true);
      navigate(safeNextPath(new URLSearchParams(location.search).get('next')), { replace: true });
    }} />;
  }

  const endpoints = Object.fromEntries(pages.map((page) => [page.id, page.apiPath]));
  const authProvider = createOperatorAuthProvider({ authStatus, manifest, onAuthenticatedChange: setAuthenticated });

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
        refresh={() => setRefreshKey((value) => value + 1)}
        logout={() => void authProvider.logout({})}
      >
        <Routes>
          <Route path="/" element={<Navigate to={routeForPage('overview')} replace />} />
          <Route path="/login" element={<Navigate to={routeForPage('overview')} replace />} />
          <Route path="*" element={<PageRouter manifest={manifest} pages={pages} refreshKey={refreshKey} onAuthLost={() => setAuthenticated(false)} />} />
        </Routes>
      </OperatorLayout>
    </Refine>
  );
}

function allPages(manifest: OperatorConsoleManifest | null): OperatorConsolePageDescriptor[] {
  return (manifest?.modules ?? [])
    .flatMap((module) => module.pages.map((page) => ({ ...page })))
    .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title));
}

function pageForId(pages: OperatorConsolePageDescriptor[], id: string): OperatorConsolePageDescriptor | null {
  return pages.find((page) => page.id === id) ?? null;
}

function safeNextPath(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/login')) {
    return '/';
  }
  return value;
}
