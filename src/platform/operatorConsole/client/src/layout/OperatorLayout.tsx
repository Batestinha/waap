import { authCopy } from '../api/browser-auth';
import { WabpMark } from '../components/WabpMark';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Button, Divider, Drawer, Grid, Layout, Menu, Select, Space, Typography } from 'antd';
import { Home, KeyRound, LogOut, Menu as MenuIcon } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor, OperatorConsoleSession, RuntimeContextSelection } from '../types';
import { ChangePasswordModal } from '../components/ChangePasswordModal';
import { pageIdForPath, routeForPage } from '../app/paths';
import { useAccountContext } from '../app/AccountContext';
import { TopContextBar } from './TopContextBar';
import { NotificationBell } from './NotificationBell';
import { navIcon } from '../components/NavigationIcon';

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
  const [passwordOpen, setPasswordOpen] = useState(false);
  const localSignIn = props.session?.provider === 'local';
  const [sectionsCollapsed, setSectionsCollapsed] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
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
  const screens = Grid.useBreakpoint();
  const isMobile = screens.lg === false || (screens.lg === undefined && window.innerWidth < 992);
  const location = useLocation();
  const navigate = useNavigate();
  const accounts = useAccountContext();
  const selected = accounts.selectedAccount;
  const activePageId = pageIdForPath(location.pathname, props.pages) || props.pages[0]?.id || '';
  const activePage = props.pages.find(page => page.id === activePageId);
  const machineRead = props.pages.length > 0 && props.pages.every(page => page.rendererOptions?.machineRead === true);
  const positions = useRef(new Map<string, number>());
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = content.current;
    const key = location.pathname + location.search;
    if (!element) return;
    const previous = positions.current.get(key) ?? 0;
    element.scrollTop = previous;
    const child = element.lastElementChild;
    const observer: ResizeObserver | undefined = previous > 0 && child && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      element.scrollTop = previous;
      if (element.scrollTop >= previous) observer?.disconnect();
    }) : undefined;
    if (observer && child) observer.observe(child);
    const stop = () => observer?.disconnect();
    element.addEventListener('pointerdown', stop);
    element.addEventListener('wheel', stop);
    return () => {
      positions.current.set(key, element.scrollTop);
      observer?.disconnect();
      element.removeEventListener('wheel', stop);
      element.removeEventListener('pointerdown', stop);
    };
  }, [location.pathname, location.search]);
  const visiblePages = props.pages.filter(page => !page.navHidden).sort(pageSort);
  const localPages = visiblePages.filter(page => page.workspace?.id === activePage?.workspace?.id);
  const visited = useRef(new Map<string, string>());
  const workspaceId = activePage?.workspace?.id;
  useEffect(() => {
    if (workspaceId) visited.current.set(workspaceId, location.pathname + location.search);
  }, [workspaceId, location.pathname, location.search]);
  const hrefFor = (page: OperatorConsolePageDescriptor, reopen = false) => {
    if (page.accountNavigation) return routeForPage(page);
    const saved = page.workspace && visited.current.get(page.workspace.id);
    const query = new URLSearchParams();
    if (page.contextPicker && selected) query.set('account', selected.id);
    if (page.contextPicker && props.runtimeContext.selectedRuntimeBindingId) query.set('runtimeBindingId', props.runtimeContext.selectedRuntimeBindingId);
    return reopen && saved ? saved : routeForPage(page) + (query.size ? `?${query}` : '');
  };
  const navigateToPage = (page: OperatorConsolePageDescriptor, reopen = false) => {
    navigate(hrefFor(page, reopen));
    setMobileNav(false);
  };
  const groups = [...new Map(visiblePages.flatMap(page => page.workspace ? [[page.workspace.id, page.workspace] as const] : [])).values()].sort((a, b) => a.order - b.order);
  const menuItems = groups.length ? groups.map(group => {
    const target = visiblePages.find(page => page.workspace?.id === group.id)!;
    return { key: group.id, icon: navIcon(group.icon), label: group.label, onClick: () => navigateToPage(target, true) };
  }) : visiblePages.map(page => ({ key: page.id, label: page.navLabel, onClick: () => navigateToPage(page) }));
  const sections = <>
    <div className="operator-brand"><WabpMark size={30} />{!sectionsCollapsed || isMobile ? <Typography.Text strong>{props.manifest.product.name}</Typography.Text> : null}</div>
    <Menu className="operator-nav-menu" theme="dark" mode="inline" inlineCollapsed={!isMobile && sectionsCollapsed}
      selectedKeys={[workspaceId ?? activePageId]} items={machineRead ? props.pages.filter(page => page.path === '/bot/access' || page.path === '/plugins/wabs')
        .map(page => ({ key: page.id, label: page.navLabel, onClick: () => navigateToPage(page) })) : menuItems} />
  </>;
  const crewPicker = activePage?.contextPicker === 'crew';
  const contextOptions = new Map<string, { value: string; label: string }>();
  const contextKey = (account: typeof accounts.accounts[number]) => {
    const bot = props.runtimeContext.state?.bots.find(bot => account.runtimes.some(runtime => runtime.runtimeBindingId === bot.runtimeBindingId));
    return { key: crewPicker && bot?.crew ? bot.crew.crewId : account.id, bot };
  };
  if (activePage?.contextPicker) for (const account of accounts.accounts) {
    if (crewPicker && !account.runtimes.length) continue;
    const { key, bot } = contextKey(account);
    if (!contextOptions.has(key)) contextOptions.set(key, { value: key, label: crewPicker && bot?.crew
      ? props.runtimeContext.state!.bots.filter(member => member.crew?.crewId === bot.crew!.crewId).map(member => member.whatsAppAccountDisplayName ?? member.label).sort().join(' + ')
      : account.displayLabel });
  }
  return <Layout className="operator-shell">
    {!isMobile ? <Sider width={224} collapsedWidth={64} collapsed={sectionsCollapsed} className="operator-sider operator-sections-sider">{sections}</Sider> : null}
    <Drawer className="operator-mobile-nav" placement="left" title="Workspaces" open={mobileNav}
      onClose={() => setMobileNav(false)} width="min(320px, 100vw)" styles={{ body: { padding: 0 } }} destroyOnClose>{sections}</Drawer>
    <Layout>
      <Header ref={headerRef} className="operator-header">
        <Space className="operator-header-main">
          <Button type="text" icon={<MenuIcon size={18} />} onClick={() => isMobile ? setMobileNav(true) : setSectionsCollapsed(value => !value)} aria-label="Toggle navigation" />
          <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />
        </Space>
        <Space wrap className="operator-header-actions">
          {!machineRead && activePage?.contextPicker ? <Select className="operator-context-picker" aria-label={crewPicker ? 'Choose crew or solo bot' : 'Choose account'}
            showSearch optionFilterProp="label" placeholder={crewPicker ? 'Choose crew or solo bot' : 'Choose account'}
            value={selected ? contextKey(selected).key : undefined} options={[...contextOptions.values()]}
            onChange={value => {
              const account = accounts.accounts.find(candidate => contextKey(candidate).key === value);
              if (account) accounts.selectAccount(account);
            }} /> : null}
          {machineRead ? null : <NotificationBell pages={props.pages} isMobile={isMobile} />}
          <Divider type="vertical" className="operator-header-divider" />
          {localSignIn ? <Button type="text" icon={<KeyRound size={18} />} onClick={() => setPasswordOpen(true)} aria-label="Change password">{isMobile ? null : props.session?.displayName}</Button>
            : props.session?.provider === 'oidc' ? (isMobile ? null : <Typography.Text type="secondary">{props.session.displayName}</Typography.Text>)
              : <Button type="text" icon={<Home size={18} />} href="/api/v1/auth/hub" aria-label={authCopy().hub}>{isMobile ? null : authCopy().hub}</Button>}
          <Button type="text" icon={<LogOut size={18} />} onClick={props.logout} aria-label={authCopy().logout}>{isMobile ? null : authCopy().logout}</Button>
        </Space>
      </Header>
      {localSignIn ? <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} /> : null}
      <Content ref={content} className="operator-content">
        {activePage?.runtimeContext === 'internal-multi' ? <div className="operator-page-scope">All accounts</div> : null}
        {activePage?.workspace && localPages.length > 0 && (localPages.length > 1 || activePage.navHidden) ? <nav className="operator-local-nav" aria-label={`${activePage.workspace.label} navigation`}>
          {localPages.map(page => <a key={page.id} href={hrefFor(page)} aria-current={page.id === activePageId ? 'page' : undefined}
            onClick={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              navigateToPage(page);
            }}>{page.navLabel}</a>)}
        </nav> : null}
        {props.children}
      </Content>
    </Layout>
  </Layout>;
}

function pageSort(left: OperatorConsolePageDescriptor, right: OperatorConsolePageDescriptor): number {
  return left.order - right.order || left.navLabel.localeCompare(right.navLabel);
}
