import { useFeedback, Alert, Button, DirectoryItem, DrawerPanel, ActionMenu, DialogPanel, ComboBox, Space } from "#ui";
import { ActionIcon } from '../../components/ActionIcon';
import { attentionEmpty } from '../../components/reviewState';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { AlertTriangle, BellOff, Archive, Database, KeyRound, Puzzle, RotateCw, Server, Smartphone } from "../../components/ActionSymbols";
import { Check, Settings } from "#ui/icons";
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { NOTIFICATIONS_CHANGED, notificationsChanged } from '../../api/notificationEvents';
import { PageSearch } from '../../components/PageSearch';
import { attentionHealth } from '../overview/healthSummary';
import { HealthPanel, useHealth } from '../overview/HealthPanel';
import { NotificationPreferences } from './NotificationPreferences';
import type { AsyncState } from '../../components/AsyncState';
import { ApiError, api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorConsoleActions } from '../../components/OperatorConsoleActions';
import { EmptyState, FactList, RowIcon, StatusLabel, formatWhen, toneForSeverity, useIsPhone } from '../../components/modern';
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
  const [healthRefresh, setHealthRefresh] = useState(0);
  const health = useHealth(props.refreshKey + healthRefresh, props.onAuthLost);
  const overview = health.error || health.loading ? null : health.data;
  const healthStatus = attentionHealth(overview, Boolean(health.error), props.runtimeContext.state?.bots);
  const listed = state.data || state.error
    ? (state.data?.notifications ?? []).filter(item => !item.dismissedAt && !item.resolvedAt && !item.archivedAt).map(item => item.sourceId)
    : undefined;
  return (<>
    <AsyncBoundary state={state}>
      {(data) => (
        <NotificationCenterContent
          health={healthStatus}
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
            setHealthRefresh(value => value + 1);
            void props.runtimeContext.reload();
          }}
        />
      )}
    </AsyncBoundary>
    <div className="m-page attention-health">
      <HealthPanel healthStatus={healthStatus} state={health} focused={params.get('focus') === 'health'} listed={listed} refreshKey={props.refreshKey + healthRefresh}
        onAuthLost={props.onAuthLost} reloadRuntimes={() => { setHealthRefresh(value => value + 1); void props.runtimeContext.reload(); }} />
    </div>
  </>);
}

function NotificationCenterContent(props: {
  health: string;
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
  const { toast } = useFeedback();
  const refreshing = useRef(false);
  useEffect(() => {
    if (refreshing.current && props.fresh) {
      refreshing.current = false;
      toast.success('Notifications updated');
    }
  }, [props.data, props.fresh, toast]);
  const phone = useIsPhone();
  const [params, setParams] = useSearchParams();
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const summaryRef = useRef<HTMLDivElement>(null);
  const summaryDescriptionId = useId();
  const [announcement, setAnnouncement] = useState<{ message: string }>();
  useLayoutEffect(() => {
    if (announcement) summaryRef.current?.focus();
  }, [announcement]);
  const changed = (dismissed: boolean) => {
    setAnnouncement({ message: dismissed ? 'Notification dismissed' : 'Notification restored' });
  };
  const requested = params.get('notification');
  const quiet = props.data.notifications.filter(item => item.dismissedAt || item.resolvedAt || item.archivedAt || item.severity === 'info');
  const todo = props.data.notifications.filter(item => !quiet.includes(item));
  const showTask = (item: OperatorConsoleNotification) => <NotificationTask key={item.id} notification={item} changed={changed}
    expanded={requested === item.id} onToggle={() => select(requested === item.id ? null : item.id)} reload={props.reload} />;
  const select = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('notification', id); else next.delete('notification');
    setParams(next);
  };
  const quietHistory = (render: (item: OperatorConsoleNotification) => ReactElement) =>
    <details className="attention-history pref-expander"
      open={(props.status !== 'active' || quiet.some(item => item.id === requested)) || undefined}>
      <summary><>Quiet and Past Notifications</>{quiet.length ? ` (${quiet.length})` : ''}</summary>
      {quiet.length ? <div className="attention-tasks">{quiet.map(render)}</div> : null}
    </details>;
  const markAllRead = async () => {
    try {
      await api('/api/v1/operator-console/notifications/read-all', { method: 'POST', bodyJson: {} });
      notificationsChanged();
      props.reload();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  const summary = props.data.summary;
  const moreFilters = (props.severity ? 1 : 0) + (props.domain ? 1 : 0);
  const filtered = Boolean(moreFilters || props.query.trim());
  const title = attentionEmpty(props.status, filtered, summary.active, props.fresh);
  const clear = () => {
    props.setQuery(''); props.setSeverity(undefined); props.setDomain(undefined); select(null);
  };
  const filterActions = [
    { key: 'filters', label: moreFilters ? `Filters (${moreFilters})` : 'Filters', onClick: () => setFiltersOpen(true) },
    ...(filtered ? [{ key: 'clear', label: 'Clear Filters', onClick: clear }] : []),
    ...(props.status !== 'active' ? [{ key: 'open', label: 'Show open tasks', onClick: () => props.setStatus('active') }] : []),
  ];
  const readAction = { key: 'read', label: 'Mark All Read', icon: <ActionIcon name="mark-all-read" />, disabled: !summary.unread, onClick: () => void markAllRead() };
  const settings = props.preferencesApiPath ? [{
    key: 'settings', label: 'Notification Settings', icon: <Settings size={16} />, onClick: () => setPreferencesOpen(true),
  }] : [];
  const loadMore = props.data.nextCursor ? <Button onClick={props.loadMore}>Load more</Button> : null;
  const criticalCount = summary.critical ? `${summary.critical} critical` : props.fresh ? '0 critical notifications' : 'Checking critical alerts';
  const warningCount = props.health && !summary.warning ? null : `${summary.warning} ${summary.warning === 1 ? 'warning' : 'warnings'}`;
  const unreadCount = `${summary.unread} unread`;
  const updated = `Updated ${formatWhen(props.data.generatedAt)}`;
  return (
    <div className="m-page attention-page">
      {summary.collection?.stale ? <Alert tone="warning" withIcon title="Some sources are delayed" detail={summary.collection.message} /> : null}
      <PageSearch query={props.query} onQuery={props.setQuery} label="Search alerts"
        actions={<>
          <Button variant="text" icon={<ActionIcon name="refresh" />} onClick={() => { refreshing.current = true; props.reload(); }} aria-label="Refresh" />
          <ActionMenu actions={[...filterActions, readAction, ...settings]}><Button variant="text" icon={<ActionIcon name="overflow" />} aria-label="Attention options" /></ActionMenu>
        </>} />
      {filtersOpen && <DialogPanel title="Filter Notifications" open onDismiss={() => setFiltersOpen(false)}>
        <Space direction="vertical">
          <ComboBox value={props.status} onChange={props.setStatus} options={STATUS_OPTIONS} aria-label="Notification status" />
          <ComboBox clearable value={props.severity} onChange={props.setSeverity} options={SEVERITY_OPTIONS} placeholder="Any severity" aria-label="Severity" />
          <ComboBox clearable value={props.domain} onChange={props.setDomain} options={DOMAIN_OPTIONS} placeholder="Any area" aria-label="Area" />
        </Space>
      </DialogPanel>}
      <div tabIndex={-1} ref={summaryRef} role="group" aria-label="Attention summary" aria-describedby={summaryDescriptionId}>
        <span id={summaryDescriptionId} hidden>
          {[announcement?.message, props.health, criticalCount, warningCount, unreadCount, updated].filter(Boolean).join(". ")}
        </span>
        <Space aria-hidden="true" wrap>
          <StatusLabel tone={summary.critical ? 'critical' : props.fresh ? 'ok' : 'neutral'}>{criticalCount}</StatusLabel>
          {props.health && <StatusLabel tone="warning">{props.health}</StatusLabel>}
          {warningCount && <StatusLabel tone="warning">{warningCount}</StatusLabel>}
          <StatusLabel tone={summary.unread ? 'info' : 'neutral'}>{unreadCount}</StatusLabel>
          {filtered && props.health && !props.data.notifications.length && <Button onClick={clear}>Clear Filters</Button>}
        </Space>
      </div>
      <>
        {todo.length > 0 && <section className="attention-tasks" aria-label="Needs attention">{todo.map(showTask)}</section>}
        {!props.data.notifications.length && !props.health && props.fresh && <EmptyState compact icon={<BellOff size={22} />} title={title}
          action={filtered ? <Button onClick={clear}>Clear Filters</Button> : undefined} />}
        {quietHistory(showTask)}
        {loadMore}
      </>
      <DrawerPanel title="Notification Settings" open={preferencesOpen} onDismiss={() => setPreferencesOpen(false)} width={phone ? '100%' : 560} unmountOnClose>
        <NotificationPreferences apiPath={props.preferencesApiPath} />
      </DrawerPanel>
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
  changed: (dismissed: boolean) => void;
  notification: OperatorConsoleNotification; expanded: boolean; onToggle: () => void; reload: () => void;
}): ReactElement {
  const { toast } = useFeedback();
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
      if (typeof body.dismissed === 'boolean') props.changed(body.dismissed);
      notificationsChanged();
      props.reload();
    } catch (error) {
      toast.error(errorMessage(error));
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
      {props.expanded ? <DialogPanel title={item.title} open onDismiss={props.onToggle}>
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
      </DialogPanel> : null}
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
