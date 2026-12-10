import { authCopy } from '../api/browser-auth';
import { WabpMark } from '../components/WabpMark';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Button, Divider, Drawer, Grid, Layout, Menu, Space, Typography } from 'antd';
import { ArrowLeft, Home, KeyRound, LogOut, Menu as MenuIcon } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor, OperatorConsoleSession, RuntimeContextSelection } from '../types';
import { ChangePasswordModal } from '../components/ChangePasswordModal';
import { pageIdForPath, routeForPage } from '../app/paths';
import { useAccountContext } from '../app/AccountContext';
import { TopContextBar } from './TopContextBar';
import { NotificationBell } from './NotificationBell';
import { AccountsRail } from './AccountsRail';
import { AccountAvatar } from '../components/AccountAvatar';
import { navIcon } from '../components/NavigationIcon';
import { LinkWhatsAppAccountForm } from '../pages/sessions/WhatsAppAccountsPage';

const { Header, Sider, Content } = Layout;

export function OperatorLayout(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  refresh: () => void;
  logout: () => void;
  session?: OperatorConsoleSession | undefined;
  runtimeContext: RuntimeContextSelection;
  children: ReactNode;
}): ReactElement {
  const [accountsCollapsed, setAccountsCollapsed] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const localSignIn = props.session?.provider === 'local';
  const [sectionsCollapsed, setSectionsCollapsed] = useState(false);
  const [mobileNav, setMobileNav] = useState<'accounts' | 'sections' | null>(null);
  // 12-10: the header's height for what sticks below it (the structured editor's panel, the messages rail): a page
  // description makes the header taller, and a fixed offset let it cover the panel's top (move and remove buttons).
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const header = headerRef.current;
    if (!header || typeof ResizeObserver === 'undefined') return undefined;
    const publish = () => document.documentElement.style.setProperty('--operator-header-height', `${Math.ceil(header.getBoundingClientRect().height)}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  const [connectOpen, setConnectOpen] = useState(false);
  const screens = Grid.useBreakpoint();
  const isMobile = screens.lg === false || (screens.lg === undefined && window.innerWidth < 992);
  const location = useLocation();
  const navigate = useNavigate();
  const accounts = useAccountContext();
  const selected = accounts.selectedAccount;
  const activePageId = pageIdForPath(location.pathname, props.pages) || props.pages[0]?.id || '';
  const activePage = props.pages.find(page => page.id === activePageId);
  const machineRead = props.pages.length > 0 && props.pages.every(page => page.rendererOptions?.machineRead === true);
  const visiblePages = props.pages.filter(page => !page.navHidden).sort(pageSort);
  const localPages = visiblePages.filter(page => page.workspace?.id === activePage?.workspace?.id);
  const navigateToPage = (page: OperatorConsolePageDescriptor) => {
    const query = new URLSearchParams();
    if (selected) query.set('account', selected.id);
    if (props.runtimeContext.selectedRuntimeBindingId) query.set('runtimeBindingId', props.runtimeContext.selectedRuntimeBindingId);
    if (page.runtimeContext === 'single-required') {
      const scopeId = new URLSearchParams(location.search).get('scopeId');
      if (scopeId && page.renderer === 'pluginSettings') query.set('scopeId', scopeId);
    }
    navigate(routeForPage(page) + (query.size ? `?${query}` : ''));
    setMobileNav(null);
  };
  const groups = [...new Map(visiblePages.flatMap(page => page.workspace ? [[page.workspace.id, page.workspace] as const] : [])).values()].sort((a, b) => a.order - b.order);
  const menuItems = groups.length ? groups.map(group => {
    const target = visiblePages.find(page => page.workspace?.id === group.id)!;
    return { key: group.id, icon: navIcon(group.icon), label: group.label, onClick: () => navigateToPage(target) };
  }) : visiblePages.map(page => ({ key: page.id, label: page.navLabel, onClick: () => navigateToPage(page) }));
  const connect = () => { setMobileNav(null); setConnectOpen(true); };
  const accountRail = (collapsed: boolean) => <AccountsRail collapsed={collapsed} showTooltips={!isMobile}
    onCollapse={isMobile ? undefined : () => setAccountsCollapsed(value => !value)} onConnect={connect}
    onSelected={settings => setMobileNav(isMobile && !settings ? 'sections' : null)} />;
  const sections = machineRead ? <Menu className="operator-nav-menu" theme="dark" mode="inline"
    selectedKeys={[activePageId]} items={props.pages.filter(page => page.path === '/bot/access' || page.path === '/plugins/wabs')
      .map(page => ({ key: page.id, label: page.navLabel, onClick: () => navigateToPage(page) }))} /> : <>
    {isMobile ? <Button className="operator-accounts-back" type="text" icon={<ArrowLeft size={16} />} onClick={() => setMobileNav('accounts')}>Accounts</Button> : null}
    <div className="operator-account-context">
      {selected ? <AccountAvatar name={selected.displayLabel} src={selected.profilePictureUrl} size={32} /> : null}
      {(!sectionsCollapsed || isMobile) ? <div><Typography.Text strong>{selected?.displayLabel ?? 'Accounts'}</Typography.Text><Typography.Text type="secondary">{selected ? 'Account workspace' : 'Choose an account'}</Typography.Text></div> : null}
      {isMobile && selected ? <Button className="operator-account-context-settings" type="text" icon={navIcon(accounts.settingsPage?.accountNavigation?.icon)}
          aria-label={`Account connections for ${selected.displayLabel}`} onClick={() => { accounts.selectAccount(selected, true); setMobileNav(null); }} />
      : null}
    </div>
    <Menu className="operator-nav-menu" theme="dark" mode="inline" inlineCollapsed={!isMobile && sectionsCollapsed}
      selectedKeys={activePage?.accountNavigation ? [] : [activePage?.workspace?.id ?? activePageId]} items={menuItems} />
  </>;
  return <Layout className="operator-shell">
    {!isMobile ? <>
      {machineRead ? null : <Sider width="clamp(256px, 18vw, 304px)" collapsedWidth={76} collapsed={accountsCollapsed} className="operator-sider operator-accounts-sider">
        <div className="operator-brand"><WabpMark size={30} />{!accountsCollapsed ? <Typography.Text strong>{props.manifest.product.name}</Typography.Text> : null}</div>
        {accountRail(accountsCollapsed)}
      </Sider>}
      <Sider width={196} collapsedWidth={64} collapsed={sectionsCollapsed} className="operator-sider operator-sections-sider">{sections}</Sider>
    </> : null}
    <Drawer className="operator-mobile-nav" placement="left" title={machineRead ? 'Navigation' : mobileNav === 'accounts' ? 'Accounts' : selected?.displayLabel ?? 'Account navigation'} open={mobileNav !== null}
      onClose={() => setMobileNav(null)} width="min(360px, 100vw)" styles={{ body: { padding: 0 } }} destroyOnClose>
      {mobileNav === 'accounts' ? accountRail(false) : sections}
    </Drawer>
    <Drawer title={accounts.settingsPage?.accountNavigation?.connectLabel ?? 'Connect account'} placement="left" open={connectOpen} onClose={() => setConnectOpen(false)} width={isMobile ? 'min(480px, 100vw)' : 480} destroyOnClose>
      <LinkWhatsAppAccountForm onStarted={sessionId => { setConnectOpen(false); accounts.selectLinkSession(sessionId); }} />
    </Drawer>
    <Layout>
      <Header ref={headerRef} className="operator-header">
        <Space className="operator-header-main">
          <Button type="text" icon={<MenuIcon size={18} />} onClick={() => isMobile ? setMobileNav(machineRead || selected ? 'sections' : 'accounts') : setSectionsCollapsed(value => !value)} aria-label="Toggle navigation" />
          <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />
        </Space>
        <Space wrap className="operator-header-actions">
          {isMobile && selected ? <Button type="text" className="operator-mobile-account" onClick={() => setMobileNav('accounts')} aria-label="Open accounts"><AccountAvatar name={selected.displayLabel} src={selected.profilePictureUrl} size={28} /><span>{selected.displayLabel}</span></Button> : null}
          {machineRead ? null : <NotificationBell pages={props.pages} isMobile={isMobile} />}
          <Divider type="vertical" className="operator-header-divider" />
          {localSignIn ? <Button type="text" icon={<KeyRound size={18} />} onClick={() => setPasswordOpen(true)} aria-label="Change password">{isMobile ? null : props.session?.displayName}</Button>
            : props.session?.provider === 'oidc' ? (isMobile ? null : <Typography.Text type="secondary">{props.session.displayName}</Typography.Text>)
              : <Button type="text" icon={<Home size={18} />} href="/api/v1/auth/hub" aria-label={authCopy().hub}>{isMobile ? null : authCopy().hub}</Button>}
          <Button type="text" icon={<LogOut size={18} />} onClick={props.logout} aria-label={authCopy().logout}>{isMobile ? null : authCopy().logout}</Button>
        </Space>
      </Header>
      {localSignIn ? <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} /> : null}
      <Content className="operator-content">
        {activePage?.runtimeContext === 'internal-multi' ? <div className="operator-page-scope">All accounts</div> : null}
        {activePage?.workspace && localPages.length > 0 && (localPages.length > 1 || activePage.navHidden) ? <nav className="operator-local-nav" aria-label={`${activePage.workspace.label} navigation`}>
          {localPages.map(page => <Button key={page.id} type={page.id === activePageId ? 'primary' : 'text'} onClick={() => navigateToPage(page)} aria-current={page.id === activePageId ? 'page' : undefined}>{page.navLabel}</Button>)}
        </nav> : null}
        {props.children}
      </Content>
    </Layout>
  </Layout>;
}

function pageSort(left: OperatorConsolePageDescriptor, right: OperatorConsolePageDescriptor): number {
  return left.order - right.order || left.navLabel.localeCompare(right.navLabel);
}
