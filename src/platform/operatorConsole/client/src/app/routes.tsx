import type { ReactElement } from 'react';
import { Result } from 'antd';
import { Navigate, useLocation } from 'react-router-dom';
import type { OperatorConsoleActionDescriptor, OperatorConsoleManifest, OperatorConsolePageDescriptor, RuntimeContextSelection } from '../types';
import { pageIdForPath } from './paths';
import { renderOperatorConsolePage } from './pageRenderers';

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
  const redirect = props.pages.flatMap((page) => (page.routeAliases ?? []).map((alias) => ({ page, alias })))
    .find(({ alias }) => alias.path === location.pathname.replace(/\/+$/, ''));
  if (redirect) {
    const params=new URLSearchParams(location.search);
    new URLSearchParams(redirect.alias.search).forEach((value,key) => params.set(key,value));
    return <Navigate replace to={redirect.page.path + (params.size ? `?${params}` : '')} />;
  }
  const requestedRuntime=new URLSearchParams(location.search).get('runtimeBindingId');
  if(requestedRuntime && props.runtimeContext.state && !props.runtimeContext.state.bots.some(bot => bot.runtimeBindingId === requestedRuntime))return <Result status="404" title="WhatsApp account unavailable" subTitle="Choose an available bot from the account selector." />;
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

  return renderOperatorConsolePage(routedProps);
}

function actionsForPage(manifest: OperatorConsoleManifest, page: OperatorConsolePageDescriptor): OperatorConsoleActionDescriptor[] {
  return manifest.modules.find((module) => module.pages.some((candidate) => candidate.id === page.id))?.actions ?? [];
}
