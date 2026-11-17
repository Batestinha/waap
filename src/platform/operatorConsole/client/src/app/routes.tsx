import { Fragment, type ReactElement } from 'react';
import { Button, Result } from 'antd';
import { Navigate, useLocation } from 'react-router-dom';
import type { OperatorConsoleActionDescriptor, OperatorConsoleManifest, OperatorConsolePageDescriptor, RuntimeContextSelection } from '../types';
import { pageIdForPath } from './paths';
import { renderOperatorConsolePage } from './pageRenderers';
import { useAccountContext } from './AccountContext';

export interface RoutedPageProps {
  manifest: OperatorConsoleManifest;
  page: OperatorConsolePageDescriptor;
  actions: OperatorConsoleActionDescriptor[];
  refreshKey: number;
  runtimeContext: RuntimeContextSelection;
  onAuthLost: () => void;
}

export function PageRouter(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  refreshKey: number;
  runtimeContext: RuntimeContextSelection;
  onAuthLost: () => void;
}): ReactElement {
  const location = useLocation();
  const accounts = useAccountContext();
  const requested = new URLSearchParams(location.search);
  if (accounts.settingsPage && !accounts.state.data) return accounts.state.error
    ? <Result status="error" title="Unable to load accounts" subTitle={accounts.state.error} extra={<Button onClick={accounts.refresh}>Retry</Button>} />
    : <Result status="info" title="Loading accounts" />;
  if ((requested.has('account') || requested.has('session')) && accounts.state.data && !accounts.selectedAccount) {
    if (accounts.state.loading) return <Result status="info" title="Loading account" />;
    return <Result status="404" title="Account unavailable" subTitle="Choose an account from Accounts in the sidebar." />;
  }
  const redirect = props.pages.flatMap((page) => (page.routeAliases ?? []).map((alias) => ({ page, alias })))
    .find(({ alias }) => alias.path === location.pathname.replace(/\/+$/, ''));
  if (redirect) {
    const params=new URLSearchParams(location.search);
    new URLSearchParams(redirect.alias.search).forEach((value,key) => params.set(key,value));
    return <Navigate replace to={redirect.page.path + (params.size ? `?${params}` : '')} />;
  }
  const requestedRuntime=new URLSearchParams(location.search).get('runtimeBindingId');
  if(requestedRuntime && props.runtimeContext.state && !props.runtimeContext.state.bots.some(bot => bot.runtimeBindingId === requestedRuntime))return <Result status="404" title="WhatsApp account unavailable" subTitle="Choose an account from Accounts in the sidebar." />;
  if(requestedRuntime && props.runtimeContext.selectedRuntimeBindingId !== requestedRuntime)return <Result status="info" title="Selecting WhatsApp account" />;
  const pageId = pageIdForPath(location.pathname, props.pages);
  const page = props.pages.find((candidate) => candidate.id === pageId)
    ?? props.pages[0];

  if (!page) {
    return <Result status="404" title="No pages registered" />;
  }

  const routedProps: RoutedPageProps = {
    manifest: props.manifest,
    page,
    actions: actionsForPage(props.manifest, page),
    refreshKey: props.refreshKey,
    runtimeContext: props.runtimeContext,
    onAuthLost: props.onAuthLost
  };

  // A new account must not inherit local dialogs, recipients, or reply drafts.
  // Shared operations keep their state because their scope spans all accounts.
  const accountKey = page.runtimeContext === 'single-required' ? props.runtimeContext.selectedRuntimeBindingId : '';
  return <Fragment key={`${page.id}:${accountKey}`}>{renderOperatorConsolePage(routedProps)}</Fragment>;
}

function actionsForPage(manifest: OperatorConsoleManifest, page: OperatorConsolePageDescriptor): OperatorConsoleActionDescriptor[] {
  return manifest.modules.find((module) => module.pages.some((candidate) => candidate.id === page.id))?.actions ?? [];
}
