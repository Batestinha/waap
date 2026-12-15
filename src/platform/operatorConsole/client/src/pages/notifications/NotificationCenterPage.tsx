import { PageStatus, useHeaderSlot } from '../../layout/HeaderSlots';
import { attentionEmpty } from '../../components/reviewState';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, DirectoryItem, Drawer, Dropdown, ListDetail, ListSection, Modal, Select, SkinLabel, Space, Typography } from '@m3/ui';
import { AlertTriangle, BellOff, Archive, Check, CheckCheck, Database, Ellipsis, KeyRound, Puzzle, RefreshCw, RotateCw, Server, Settings, Smartphone } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { NOTIFICATIONS_CHANGED, notificationsChanged } from '../../api/notificationEvents';
import { PageSearch } from '../../components/PageSearch';
import { NotificationPreferences } from './NotificationPreferences';
import type { AsyncState } from '../../components/AsyncState';
import { ApiError, api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorConsoleActions } from '../../components/OperatorConsoleActions';
import { EmptyState, EntityRow, FactList, RowIcon, StatusLabel, formatWhen, toneForSeverity, useIsPhone } from '../../components/modern';
import type {
  OperatorConsoleNotification,
  OperatorConsoleNotificationDomain,
  OperatorConsoleNotificationListResponse,
  OperatorConsoleNotificationSeverity,
  OperatorConsoleNotificationStatus
} from '../../types';

const STATUS_OPTIONS: Array<{ label: string; value: OperatorConsoleNotificationStatus }> = [
  { label: 'Open', value: 'active' },
  { label: 'Unread', value: 'unread' },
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
  const [params, setParams] = useSearchParams();
  const status = STATUS_OPTIONS.find(option => option.value === params.get('status'))?.value ?? 'active';
  const setStatus = (next: OperatorConsoleNotificationStatus) => {
    const updated = new URLSearchParams(params);
    updated.set('status', next);
    updated.delete('notification');
    setParams(updated);
  };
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
          fresh={!state.loading && !state.error && data.summary.collection?.stale === false}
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
  fresh: boolean;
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
  const phone = useIsPhone();
  const statusBar = useHeaderSlot('status');
  const [params, setParams] = useSearchParams();
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const requested = params.get('notification');
  const quiet = props.data.notifications.filter(item => item.dismissedAt || item.resolvedAt || item.archivedAt || item.severity === 'info');
  const todo = props.data.notifications.filter(item => !quiet.includes(item));
  const selected = statusBar
    ? props.data.notifications.find(item => item.id === (requested ?? selectedId)) ?? todo[0]
    : undefined;
  const showTask = (item: OperatorConsoleNotification) => <NotificationTask key={item.id} notification={item}
    expanded={requested === item.id} onToggle={() => select(requested === item.id ? null : item.id)} reload={props.reload} />;
  const select = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('notification', id); else next.delete('notification');
    setParams(next);
  };
  const showRow = (item: OperatorConsoleNotification) =>
    <EntityRow key={item.id} title={item.title}
      subtitle={[item.primaryLabel || domainLabel(item.domain), stateLabel(item)].join(' · ')}
      leading={<RowIcon tone={toneForSeverity(item.severity)}>{DOMAIN_ICONS[item.domain]}</RowIcon>}
      selected={item.id === selected?.id} onClick={() => {
        setSelectedId(item.id);
        if (requested) select(null);
      }} />;
  const quietHistory = (render: (item: OperatorConsoleNotification) => ReactElement) =>
    <details className="attention-history"
      open={(props.status !== 'active' || quiet.some(item => item.id === (requested ?? selectedId))) || undefined}>
      <summary><SkinLabel>Quiet and past notifications</SkinLabel>{quiet.length ? ` (${quiet.length})` : ''}</summary>
      {quiet.length ? <div className={statusBar ? 'm-list' : 'attention-tasks'}>{quiet.map(render)}</div> : null}
    </details>;
  const markAllRead = async () => {
    try {
      await api('/api/v1/operator-console/notifications/read-all', { method: 'POST', bodyJson: {} });
      notificationsChanged();
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const summary = props.data.summary;
  const moreFilters = (props.severity ? 1 : 0) + (props.domain ? 1 : 0);
  const filtered = Boolean(moreFilters || props.query.trim());
  const emptyDescription = !filtered && props.status === 'active'
    ? 'This list shows open notifications. Check Diagnostics for service health and connection details.' : undefined;
  const title = attentionEmpty(props.status, filtered, summary.active, props.fresh);
  const clear = () => {
    props.setQuery(''); props.setSeverity(undefined); props.setDomain(undefined); select(null);
  };
  const filterActions = [
    { key: 'filters', label: moreFilters ? `Filters (${moreFilters})` : 'Filters', onClick: () => setFiltersOpen(true) },
    ...(filtered ? [{ key: 'clear', label: 'Clear filters', onClick: clear }] : []),
    ...(props.status !== 'active' ? [{ key: 'open', label: 'Show open tasks', onClick: () => props.setStatus('active') }] : []),
  ];
  const readAction = { key: 'read', label: 'Mark all read', icon: <CheckCheck size={16} />, disabled: !summary.unread, onClick: () => void markAllRead() };
  const settings = props.preferencesApiPath ? [{
    key: 'settings', label: 'Notification settings', icon: <Settings size={16} />, onClick: () => setPreferencesOpen(true),
  }] : [];
  const browser = Boolean(statusBar && props.data.notifications.length);
  const loadMore = props.data.nextCursor ? <Button onClick={props.loadMore}>Load more</Button> : null;
  return (
    <div className={`m-page attention-page${browser ? ' attention-browser-page' : ''}`}>
      {summary.collection?.stale ? <Alert type="warning" showIcon message="Some sources are delayed" description={summary.collection.message} /> : null}
      <PageSearch query={props.query} onQuery={props.setQuery} label="Search alerts"
        actions={<>
          <Button type="text" icon={<RefreshCw size={17} />} onClick={props.reload} aria-label="Refresh" />
          <Dropdown trigger={['click']} menu={{ items: [...filterActions, readAction, ...settings] }}><Button type="text" icon={<Ellipsis size={18} />} aria-label="Attention options" /></Dropdown>
        </>} />
      {filtersOpen && <Modal title="Filter notifications" open footer={null} onCancel={() => setFiltersOpen(false)}>
        <Space direction="vertical">
          <Select value={props.status} onChange={props.setStatus} options={STATUS_OPTIONS} aria-label="Notification status" />
          <Select allowClear value={props.severity} onChange={props.setSeverity} options={SEVERITY_OPTIONS} placeholder="Any severity" aria-label="Severity" />
          <Select allowClear value={props.domain} onChange={props.setDomain} options={DOMAIN_OPTIONS} placeholder="Any area" aria-label="Area" />
        </Space>
      </Modal>}
      {statusBar ? <PageStatus>{summary.critical} critical · {summary.warning} warnings · {summary.unread} unread · Updated {formatWhen(props.data.generatedAt)}</PageStatus>
        : <Space wrap aria-label="Attention summary">
        <StatusLabel tone={summary.critical ? 'critical' : props.fresh ? 'ok' : 'neutral'}>{!summary.critical && !props.fresh ? 'Checking critical alerts' : summary.critical ? `${summary.critical} critical` : 'Nothing critical'}</StatusLabel>
        <StatusLabel tone={summary.warning ? 'warning' : 'neutral'}>{summary.warning} {summary.warning === 1 ? 'warning' : 'warnings'}</StatusLabel>
        <StatusLabel tone={summary.unread ? 'info' : 'neutral'}>{summary.unread} unread</StatusLabel>
        <Typography.Text type="secondary">Updated {formatWhen(props.data.generatedAt)}</Typography.Text>
      </Space>}
      {browser ? <ListDetail className="attention-browser" selected={Boolean(selected)}
        list={<>
          {todo.length > 0 && <ListSection title="Needs attention">{todo.map(showRow)}</ListSection>}
          {quietHistory(showRow)}
          {loadMore}
        </>}
        detail={selected ? showTask(selected) : <EmptyState compact title={title} description={emptyDescription} />}
      /> : <>
        {todo.length > 0 && <section className="attention-tasks" aria-label="Needs attention">{todo.map(showTask)}</section>}
        {!props.data.notifications.length && <EmptyState compact icon={<BellOff size={22} />} title={title} description={emptyDescription}
          action={filtered ? <Button onClick={clear}>Clear filters</Button> : undefined} />}
        {quietHistory(showTask)}
        {loadMore}
      </>}
      <Drawer title="Notification settings" open={preferencesOpen} onClose={() => setPreferencesOpen(false)} width={phone ? '100%' : 560} destroyOnClose>
        <NotificationPreferences apiPath={props.preferencesApiPath} />
      </Drawer>
    </div>
  );
}

const DOMAIN_ICONS: Record<OperatorConsoleNotificationDomain, ReactElement> = {
  database: <Database size={18} />,
  runtime: <Server size={18} />,
  whatsapp: <Smartphone size={18} />,
  plugins: <Puzzle size={18} />,
  security: <KeyRound size={18} />,
  system: <AlertTriangle size={18} />
};

function domainLabel(domain: OperatorConsoleNotificationDomain): string {
  return DOMAIN_OPTIONS.find(option => option.value === domain)?.label ?? domain;
}

function stateLabel(notification: OperatorConsoleNotification): string {
  if (notification.dismissedAt) return 'Dismissed';
  if (notification.resolvedAt) return 'Resolved';
  if (notification.archivedAt) return 'Archived';
  return notification.readAt ? 'Read' : 'Unread';
}

function NotificationTask(props: {
  notification: OperatorConsoleNotification; expanded: boolean; onToggle: () => void; reload: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const item = props.notification;
  const [busy, setBusy] = useState(false);
  const closed = Boolean(item.dismissedAt || item.resolvedAt || item.archivedAt);
  const tone = toneForSeverity(item.severity);
  const [firstAction, ...otherActions] = item.actions;
  const when = item.lastOccurredAt || item.occurredAt;
  const update = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      await api(`/api/v1/operator-console/notifications/${encodeURIComponent(item.id)}`, { method: 'PATCH', bodyJson: body });
      notificationsChanged();
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return <DirectoryItem label={`Actions for ${item.title}`} actions={[
    { key: 'details', label: 'Details and options', onClick: props.onToggle },
    ...(!item.readAt && !closed ? [{ key: 'read', label: 'Mark read', icon: <Check size={16} />,
      disabled: busy, onClick: () => void update({ read: true }) }] : []),
    closed ? { key: 'restore', label: 'Restore', icon: <RotateCw size={16} />, disabled: busy,
      onClick: () => void update({ dismissed: false, resolved: false }) }
      : { key: 'dismiss', label: 'Dismiss', icon: <Archive size={16} />, disabled: busy, onClick: () => void update({ dismissed: true }) },
  ]}>
    <article className="attention-task">
      <div className="attention-task-heading">
        <RowIcon tone={tone}>{DOMAIN_ICONS[item.domain]}</RowIcon>
        <div>
          <h3>{item.title}</h3>
          <p>{[item.primaryLabel || domainLabel(item.domain), closed ? stateLabel(item) : item.severity === 'info' ? 'Information' : item.severity === 'critical' ? 'Critical' : 'Warning'].join(' · ')}</p>
        </div>
        <time dateTime={when}>{formatWhen(when)}</time>
      </div>
      {!closed && item.detail ? <p className="attention-detail-text">{item.detail}</p> : null}
      {!closed && firstAction ? <OperatorConsoleActions actions={[firstAction]} reload={props.reload} size="middle" /> : null}
      {props.expanded ? <Modal title={item.title} open footer={null} onCancel={props.onToggle}>
        <div className="attention-detail">
          {item.detail ? <p className="attention-detail-text">{item.detail}</p> : null}
          <OperatorConsoleActions actions={closed ? item.actions : otherActions} reload={props.reload} />
          <FactList technicalTitle="Notification history and source" facts={[
            { label: 'Area', value: domainLabel(item.domain), technical: true },
            { label: 'State', value: stateLabel(item), technical: true },
            { label: 'First seen', value: formatWhen(item.firstSeenAt || item.occurredAt), technical: true },
            { label: 'Last seen', value: formatWhen(item.lastSeenAt || when), technical: true },
            { label: 'Times seen', value: String(item.occurrenceCount), technical: true },
            { label: 'Reference', value: null, copy: item.referenceId ?? undefined, technical: true },
            { label: 'Source', value: null, copy: [item.sourceKind, item.sourceId].filter(Boolean).join(':') || undefined, technical: true },
            { label: 'Notification ID', value: null, copy: item.id, technical: true }
          ]} />
        </div>
      </Modal> : null}
    </article>
  </DirectoryItem>;
}

function notificationPath(basePath: string, input: {
  status: OperatorConsoleNotificationStatus;
  severity: OperatorConsoleNotificationSeverity | undefined;
  domain: OperatorConsoleNotificationDomain | undefined;
  q: string;
}): string {
  const params = new URLSearchParams();
  if (input.status === 'active') params.set('actionableOnly', 'true');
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
