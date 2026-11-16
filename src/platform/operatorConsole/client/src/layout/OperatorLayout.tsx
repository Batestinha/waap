import { authCopy } from '../api/browser-auth';
import PeopleIcon from '@mui/icons-material/People';
import ExtensionIcon from '@mui/icons-material/Extension';
import { WabpMark, WhatsAppIcon } from '../components/WabpMark';
import type { ReactElement, ReactNode } from 'react';
import { useState } from 'react';
import { Button, Divider, Drawer, Grid, Layout, Menu, Space, Typography } from 'antd';
import { Activity, ArrowLeft, Bot, Code2, Database, Home, LogOut, Menu as MenuIcon, Package, Server, MessageCircle, Settings } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsoleNavIcon, OperatorConsolePageDescriptor, RuntimeContextSelection } from '../types';
import { pageIdForPath, routeForPage } from '../app/paths';
import { useAccountContext } from '../app/AccountContext';
import { TopContextBar } from './TopContextBar';
import { NotificationBell } from './NotificationBell';
import { AccountsRail } from './AccountsRail';
import { AccountAvatar } from '../components/AccountAvatar';
import { LinkPrimaryProviderForm } from '../pages/sessions/WhatsAppAccountsPage';

const { Header, Sider, Content } = Layout;

export function OperatorLayout(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  refresh: () => void;
  logout: () => void;
  runtimeContext: RuntimeContextSelection;
  children: ReactNode;
}): ReactElement {
  const [accountsCollapsed, setAccountsCollapsed] = useState(false);
  const [sectionsCollapsed, setSectionsCollapsed] = useState(false);
  const [mobileNav, setMobileNav] = useState<'accounts' | 'sections' | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const screens = Grid.useBreakpoint();
  const isMobile = screens.lg === false || (screens.lg === undefined && window.innerWidth < 992);
  const location = useLocation();
  const navigate = useNavigate();
  const accounts = useAccountContext();
  const selected = accounts.selectedAccount;
  const activePageId = pageIdForPath(location.pathname, props.pages) || props.pages[0]?.id || '';
  const activePage = props.pages.find(page => page.id === activePageId);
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
  const accountRail = (collapsed: boolean) => <AccountsRail collapsed={collapsed}
    onCollapse={isMobile ? undefined : () => setAccountsCollapsed(value => !value)} onConnect={connect}
    onSelected={settings => setMobileNav(isMobile && !settings ? 'sections' : null)} />;
  const sections = <>
    {isMobile ? <Button className="operator-accounts-back" type="text" icon={<ArrowLeft size={16} />} onClick={() => setMobileNav('accounts')}>Accounts</Button> : null}
    <div className="operator-account-context">
      {selected ? <AccountAvatar name={selected.displayLabel} src={selected.profilePictureUrl} size={32} /> : null}
      {(!sectionsCollapsed || isMobile) ? <div><Typography.Text strong>{selected?.displayLabel ?? 'Accounts'}</Typography.Text><Typography.Text type="secondary">{selected ? 'Account workspace' : 'Choose an account'}</Typography.Text></div> : null}
    </div>
    <Menu className="operator-nav-menu" theme="dark" mode="inline" inlineCollapsed={!isMobile && sectionsCollapsed}
      selectedKeys={activePage?.accountNavigation ? [] : [activePage?.workspace?.id ?? activePageId]} items={menuItems} />
  </>;
  return <Layout className="operator-shell">
    {!isMobile ? <>
      <Sider width={256} collapsedWidth={76} collapsed={accountsCollapsed} className="operator-sider operator-accounts-sider">
        <div className="operator-brand"><WabpMark size={30} />{!accountsCollapsed ? <Typography.Text strong>{props.manifest.product.name}</Typography.Text> : null}</div>
        {accountRail(accountsCollapsed)}
      </Sider>
      <Sider width={196} collapsedWidth={64} collapsed={sectionsCollapsed} className="operator-sider operator-sections-sider">{sections}</Sider>
    </> : null}
    <Drawer className="operator-mobile-nav" placement="left" title={mobileNav === 'accounts' ? 'Accounts' : selected?.displayLabel ?? 'Account navigation'} open={mobileNav !== null}
      onClose={() => setMobileNav(null)} width="min(360px, 100vw)" styles={{ body: { padding: 0 } }}>
      {mobileNav === 'accounts' ? accountRail(false) : sections}
    </Drawer>
    <Drawer title={accounts.settingsPage?.accountNavigation?.connectLabel ?? 'Connect account'} placement="left" open={connectOpen} onClose={() => setConnectOpen(false)} width={isMobile ? 'min(480px, 100vw)' : 480} destroyOnClose>
      <LinkPrimaryProviderForm transportProviders={accounts.state.data?.transportProviders ?? []} onStarted={sessionId => { setConnectOpen(false); accounts.selectLinkSession(sessionId); }} />
    </Drawer>
    <Layout>
      <Header className="operator-header">
        <Space className="operator-header-main">
          <Button type="text" icon={<MenuIcon size={18} />} onClick={() => isMobile ? setMobileNav(selected ? 'sections' : 'accounts') : setSectionsCollapsed(value => !value)} aria-label="Toggle navigation" />
          <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />
        </Space>
        <Space wrap className="operator-header-actions">
          {isMobile && selected ? <Button type="text" className="operator-mobile-account" onClick={() => setMobileNav('accounts')} aria-label="Open accounts"><AccountAvatar name={selected.displayLabel} src={selected.profilePictureUrl} size={28} /><span>{selected.displayLabel}</span></Button> : null}
          <NotificationBell pages={props.pages} />
          <Divider type="vertical" className="operator-header-divider" />
          <Button type="text" icon={<Home size={18} />} href="/api/v1/auth/hub" aria-label={authCopy().hub}>{isMobile ? null : authCopy().hub}</Button>
          <Button type="text" icon={<LogOut size={18} />} onClick={props.logout} aria-label={authCopy().logout}>{isMobile ? null : authCopy().logout}</Button>
        </Space>
      </Header>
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

function navIcon(icon: OperatorConsoleNavIcon | undefined): ReactNode {
  switch (icon) {
    case 'people': return <PeopleIcon sx={{fontSize:20}}/>;
    case 'extension': return <ExtensionIcon sx={{fontSize:19}}/>;
    case 'activity': return <Activity size={18}/>;
    case 'messages': return <MessageCircle size={18} />;
    case 'settings': return <Settings size={18} />;
    case 'home':
      return <Home size={16} />;
    case 'runtime':
      return <Server size={16} />;
    case 'whatsapp':
      return <WhatsAppIcon size={18} />;
    case 'bot':
      return <Bot size={16} />;
    case 'database':
      return <Database size={16} />;
    case 'plugins':
      return <Package size={16} />;
    case 'developer':
      return <Code2 size={16} />;
    default:
      return undefined;
  }
}
