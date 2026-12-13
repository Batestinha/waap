import { attentionEmpty } from '../../components/reviewState';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Drawer, Segmented, Select, Space, Typography } from '@m3/ui';
import { AlertTriangle, BellOff, Archive, Check, CheckCheck, Database, Eye, KeyRound, Puzzle, RefreshCw, RotateCw, Server, Settings, Smartphone } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { NOTIFICATIONS_CHANGED, notificationsChanged } from '../../api/notificationEvents';
import { NotificationPreferences } from './NotificationPreferences';
import type { AsyncState } from '../../components/AsyncState';
import { ApiError, api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorConsoleActions } from '../../components/OperatorConsoleActions';
import { DetailBody, DetailHeader, EmptyState, EntityRow, FactList, FilterBar, RailHeader, RailList, RowIcon, SplitWorkspace, StatusLabel, Toolbar, formatWhen, toneForSeverity, useIsPhone } from '../../components/modern';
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
  const [params, setParams] = useSearchParams();
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const requested = params.get('notification');
  const selected = props.data.notifications.find(item => item.id === requested)
    ?? (!phone ? props.data.notifications[0] : undefined);
  const select = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('notification', id); else next.delete('notification');
    setParams(next);
  };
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
  const title = attentionEmpty(props.status, filtered, summary.active, props.fresh);
  const clear = () => {
    props.setQuery(''); props.setSeverity(undefined); props.setDomain(undefined); select(null);
  };
  return (
    <div className="m-page attention-page">
      {summary.collection?.stale ? <Alert type="warning" showIcon message="Some sources are delayed" description={summary.collection.message} /> : null}
      <Toolbar
        start={<>
          <StatusLabel tone={summary.critical ? 'critical' : props.fresh ? 'ok' : 'neutral'}>{!summary.critical && !props.fresh ? 'Checking critical alerts' : summary.critical ? `${summary.critical} critical` : 'Nothing critical'}</StatusLabel>
          <StatusLabel tone={summary.warning ? 'warning' : 'neutral'}>{summary.warning} {summary.warning === 1 ? 'warning' : 'warnings'}</StatusLabel>
          <StatusLabel tone={summary.unread ? 'info' : 'neutral'}>{summary.unread} unread</StatusLabel>
          <Typography.Text type="secondary">Updated {formatWhen(props.data.generatedAt)}</Typography.Text>
        </>}
        end={<>
          {props.preferencesApiPath ? <Button icon={<Settings size={15} />} onClick={() => setPreferencesOpen(true)} aria-label="Notification settings"><span className="m-label">Notification settings</span></Button> : null}
          <Button icon={<CheckCheck size={15} />} onClick={() => void markAllRead()} disabled={!summary.unread} aria-label="Mark all read"><span className="m-label">Mark all read</span></Button>
          <Button icon={<RefreshCw size={15} />} onClick={props.reload} aria-label="Refresh" />
        </>}
      />
      <SplitWorkspace
        className="attention-split"
        railWidth={400}
        hasDetail={Boolean(phone && selected)}
        rail={<>
          <RailHeader title="Attention">
            <FilterBar
              query={props.query}
              onQuery={props.setQuery}
              placeholder="Search alerts"
              primary={<Segmented size="small" value={props.status} options={STATUS_OPTIONS} onChange={(value) => props.setStatus(value as OperatorConsoleNotificationStatus)} />}
              activeMore={moreFilters}
              more={<>
                <Select allowClear size="small" value={props.severity} onChange={(value) => props.setSeverity(value)} options={SEVERITY_OPTIONS} placeholder="Any severity" aria-label="Severity" />
                <Select allowClear size="small" value={props.domain} onChange={(value) => props.setDomain(value)} options={DOMAIN_OPTIONS} placeholder="Any area" aria-label="Area" />
              </>}
            />
          </RailHeader>
          <RailList label="Notifications">
            {props.data.notifications.length ? props.data.notifications.map(item => <NotificationRow key={item.id} notification={item} selected={item.id === selected?.id} onSelect={() => select(item.id)} />)
              : <EmptyState compact icon={<BellOff size={22} />} title={title}
                  action={filtered ? <Button onClick={clear}>Clear filters</Button> : undefined} />}
            {props.data.nextCursor ? <div className="attention-more"><Button block onClick={props.loadMore}>Load more</Button></div> : null}
          </RailList>
        </>}
        detail={selected ? <NotificationDetail notification={selected} reload={props.reload} onBack={phone ? () => select(null) : undefined} />
          : props.data.notifications.length ? <EmptyState icon={<Eye size={22} />} title="Pick an item" description="Select a notification to see what happened and what to do next." />
          : <EmptyState icon={title === 'All clear' ? <Check size={22}/> : <BellOff size={22}/>} title={title} />}
      />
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

function NotificationRow(props: { notification: OperatorConsoleNotification; selected: boolean; onSelect: () => void }): ReactElement {
  const item = props.notification;
  const tone = toneForSeverity(item.severity);
  return <EntityRow
    selected={props.selected}
    tone={tone}
    onClick={props.onSelect}
    className={item.readAt ? 'attention-read' : 'attention-unread'}
    leading={<RowIcon tone={tone}>{DOMAIN_ICONS[item.domain] ?? <AlertTriangle size={18} />}</RowIcon>}
    title={item.title}
    meta={<time dateTime={item.lastOccurredAt || item.occurredAt}>{formatWhen(item.lastOccurredAt || item.occurredAt)}</time>}
    subtitle={[item.primaryLabel, domainLabel(item.domain), item.occurrenceCount > 1 ? `${item.occurrenceCount} times` : null].filter(Boolean).join(' · ')}
  />;
}

function NotificationDetail(props: { notification: OperatorConsoleNotification; reload: () => void; onBack?: (() => void) | undefined }): ReactElement {
  const { message } = App.useApp();
  const item = props.notification;
  const update = async (body: Record<string, unknown>) => {
    try {
      await api(`/api/v1/operator-console/notifications/${encodeURIComponent(item.id)}`, { method: 'PATCH', bodyJson: body });
      notificationsChanged();
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const read = Boolean(item.readAt);
  const closed = Boolean(item.dismissedAt || item.resolvedAt);
  const tone = toneForSeverity(item.severity);
  return <>
    <DetailHeader
      onBack={props.onBack}
      backLabel="Back to attention"
      leading={<RowIcon tone={tone}>{DOMAIN_ICONS[item.domain] ?? <AlertTriangle size={18} />}</RowIcon>}
      title={item.title}
      subtitle={<><StatusLabel tone={tone}>{item.severity === 'critical' ? 'Critical' : item.severity === 'warning' ? 'Warning' : 'Information'}</StatusLabel><span>{domainLabel(item.domain)}</span><span>{stateLabel(item)}</span></>}
    />
    <DetailBody>
      <section className="attention-detail">
        <p className="attention-detail-text">{item.detail}</p>
        <Space wrap size="small" className="attention-detail-actions">
          <OperatorConsoleActions actions={item.actions} reload={props.reload} size="middle" className="attention-source-actions" />
          {!read && !closed ? <Button icon={<Check size={15} />} onClick={() => void update({ read: true })}>Mark read</Button> : null}
          {closed ? <Button icon={<RotateCw size={15} />} onClick={() => void update({ dismissed: false, resolved: false })}>Restore</Button>
            : <Button icon={<Archive size={15} />} onClick={() => void update({ dismissed: true })}>Dismiss</Button>}
        </Space>
      </section>
      <FactList facts={[
        { label: 'Affects', value: item.primaryLabel },
        { label: 'First seen', value: formatWhen(item.firstSeenAt || item.occurredAt) },
        { label: 'Last seen', value: formatWhen(item.lastSeenAt || item.lastOccurredAt) },
        { label: 'Times seen', value: item.occurrenceCount > 1 ? String(item.occurrenceCount) : null },
        { label: 'Reference', value: null, copy: item.referenceId ?? undefined, technical: true },
        { label: 'Source', value: null, copy: [item.sourceKind, item.sourceId].filter(Boolean).join(':') || undefined, technical: true },
        { label: 'Notification ID', value: null, copy: item.id, technical: true }
      ]} />
    </DetailBody>
  </>;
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
