import type { ReactElement, ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { Button, Grid, Layout, Menu, Space, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { Database, Lock, LogOut, Menu as MenuIcon, RefreshCw, Shield } from 'lucide-react';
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
  const screens = Grid.useBreakpoint();
  const location = useLocation();
  const navigate = useNavigate();
  const activePageId = pageIdForPath(location.pathname, props.pages) || 'overview';
  const menuItems = useMemo<NonNullable<MenuProps['items']>>(() => navigationItems(props.pages), [props.pages]);

  const onMenuClick: MenuProps['onClick'] = ({ key }) => {
    const page = props.pages.find((candidate) => candidate.id === key);
    if (page) {
      navigate(routeForPage(page));
    } else if (key === 'developer-actions') {
      navigate('/developer/actions');
    } else if (key === 'plugin-sideload') {
      navigate('/developer/plugin-sideload');
    }
  };

  return (
    <Layout className="operator-shell">
      <Sider
        width={280}
        collapsedWidth={screens.md ? 72 : 0}
        collapsed={collapsed}
        breakpoint="md"
        onBreakpoint={(broken) => setCollapsed(broken)}
        className="operator-sider"
      >
        <div className="operator-brand">
          <Shield size={24} />
          {!collapsed ? (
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
          defaultOpenKeys={defaultOpenKeys(activePageId, props.pages)}
          items={menuItems}
          onClick={onMenuClick}
        />
      </Sider>
      <Layout>
        <Header className="operator-header">
          <Space>
            <Button type="text" icon={<MenuIcon size={18} />} onClick={() => setCollapsed((value) => !value)} aria-label="Toggle navigation" />
            <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />
          </Space>
          <Space>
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
  const groups = new Map<string, { label: string; order: number; pages: OperatorConsolePageDescriptor[] }>();
  for (const page of pages) {
    const group = pageGroup(page);
    const bucket = groups.get(group.key) ?? { label: group.label, order: group.order, pages: [] };
    bucket.pages.push(page);
    groups.set(group.key, bucket);
  }

  const items = [...groups.entries()]
    .sort(([, left], [, right]) => left.order - right.order || left.label.localeCompare(right.label))
    .map(([key, group]) => ({
      key,
      label: group.label,
      icon: groupIcon(key),
      children: group.pages
        .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title))
        .map((page) => ({
          key: page.id,
          label: page.navLabel
        }))
    }));

  const developer = items.find((item) => item?.key === 'developer');
  if (developer && 'children' in developer && Array.isArray(developer.children)) {
    developer.children.push({ key: 'developer-actions', label: 'Action Runner' });
    developer.children.push({ key: 'plugin-sideload', label: 'Plugin Sideload' });
  }

  return items as NonNullable<MenuProps['items']>;
}

function pageGroup(page: OperatorConsolePageDescriptor): { key: string; label: string; order: number } {
  const id = page.id;
  if (id === 'overview') return { key: 'home', label: 'Home', order: 10 };
  if (['container-runtime', 'database', 'runtime-policy', 'settings', 'operator-console-settings', 'platform-remote-access', 'app-bootstrap', 'secret-resolution', 'database-settings', 'platform-language'].includes(id)) {
    return { key: 'runtime', label: 'Runtime', order: 20 };
  }
  if (id === 'wa-accounts-bot-profiles') return { key: 'accounts', label: 'Accounts', order: 30 };
  if (['groups-scopes', 'groups', 'scopes'].includes(id)) return { key: 'groups', label: 'Groups', order: 40 };
  if (['plugin-catalog', 'plugin-management', 'plugins'].includes(id)) return { key: 'plugins', label: 'Plugins', order: 50 };
  if (['access-permissions', 'permissions'].includes(id)) return { key: 'access', label: 'Access', order: 60 };
  if (id === 'chat-archive') return { key: 'archive', label: 'Archive', order: 70 };
  if (['audit-ops', 'audit', 'outbox'].includes(id)) return { key: 'observability', label: 'Observability', order: 80 };
  return { key: 'developer', label: 'Developer Tools', order: 90 };
}

function groupIcon(key: string): ReactNode {
  if (key === 'runtime') return <Database size={16} />;
  if (key === 'access') return <Lock size={16} />;
  return undefined;
}

function defaultOpenKeys(activePageId: string, pages: OperatorConsolePageDescriptor[]): string[] {
  const page = pages.find((candidate) => candidate.id === activePageId);
  return page ? [pageGroup(page).key] : ['home'];
}
