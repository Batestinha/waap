import { Fragment, type ReactElement } from 'react';
import { Button, Result } from '#ui';
import { Link, Navigate, useLocation } from 'react-router-dom';
import type { OperatorConsoleActionDescriptor, OperatorConsoleManifest, OperatorConsolePageDescriptor, RuntimeContextSelection } from '../types';
import { pageIdForPath } from './paths';
import { renderOperatorConsolePage } from './pageRenderers';
import { UnitMatches, useSelectedUnit } from '../layout/UnitPicker';
import { useAccountContext } from './AccountContext';

export interface RoutedPageProps {
  manifest: OperatorConsoleManifest;
  page: OperatorConsolePageDescriptor;
  actions: OperatorConsoleActionDescriptor[];
  refreshKey: number;
  runtimeContext: RuntimeContextSelection;
  canAggregate?: boolean;
  reloadManifest?: (() => void) | undefined;
  onAuthLost: () => void;
}

export function PageRouter(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  refreshKey: number;
  runtimeContext: RuntimeContextSelection;
  canAggregate?: boolean;
  reloadManifest?: (() => void) | undefined;
  onAuthLost: () => void;
}): ReactElement {
  const location = useLocation();
  const accounts = useAccountContext();
  const menu = useSelectedUnit();
  const requested = new URLSearchParams(location.search);
  const requestedPage = props.pages.find(page => page.id === pageIdForPath(location.pathname, props.pages));
  const needsAccount = requested.has('account') || requested.has('session') || requested.has('runtimeBindingId') ||
    requestedPage?.runtimeContext === 'single-required' || Boolean(requestedPage?.accountNavigation);
  if (needsAccount && accounts.settingsPage && !accounts.state.data) return accounts.state.error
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
  if(requestedRuntime && requestedPage?.contextPicker !== 'unit' && props.runtimeContext.selectedRuntimeBindingId !== requestedRuntime)return <Result status="info" title="Selecting WhatsApp account" />;
  const pageId = pageIdForPath(location.pathname, props.pages);
  const page = props.pages.find((candidate) => candidate.id === pageId)
    ?? props.pages[0];

  if (!page) {
    return <Result status="404" title="No pages registered" />;
  }
  // USER 12-11: Chats is one composer; the crew's chat overview, its People and its Communities & groups pages open there.
  if (page.id === 'crew-chats') return <Navigate replace to={'/units' + location.search} />;
  if (page.id === 'units') {
    const next = new URLSearchParams(location.search);
    const unitId = next.get('unitId');
    next.delete('unitId');
    if (unitId) { next.set('unit', unitId); next.set('panel', 'settings'); next.set('info', 'groups'); } else next.set('filter', 'community');
    return <Navigate replace to={'/units?' + next} />;
  }
  if (page.rendererOptions?.directory === 'people') {
    const next = new URLSearchParams(location.search);
    next.set('filter', 'people');
    return <Navigate replace to={'/units?' + next} />;
  }
  if (page.id === 'chat-archive' && menu) {
    if (menu.error) return <Result status="error" title="Unable to load management units" subTitle={menu.error} extra={<Button onClick={menu.reload}>Retry</Button>} />;
    if (menu.ambiguous) return <UnitMatches menu={menu} />;
    if (!menu.active) return <Result status="info" title="Loading management units" />;
    if (!menu.active.bindings.length) return <Result status="info" title="No serving bots" subTitle="Choose Manage to assign responsibility." />;
  }
  const accountSetting = page.rendererOptions?.accountSetting === true;
  const named = requested.has('account') || requested.has('runtimeBindingId');
  if ((accountSetting || page.rendererOptions?.personAccess === true) && !named && accounts.settingsPage) return <Result title="Choose the account to configure"
    extra={<Link to={accounts.settingsPage.path}>Open accounts</Link>} />;

  const routedProps: RoutedPageProps = {
    manifest: props.manifest,
    page,
    actions: actionsForPage(props.manifest, page),
    refreshKey: props.refreshKey,
    runtimeContext: props.runtimeContext,
    reloadManifest: props.reloadManifest,
    canAggregate: props.canAggregate === true,
    onAuthLost: props.onAuthLost
  };

  // A new account must not inherit local dialogs, recipients, or reply drafts.
  // Shared operations keep their state because their scope spans all accounts.
  const accountKey = page.runtimeContext === 'single-required' ? props.runtimeContext.selectedRuntimeBindingId : '';
  return <Fragment key={`${page.id}:${page.id === 'chat-archive' ? menu?.active?.id + '/' + menu?.active?.crewId : accountKey}`}>
    {accountSetting && accounts.settingsPage && accounts.selectedAccount && <Link className="account-settings-back"
      to={accounts.settingsPage.path + '?' + new URLSearchParams({ account: accounts.selectedAccount.id })}>
      ‹ {accounts.selectedAccount.displayLabel} · Account overview
    </Link>}
    {renderOperatorConsolePage(routedProps)}
  </Fragment>;
}

function actionsForPage(manifest: OperatorConsoleManifest, page: OperatorConsolePageDescriptor): OperatorConsoleActionDescriptor[] {
  return manifest.modules.find((module) => module.pages.some((candidate) => candidate.id === page.id))?.actions ?? [];
}
