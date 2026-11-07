import { authCopy } from "../api/browser-auth";
import PeopleIcon from '@mui/icons-material/People';
import ExtensionIcon from '@mui/icons-material/Extension';
import { WabpMark, WhatsAppIcon } from '../components/WabpMark';
import type { ReactElement, ReactNode } from 'react';
import { useCallback, useMemo, useState } from 'react';
import { Button, Divider, Drawer, Grid, Layout, Menu, Space, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { Activity, Bot, Code2, Database, Home, LogOut, Menu as MenuIcon, Package, Server, MessageCircle, Settings } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsoleNavIcon, OperatorConsolePageDescriptor, RuntimeContextSelection } from '../types';
import { pageIdForPath, routeForPage } from '../app/paths';
import { TopContextBar } from './TopContextBar';
import { RuntimeContextControls } from './RuntimeContextControls';
import { NotificationBell } from './NotificationBell';

const { Header, Sider, Content } = Layout;

export function OperatorLayout(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  refresh: () => void;
  logout: () => void;
  runtimeContext: RuntimeContextSelection;
  children: ReactNode;
}): ReactElement {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false || (screens.md === undefined && window.innerWidth < 768);
  const location = useLocation();
  const navigate = useNavigate();
  const activePageId = pageIdForPath(location.pathname, props.pages) || props.pages[0]?.id || '';
  const activePage = props.pages.find((page) => page.id === activePageId);
  const localPages=props.pages.filter(page => page.workspace?.id === activePage?.workspace?.id && !page.navHidden).sort(pageSort);
  const navigateToPage = useCallback((page: OperatorConsolePageDescriptor) => {
    const query = new URLSearchParams();
    if (page.runtimeContext === 'single-required') {
      if (props.runtimeContext.selectedRuntimeBindingId) query.set('runtimeBindingId', props.runtimeContext.selectedRuntimeBindingId);
      const scopeId = new URLSearchParams(location.search).get('scopeId');
      if (scopeId && page.renderer === 'pluginSettings') query.set('scopeId', scopeId);
    }
    navigate(routeForPage(page) + (query.size ? `?${query}` : ''));
    setMobileNavOpen(false);
  }, [navigate, location.search, props.runtimeContext.selectedRuntimeBindingId]);
  const menuItems = useMemo<NonNullable<MenuProps['items']>>(
    () => navigationItems(props.pages, props.runtimeContext, navigateToPage),
    [props.pages, props.runtimeContext.state, props.runtimeContext.selectedRuntimeBindingId, navigateToPage]
  );

  const onMenuClick: MenuProps['onClick'] = ({ key }) => {
    const page = props.pages.find((candidate) => candidate.id === key);
    if (page) {
      navigateToPage(page);
    }
  };

  const nav = (
    <>
      <div className="operator-brand">
        <WabpMark size={30} />
        {!collapsed || isMobile ? (
          <div>
            <Typography.Text strong>{props.manifest.product.name}</Typography.Text>
          </div>
        ) : null}
      </div>
      <Menu
        className="operator-nav-menu"
        theme="dark"
        mode="inline"
        selectedKeys={[activePage?.workspace?.id ?? activePageId]}
        defaultOpenKeys={defaultOpenKeys(activePageId, props.pages)}
        items={menuItems}
        onClick={onMenuClick}
      />
    </>
  );

  return (
    <Layout className="operator-shell">
      {!isMobile ? (
        <Sider
          width={232}
          collapsedWidth={72}
          collapsed={collapsed}
          className="operator-sider"
        >
          {nav}
        </Sider>
      ) : null}
      <Drawer
        className="operator-mobile-nav"
        placement="left"
        open={mobileNavOpen}
        onClose={() => setMobileNavOpen(false)}
        width={320}
        styles={{ body: { padding: 0 } }}
      >
        {nav}
      </Drawer>
      <Layout>
        <Header className="operator-header">
          <Space className="operator-header-main">
            <Button
              type="text"
              icon={<MenuIcon size={18} />}
              onClick={() => isMobile ? setMobileNavOpen(true) : setCollapsed((value) => !value)}
              aria-label="Toggle navigation"
            />
            <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />
          </Space>
          <Space wrap className="operator-header-actions">
            {props.runtimeContext.state?.bots.length ? (
              <RuntimeContextControls runtimeContext={props.runtimeContext} />
            ) : null}
            <NotificationBell pages={props.pages} />
            <Divider type="vertical" className="operator-header-divider" />
            <Button type="text" icon={<Home size={18} />} href="/api/v1/auth/hub" aria-label={authCopy().hub}>{isMobile ? null : authCopy().hub}</Button>
            <Button type="text" icon={<LogOut size={18} />} onClick={props.logout} aria-label={authCopy().logout}>{isMobile ? null : authCopy().logout}</Button>
          </Space>
        </Header>
        <Content className="operator-content">
          {activePage?.workspace && (localPages.length > 1 || activePage.navHidden) ? <nav className="operator-local-nav" aria-label={`${activePage.workspace.label} navigation`}>
            {localPages.map(page =>
              <Button key={page.id} type={page.id === activePageId ? 'primary' : 'text'} onClick={() => navigateToPage(page)} aria-current={page.id === activePageId ? 'page' : undefined}>{page.navLabel}</Button>)}
          </nav> : null}
          {props.children}
        </Content>
      </Layout>
    </Layout>
  );
}

function navigationItems(
  pages: OperatorConsolePageDescriptor[],
  runtimeContext: RuntimeContextSelection,
  navigateToPage: (page: OperatorConsolePageDescriptor) => void
): NonNullable<MenuProps['items']> {
  const groups = uniqueBy(pages.flatMap(page => page.workspace ? [page.workspace] : []).sort((a,b) => a.order-b.order), group => group.id);
  if (groups.length) return groups.map(group => {
    const target = pages.filter(page => page.workspace?.id === group.id && !page.navHidden).sort(pageSort)[0];
    return { key: group.id, icon: navIcon(group.icon), label: group.label, onClick: () => target && navigateToPage(target) };
  });
  return pages.filter(page => !page.navHidden).sort(pageSort).map(pageMenuItem);
}

function pageMenuItem(page: OperatorConsolePageDescriptor): NonNullable<MenuProps['items']>[number] {
  return { key:page.id, label:page.navLabel };
}

function pageSort(left: OperatorConsolePageDescriptor, right: OperatorConsolePageDescriptor): number {
  return left.order - right.order || left.navLabel.localeCompare(right.navLabel);
}

function uniqueBy<T>(values: T[], keyFor: (value: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values) {
    const key = keyFor(value);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(value);
    }
  }
  return result;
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

function navSeparatorLabel(label: string, icon: OperatorConsoleNavIcon | undefined): ReactNode {
  return (
    <span className="operator-nav-separator-label">
      {navIcon(icon)}
      <span>{label}</span>
    </span>
  );
}

function defaultOpenKeys(activePageId: string, pages: OperatorConsolePageDescriptor[]): string[] {
  const page = pages.find((candidate) => candidate.id === activePageId);
  const parentPageIds = new Set(pages.map((candidate) => candidate.navParentId).filter((id): id is string => Boolean(id)));
  return [
    ...parentPageIds,
    page?.navParentId,
    parentPageIds.has(activePageId) ? activePageId : undefined
  ].filter((key): key is string => Boolean(key));
}

function navGroupKey(groupId: string): string {
  return `group:${groupId}`;
}

function navSectionKey(groupId: string, sectionId: string, parentId?: string | undefined): string {
  return `section:${groupId}:${parentId ?? 'root'}:${sectionId}`;
}
