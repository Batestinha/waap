import { authCopy } from "../api/browser-auth";
import type { ReactElement, ReactNode } from 'react';
import { useCallback, useMemo, useState } from 'react';
import { Button, Divider, Drawer, Grid, Layout, Menu, Space, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { Bot, Code2, Database, Home, LogOut, Menu as MenuIcon, Package, Server, Shield } from 'lucide-react';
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
  const navigateToPage = useCallback((page: OperatorConsolePageDescriptor) => {
    const query = new URLSearchParams();
    if (page.renderer === 'pluginSettings') {
      if (props.runtimeContext.selectedRuntimeBindingId) query.set('runtimeBindingId', props.runtimeContext.selectedRuntimeBindingId);
      const scopeId = new URLSearchParams(location.search).get('scopeId');
      if (scopeId) query.set('scopeId', scopeId);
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
        <Shield size={24} />
        {!collapsed || isMobile ? (
          <div>
            <Typography.Text strong>{props.manifest.product.name}</Typography.Text>
            <Typography.Text type="secondary">{props.manifest.remote.mode === 'private' ? 'Private remote' : 'Local only'}</Typography.Text>
          </div>
        ) : null}
      </div>
      <Menu
        className="operator-nav-menu"
        theme="dark"
        mode="inline"
        selectedKeys={[activePageId]}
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
          width={304}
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
            {activePage?.runtimeContext === 'single-required' ? (
              <RuntimeContextControls runtimeContext={props.runtimeContext} />
            ) : null}
            <NotificationBell pages={props.pages} />
            <Divider type="vertical" className="operator-header-divider" />
            <Button type="text" icon={<Home size={18} />} href="/api/v1/auth/hub">{authCopy().hub}</Button>
            <Button type="text" icon={<LogOut size={18} />} onClick={props.logout}>{authCopy().logout}</Button>
          </Space>
        </Header>
        <Content className="operator-content">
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
  const standalone = pages
    .filter((page) => !page.navGroup)
    .sort(pageSort)
    .map(pageMenuItem);
  const groups = uniqueBy(
    pages
      .flatMap((page) => page.navGroup ? [page.navGroup] : [])
      .sort((left, right) => left.order - right.order || left.label.localeCompare(right.label)),
    (group) => group.id
  );
  const grouped = groups.map((group) => ({
    type: 'group' as const,
    key: navGroupKey(group.id),
    label: navSeparatorLabel(
      group.id === 'bot' ? selectedBotGroupLabel(group.label, runtimeContext) : group.label,
      group.icon
    ),
    children: groupChildren(group.id, pages, runtimeContext, navigateToPage)
  }));
  return [...standalone, ...grouped] as NonNullable<MenuProps['items']>;
}

function selectedBotGroupLabel(fallback: string, runtimeContext: RuntimeContextSelection): string {
  const bots = runtimeContext.state?.bots ?? [];
  const selected = runtimeContext.selectedRuntimeBindingId
    ? bots.find((bot) => bot.runtimeBindingId === runtimeContext.selectedRuntimeBindingId)
    : undefined;
  const bot = selected ?? (bots.length === 1 ? bots[0] : undefined);
  return bot?.label ? `Bot ${bot.label}` : fallback;
}

function groupChildren(
  groupId: string,
  pages: OperatorConsolePageDescriptor[],
  runtimeContext: RuntimeContextSelection,
  navigateToPage: (page: OperatorConsolePageDescriptor) => void
): NonNullable<MenuProps['items']> {
  const groupPages = pages
    .filter((page) => page.navGroup?.id === groupId)
    .sort(pageSort);
  const parentPageIds = new Set(groupPages.map((page) => page.navParentId).filter((id): id is string => Boolean(id)));
  const parentPages = groupPages.filter((page) => parentPageIds.has(page.id));
  const sections = uniqueBy(
    groupPages
      .filter((page) => page.navSection && !page.navParentId)
      .flatMap((page) => page.navSection ? [page.navSection] : [])
      .sort((left, right) => left.order - right.order || left.label.localeCompare(right.label)),
    (section) => section.id
  );
  const directPages = groupPages.filter((page) => !page.navParentId && !page.navSection && !parentPageIds.has(page.id));
  return [
    ...[...parentPages, ...directPages].sort(pageSort).map((page) => parentPageIds.has(page.id) ? ({
      ...parentPageMenuItem(page, navigateToPage),
      children: parentChildren(groupId, page.id, groupPages, runtimeContext)
    }) : pageMenuItem(page)),
    ...sections.map((section) => sectionMenuItem(groupId, section, groupPages, runtimeContext))
  ] as NonNullable<MenuProps['items']>;
}

function parentChildren(
  groupId: string,
  parentId: string,
  groupPages: OperatorConsolePageDescriptor[],
  runtimeContext: RuntimeContextSelection
): NonNullable<MenuProps['items']> {
  const childPages = groupPages
    .filter((page) => page.navParentId === parentId)
    .sort(pageSort);
  const directPages = childPages.filter((page) => !page.navSection);
  const sections = uniqueBy(
    childPages
      .filter((page) => page.navSection)
      .flatMap((page) => page.navSection ? [page.navSection] : [])
      .sort((left, right) => left.order - right.order || left.label.localeCompare(right.label)),
    (section) => section.id
  );
  return [
    ...directPages.map(pageMenuItem),
    ...sections.map((section) => sectionMenuItem(groupId, section, childPages, runtimeContext, parentId))
  ] as NonNullable<MenuProps['items']>;
}

function sectionMenuItem(
  groupId: string,
  section: NonNullable<OperatorConsolePageDescriptor['navSection']>,
  pages: OperatorConsolePageDescriptor[],
  runtimeContext: RuntimeContextSelection,
  parentId?: string | undefined
): NonNullable<MenuProps['items']>[number] {
  return {
    type: 'group' as const,
    key: navSectionKey(groupId, section.id, parentId),
    label: navSeparatorLabel(
      section.id === 'account-bot' ? selectedBotGroupLabel(section.label, runtimeContext) : section.label,
      section.icon
    ),
    children: pages
      .filter((page) => page.navSection?.id === section.id)
      .sort(pageSort)
      .map(pageMenuItem)
  };
}

function pageMenuItem(page: OperatorConsolePageDescriptor): NonNullable<MenuProps['items']>[number] {
  return { key: page.id, label: page.navLabel };
}

function parentPageMenuItem(
  page: OperatorConsolePageDescriptor,
  navigateToPage: (page: OperatorConsolePageDescriptor) => void
): NonNullable<MenuProps['items']>[number] {
  return {
    key: page.id,
    label: (
      <span
        className="operator-nav-parent-label"
        role="link"
        tabIndex={0}
        onClick={(event) => {
          event.stopPropagation();
          navigateToPage(page);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          navigateToPage(page);
        }}
      >
        {page.navLabel}
      </span>
    )
  };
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
    case 'home':
      return <Home size={16} />;
    case 'runtime':
      return <Server size={16} />;
    case 'whatsapp':
      return <Shield size={16} />;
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
