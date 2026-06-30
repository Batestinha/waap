import type { ReactElement, ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { Button, Drawer, Grid, Layout, Menu, Space, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { Database, LogOut, Menu as MenuIcon, RefreshCw, Server, Shield } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor } from '../types';
import { pageIdForPath, routeForPage } from '../app/paths';
import { TopContextBar } from './TopContextBar';

const { Header, Sider, Content } = Layout;

export function OperatorLayout(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  refresh: () => void;
  logout: () => void;
  children: ReactNode;
}): ReactElement {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const location = useLocation();
  const navigate = useNavigate();
  const activePageId = pageIdForPath(location.pathname, props.pages) || 'overview';
  const menuItems = useMemo<NonNullable<MenuProps['items']>>(() => navigationItems(props.pages), [props.pages]);

  const onMenuClick: MenuProps['onClick'] = ({ key }) => {
    const page = props.pages.find((candidate) => candidate.id === key);
    if (page) {
      navigate(routeForPage(page));
    } else if (key === 'developer-actions') {
      navigate(routeForPage('developer-actions'));
    } else if (key === 'plugin-sideload') {
      navigate(routeForPage('plugin-sideload'));
    }
    setMobileNavOpen(false);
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
        theme="dark"
        mode="inline"
        selectedKeys={[activePageId]}
        defaultOpenKeys={defaultOpenKeys(activePageId)}
        items={menuItems}
        onClick={onMenuClick}
      />
    </>
  );

  return (
    <Layout className="operator-shell">
      {!isMobile ? (
        <Sider
          width={280}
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
        width={300}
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
          <Space className="operator-header-actions">
            <Button type="text" icon={<RefreshCw size={18} />} onClick={props.refresh} aria-label="Refresh page" />
            <Button type="text" icon={<LogOut size={18} />} onClick={props.logout} aria-label="Log out" />
          </Space>
        </Header>
        <Content className="operator-content">
          {props.children}
        </Content>
      </Layout>
    </Layout>
  );
}

function navigationItems(pages: OperatorConsolePageDescriptor[]): NonNullable<MenuProps['items']> {
  const pageById = new Map(pages.map((page) => [page.id, page]));
  const pageItem = (id: string, label?: string) => {
    const page = pageById.get(id);
    return page ? { key: page.id, label: label ?? page.navLabel } : null;
  };
  const compact = <T,>(items: Array<T | null | undefined>): T[] => items.filter((item): item is T => Boolean(item));

  return compact([
    pageItem('overview'),
    {
      key: 'runtime',
      label: 'Runtime',
      icon: groupIcon('runtime'),
      children: compact([
        pageItem('database'),
        pageItem('operator-console-settings'),
        pageItem('platform-remote-access'),
        pageItem('platform-language'),
        pageItem('secret-resolution'),
        pageItem('app-bootstrap'),
        pageItem('database-settings'),
        pageItem('container-runtime'),
        pageItem('runtime-policy')
      ])
    },
    {
      key: 'whatsapp',
      label: 'WhatsApp',
      icon: groupIcon('whatsapp'),
      children: compact([
        pageItem('bot-accounts'),
        pageItem('groups'),
        pageItem('chat-archive')
      ])
    },
    {
      key: 'bot',
      label: 'Bot',
      icon: groupIcon('bot'),
      children: compact([
        pageItem('bot-profiles'),
        pageItem('scopes'),
        pageItem('access-permissions', 'Access and Permissions'),
        {
          key: 'plugins-menu',
          label: 'Plugins',
          children: compact([
            pageItem('plugin-catalog', 'WABS'),
            { key: 'plugin-sideload', label: 'Plugin Sideload' }
          ])
        },
        {
          key: 'developer-menu',
          label: 'Developer Tools',
          children: compact([
            pageItem('command-parity'),
            pageItem('advanced-catalog'),
            { key: 'developer-actions', label: 'Action Runner' },
            pageItem('audit-ops', 'Audit & Ops')
          ])
        }
      ])
    }
  ]) as NonNullable<MenuProps['items']>;
}

function groupIcon(key: string): ReactNode {
  if (key === 'runtime') return <Server size={16} />;
  if (key === 'whatsapp') return <Shield size={16} />;
  if (key === 'bot') return <Database size={16} />;
  return undefined;
}

function defaultOpenKeys(activePageId: string): string[] {
  if ([
    'database',
    'operator-console-settings',
    'platform-remote-access',
    'platform-language',
    'secret-resolution',
    'app-bootstrap',
    'database-settings',
    'container-runtime',
    'runtime-policy'
  ].includes(activePageId)) {
    return ['runtime'];
  }
  if (['bot-accounts', 'groups', 'chat-archive'].includes(activePageId)) {
    return ['whatsapp'];
  }
  if (['plugin-catalog', 'plugin-sideload'].includes(activePageId)) {
    return ['bot', 'plugins-menu'];
  }
  if (['command-parity', 'advanced-catalog', 'developer-actions', 'audit-ops'].includes(activePageId)) {
    return ['bot', 'developer-menu'];
  }
  if (['bot-profiles', 'scopes', 'access-permissions'].includes(activePageId)) {
    return ['bot'];
  }
  return [];
}
