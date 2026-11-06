import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Drawer, Empty, Input, Select, Segmented, Space, Tag, Typography } from 'antd';
import { Eye, RefreshCw, RotateCw, Search, Settings, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { NOTIFICATIONS_CHANGED, notificationsChanged } from '../../api/notificationEvents';
import { NotificationPreferences } from './NotificationPreferences';
import type { AsyncState } from '../../components/AsyncState';
import { ApiError, api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorConsoleActions } from '../../components/OperatorConsoleActions';
import { StatusTag } from '../../components/StatusTag';
import type {
  OperatorConsoleNotification,
  OperatorConsoleNotificationDomain,
  OperatorConsoleNotificationListResponse,
  OperatorConsoleNotificationSeverity,
  OperatorConsoleNotificationStatus
} from '../../types';

const STATUS_OPTIONS: Array<{ label: string; value: OperatorConsoleNotificationStatus }> = [
  { label: 'Unread', value: 'unread' },
  { label: 'Active', value: 'active' },
  { label: 'Dismissed', value: 'dismissed' },
  { label: 'Resolved', value: 'resolved' },
  { label: 'All', value: 'all' }
];

const SEVERITY_OPTIONS: Array<{ label: string; value: OperatorConsoleNotificationSeverity }> = [
  { label: 'Critical', value: 'critical' },
  { label: 'Warning', value: 'warning' },
  { label: 'Info', value: 'info' }
];

const DOMAIN_OPTIONS: Array<{ label: string; value: OperatorConsoleNotificationDomain }> = [
  { label: 'Database', value: 'database' },
  { label: 'Runtime', value: 'runtime' },
  { label: 'WhatsApp', value: 'whatsapp' },
  { label: 'Plugins', value: 'plugins' },
  { label: 'Security', value: 'security' },
  { label: 'System', value: 'system' }
];

export function NotificationCenterPage(props: RoutedPageProps): ReactElement {
  const [status, setStatus] = useState<OperatorConsoleNotificationStatus>('active');
  const [severity, setSeverity] = useState<OperatorConsoleNotificationSeverity | undefined>();
  const [domain, setDomain] = useState<OperatorConsoleNotificationDomain | undefined>();
  const [query, setQuery] = useState('');
  const path = useMemo(() => notificationPath(props.page.apiPath, {
    status,
    severity,
    domain,
    q: query
  }), [props.page.apiPath, status, severity, domain, query]);
  const state = useNotificationPages(path, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(data) => (
        <NotificationCenterContent
          data={data}
          preferencesApiPath={String(props.page.rendererOptions?.preferencesApiPath ?? '')}
          loadMore={state.loadMore}
          status={status}
          setStatus={setStatus}
          severity={severity}
          setSeverity={setSeverity}
          domain={domain}
          setDomain={setDomain}
          query={query}
          setQuery={setQuery}
          reload={() => {
            state.reload();
          }}
        />
      )}
    </AsyncBoundary>
  );
}

function NotificationCenterContent(props: {
  data: OperatorConsoleNotificationListResponse;
  preferencesApiPath: string;
  loadMore: () => void;
  status: OperatorConsoleNotificationStatus;
  setStatus: (status: OperatorConsoleNotificationStatus) => void;
  severity: OperatorConsoleNotificationSeverity | undefined;
  setSeverity: (severity: OperatorConsoleNotificationSeverity | undefined) => void;
  domain: OperatorConsoleNotificationDomain | undefined;
  setDomain: (domain: OperatorConsoleNotificationDomain | undefined) => void;
  query: string;
  setQuery: (query: string) => void;
  reload: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const markAllRead = async () => {
    try {
      await api('/api/v1/operator-console/notifications/read-all', { method: 'POST', bodyJson: {} });
      notificationsChanged();
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Space direction="vertical" size="large" className="full-width notification-center-page">
      {props.data.summary.collection?.stale ? <Alert type="warning" showIcon message="Notification sources are delayed" description={props.data.summary.collection.message} /> : null}
      <div className="notification-toolbar">
        <Space wrap size="small">
          <StatusTag value={`${props.data.summary.unread} unread`} positive={['0 unread']} negative={props.data.summary.unread ? [`${props.data.summary.unread} unread`] : []} />
          <StatusTag value={`${props.data.summary.critical} critical`} positive={['0 critical']} negative={props.data.summary.critical ? [`${props.data.summary.critical} critical`] : []} />
          <StatusTag value={`${props.data.summary.warning} warnings`} positive={['0 warnings']} />
          <Typography.Text type="secondary">Updated {formatTimestamp(props.data.generatedAt)}</Typography.Text>
        </Space>
        <Space wrap size="small" className="notification-toolbar-actions">
          {props.preferencesApiPath ? <Button icon={<Settings size={15} />} onClick={() => setPreferencesOpen(true)}>Notification settings</Button> : null}
          <Button icon={<Eye size={15} />} onClick={() => void markAllRead()} disabled={!props.data.summary.unread}>Mark all read</Button>
          <Button icon={<RefreshCw size={15} />} onClick={props.reload}>Refresh</Button>
        </Space>
      </div>
      <div className="notification-filter-bar">
        <Segmented
          value={props.status}
          options={STATUS_OPTIONS}
          onChange={(value) => props.setStatus(value as OperatorConsoleNotificationStatus)}
        />
        <Input
          allowClear
          prefix={<Search size={15} />}
          value={props.query}
          onChange={(event) => props.setQuery(event.target.value)}
          placeholder="Search notifications"
          className="notification-search"
        />
        <Select
          allowClear
          value={props.severity}
          onChange={(value) => props.setSeverity(value)}
          options={SEVERITY_OPTIONS}
          placeholder="Severity"
          className="notification-filter-select"
        />
        <Select
          allowClear
          value={props.domain}
          onChange={(value) => props.setDomain(value)}
          options={DOMAIN_OPTIONS}
          placeholder="Domain"
          className="notification-filter-select"
        />
      </div>
      <NotificationList notifications={props.data.notifications} reload={props.reload} />
      {props.data.nextCursor ? <Button onClick={props.loadMore}>Load more</Button> : null}
      <Drawer title="Notification settings" open={preferencesOpen} onClose={() => setPreferencesOpen(false)} width={560} destroyOnClose>
        <NotificationPreferences apiPath={props.preferencesApiPath} />
      </Drawer>
    </Space>
  );
}

function NotificationList(props: { notifications: OperatorConsoleNotification[]; reload: () => void }): ReactElement {
  if (!props.notifications.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No notifications match this view" />;
  }
  return (
    <div className="notification-list">
      {props.notifications.map((notification) => (
        <NotificationItem key={notification.id} notification={notification} reload={props.reload} />
      ))}
    </div>
  );
}

function NotificationItem(props: { notification: OperatorConsoleNotification; reload: () => void }): ReactElement {
  const { message } = App.useApp();
  const update = async (body: Record<string, unknown>, _success: string) => {
    try {
      await api(`/api/v1/operator-console/notifications/${encodeURIComponent(props.notification.id)}`, {
        method: 'PATCH',
        bodyJson: body
      });
      notificationsChanged();
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const read = Boolean(props.notification.readAt);
  const dismissed = Boolean(props.notification.dismissedAt);
  const resolved = Boolean(props.notification.resolvedAt);
  return (
    <article className={`notification-item notification-item-${props.notification.severity}`}>
      <div className="notification-item-main">
        <Space size={[4, 4]} wrap>
          <SeverityTag severity={props.notification.severity} />
          <Tag>{props.notification.domain}</Tag>
          <StatusTag value={dismissed ? 'dismissed' : resolved ? 'resolved' : read ? 'read' : 'unread'} positive={['read', 'resolved']} negative={['unread']} />
          {props.notification.primaryLabel ? <Typography.Text strong>{props.notification.primaryLabel}</Typography.Text> : null}
        </Space>
        <Typography.Title level={4}>{props.notification.title}</Typography.Title>
        {props.notification.occurrenceCount > 1 ? <Tag>{props.notification.occurrenceCount} occurrences</Tag> : null}
        {props.notification.archivedAt ? <Tag>Archived</Tag> : null}
        <Typography.Paragraph type="secondary">{props.notification.detail}</Typography.Paragraph>
        <Space size={[4, 4]} wrap>
          <Typography.Text type="secondary">{formatTimestamp(props.notification.occurredAt)}</Typography.Text>
          {props.notification.referenceId ? <Typography.Text code copyable>{props.notification.referenceId}</Typography.Text> : null}
        </Space>
      </div>
      <Space wrap size="small" className="notification-item-actions">
        <OperatorConsoleActions
          actions={props.notification.actions}
          reload={props.reload}
          className="notification-source-actions"
        />
        {!read && !dismissed && !resolved ? (
          <Button size="small" icon={<Eye size={15} />} onClick={() => void update({ read: true }, 'Notification marked read.')}>Mark read</Button>
        ) : null}
        {dismissed || resolved ? (
          <Button size="small" icon={<RotateCw size={15} />} onClick={() => void update({ dismissed: false, resolved: false }, 'Notification restored.')}>Restore</Button>
        ) : (
          <Button size="small" icon={<Trash2 size={15} />} onClick={() => void update({ dismissed: true }, 'Notification dismissed.')}>Dismiss</Button>
        )}
      </Space>
    </article>
  );
}

function SeverityTag(props: { severity: OperatorConsoleNotificationSeverity }): ReactElement {
  const color = props.severity === 'critical' ? 'red' : props.severity === 'warning' ? 'gold' : 'blue';
  return <Tag color={color}>{props.severity}</Tag>;
}

function notificationPath(basePath: string, input: {
  status: OperatorConsoleNotificationStatus;
  severity: OperatorConsoleNotificationSeverity | undefined;
  domain: OperatorConsoleNotificationDomain | undefined;
  q: string;
}): string {
  const params = new URLSearchParams();
  if(input.status === 'active' || input.status === 'unread')params.set('actionableOnly','true');
  params.set('status', input.status);
  if (input.severity) {
    params.set('severity', input.severity);
  }
  if (input.domain) {
    params.set('domain', input.domain);
  }
  if (input.q.trim()) {
    params.set('q', input.q.trim());
  }
  return `${basePath}?${params.toString()}`;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) {
    return value;
  }
  return date.toLocaleString();
}

function useNotificationPages(path: string, refreshKey: number, onAuthLost: () => void): AsyncState<OperatorConsoleNotificationListResponse> & { loadMore: () => void } {
  const [pagination, setPagination] = useState({ path, count: 1 });
  const count = pagination.path === path ? pagination.count : 1;
  const [data, setData] = useState<OperatorConsoleNotificationListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);
  const reload = useCallback(() => setLocalRefresh((value) => value + 1), []);
  useEffect(() => { window.addEventListener(NOTIFICATIONS_CHANGED, reload); return () => window.removeEventListener(NOTIFICATIONS_CHANGED, reload); }, [reload]);
  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError('');
    void (async () => {
      const rows = new Map<string, OperatorConsoleNotification>();
      let response: OperatorConsoleNotificationListResponse | null = null;
      let cursor: string | null = null;
      for (let page = 0; page < count; page++) {
        response = await api<OperatorConsoleNotificationListResponse>(path + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''));
        response.notifications.forEach((notification) => rows.set(notification.id, notification));
        cursor = response.nextCursor;
        if (!cursor || cancelled) break;
      }
      if (!cancelled && response) setData({ ...response, notifications: [...rows.values()] });
    })().catch((reason) => {
      if (reason instanceof ApiError && reason.status === 401) onAuthLost();
      if (!cancelled) setError(errorMessage(reason));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [path, count, refreshKey, localRefresh, onAuthLost]);
  return { data, loading, error, reload, loadMore: () => setPagination({ path, count: count + 1 }) };
}
