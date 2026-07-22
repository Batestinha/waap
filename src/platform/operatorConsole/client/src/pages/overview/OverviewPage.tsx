import type { ReactElement, ReactNode } from 'react';
import { Alert, App, Button, Empty, Popconfirm, Space, Tag, Tooltip, Typography } from 'antd';
import { ExternalLink, Eye, Play, RefreshCw, RotateCw, Settings, Square } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { StatusTag } from '../../components/StatusTag';
import type {
  OperatorConsoleOverviewAction,
  OperatorConsoleOverviewActionIcon,
  OperatorConsoleOverviewAuditEvent,
  OperatorConsoleOverviewIncident,
  OperatorConsoleOverviewRuntime,
  OperatorConsoleOverviewState
} from '../../types';

export function OverviewPage(props: RoutedPageProps): ReactElement {
  const state = usePageData<OperatorConsoleOverviewState>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(data) => (
        <OverviewContent
          data={data}
          reload={() => {
            state.reload();
            void props.runtimeContext.reload();
          }}
        />
      )}
    </AsyncBoundary>
  );
}

function OverviewContent(props: { data: OperatorConsoleOverviewState; reload: () => void }): ReactElement {
  return (
    <Space direction="vertical" size="large" className="overview-page full-width">
      <div className="overview-toolbar">
        <Space wrap size="small">
          <StatusTag value={statusLabel(props.data.overallStatus)} positive={['healthy']} negative={['critical']} />
          <Typography.Text type="secondary">Updated {formatTimestamp(props.data.generatedAt)}</Typography.Text>
        </Space>
        <Button icon={<RefreshCw size={15} />} onClick={props.reload}>Refresh</Button>
      </div>
      <OverviewMetrics data={props.data} />
      <OverviewIncidents incidents={props.data.incidents} reload={props.reload} />
      <div className="overview-grid overview-grid-two">
        <OverviewRuntimes runtimes={props.data.runtimes} reload={props.reload} />
        <OverviewPlugins data={props.data} />
      </div>
      <OverviewActivity events={props.data.recentActivity} />
    </Space>
  );
}

function OverviewMetrics(props: { data: OperatorConsoleOverviewState }): ReactElement {
  const databaseStatus = props.data.health.database.ok ? 'ready' : props.data.health.database.reason;
  return (
    <section className="overview-metric-grid" aria-label="Overview summary">
      <Metric label="Accounts" value={props.data.summary.totalAccounts} detail={`${props.data.summary.totalRuntimes} runtimes`} />
      <Metric label="Running" value={`${props.data.summary.runningRuntimes}/${props.data.summary.totalRuntimes}`} detail={`${props.data.summary.whatsappReadyRuntimes} WhatsApp ready`} />
      <Metric label="Action Required" value={props.data.summary.actionRequired} detail={`${props.data.incidents.length} total signals`} tone={props.data.summary.actionRequired ? 'warning' : 'ok'} />
      <Metric label="Plugins" value={props.data.summary.installedPlugins} detail={`${props.data.summary.pluginUpdates} updates`} tone={props.data.summary.pluginUpdates ? 'info' : 'default'} />
      <Metric label="Database" value={databaseStatus} detail={props.data.health.database.connected ? 'connected' : 'unreachable'} tone={props.data.health.database.ok ? 'ok' : 'critical'} />
      <Metric label="Bridge" value={props.data.health.runtimeBridge.available} detail={`${props.data.health.runtimeBridge.unavailable} unavailable`} tone={props.data.health.runtimeBridge.unavailable ? 'warning' : 'ok'} />
    </section>
  );
}

function Metric(props: { label: string; value: ReactNode; detail: string; tone?: 'default' | 'ok' | 'info' | 'warning' | 'critical' }): ReactElement {
  return (
    <div className={`overview-metric overview-metric-${props.tone ?? 'default'}`}>
      <Typography.Text type="secondary">{props.label}</Typography.Text>
      <div className="overview-metric-value">{props.value}</div>
      <Typography.Text type="secondary">{props.detail}</Typography.Text>
    </div>
  );
}

function OverviewIncidents(props: { incidents: OperatorConsoleOverviewIncident[]; reload: () => void }): ReactElement {
  return (
    <section className="overview-section">
      <SectionHeader title="Needs Attention" detail={`${props.incidents.length} items`} />
      {props.incidents.length ? (
        <div className="overview-incident-list">
          {props.incidents.map((incident) => <IncidentItem key={incident.id} incident={incident} reload={props.reload} />)}
        </div>
      ) : (
        <Alert type="success" showIcon message="No attention items detected." />
      )}
    </section>
  );
}

function IncidentItem(props: { incident: OperatorConsoleOverviewIncident; reload: () => void }): ReactElement {
  return (
    <article className={`overview-incident overview-incident-${props.incident.severity}`}>
      <div className="overview-item-main">
        <Space size="small" wrap>
          <SeverityTag severity={props.incident.severity} />
          <Tag>{props.incident.domain}</Tag>
          {props.incident.primaryLabel ? <Typography.Text strong>{props.incident.primaryLabel}</Typography.Text> : null}
        </Space>
        <Typography.Title level={5}>{props.incident.title}</Typography.Title>
        <Typography.Paragraph type="secondary">{props.incident.detail}</Typography.Paragraph>
        {props.incident.referenceId ? <Typography.Text code copyable>{props.incident.referenceId}</Typography.Text> : null}
      </div>
      <OverviewActions actions={props.incident.actions} reload={props.reload} />
    </article>
  );
}

function OverviewRuntimes(props: { runtimes: OperatorConsoleOverviewRuntime[]; reload: () => void }): ReactElement {
  return (
    <section className="overview-section">
      <SectionHeader title="Bot Runtimes" detail={`${props.runtimes.length} configured`} />
      {props.runtimes.length ? (
        <div className="overview-runtime-list">
          {props.runtimes.map((runtime) => <RuntimeRow key={runtime.runtimeBindingId} runtime={runtime} reload={props.reload} />)}
        </div>
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No runtimes configured" />
      )}
    </section>
  );
}

function RuntimeRow(props: { runtime: OperatorConsoleOverviewRuntime; reload: () => void }): ReactElement {
  const actions: OperatorConsoleOverviewAction[] = [
    {
      kind: 'request',
      label: props.runtime.running ? 'Restart' : 'Start',
      method: 'POST',
      path: `/api/v1/runtimes/${encodeURIComponent(props.runtime.envFile)}/${props.runtime.running ? 'restart' : 'start'}`,
      icon: props.runtime.running ? 'restart' : 'play',
      confirm: props.runtime.running
    },
    {
      kind: 'navigate',
      label: 'Inspect',
      path: '/platform/whatsapp-accounts-providers',
      icon: 'eye'
    }
  ];
  return (
    <article className="overview-runtime-row">
      <div className="overview-item-main">
        <Typography.Text strong>{props.runtime.label}</Typography.Text>
        <Typography.Text type="secondary">{props.runtime.whatsAppAccountLabel}</Typography.Text>
        <Space size={[4, 4]} wrap>
          <StatusTag value={props.runtime.running ? 'running' : 'stopped'} />
          <StatusTag value={props.runtime.whatsappReady ? 'ready' : props.runtime.whatsappEnabled ? 'not ready' : 'disabled'} positive={['ready']} negative={['not ready', 'stopped']} />
          <StatusTag value={props.runtime.bridgeActionsAvailable ? 'bridge available' : 'bridge unavailable'} positive={['bridge available']} negative={['bridge unavailable']} />
        </Space>
        {props.runtime.lastError ? <Typography.Text type="danger">{props.runtime.lastError}</Typography.Text> : null}
        <Typography.Text code copyable>{props.runtime.runtimeBindingId}</Typography.Text>
      </div>
      <OverviewActions actions={actions} reload={props.reload} />
    </article>
  );
}

function OverviewPlugins(props: { data: OperatorConsoleOverviewState }): ReactElement {
  const rows = props.data.plugins.rows.slice(0, 6);
  return (
    <section className="overview-section">
      <SectionHeader
        title="Plugins"
        detail={`${props.data.plugins.installed} installed, ${props.data.plugins.updatesAvailable} updates`}
        action={{ kind: 'navigate', label: 'Open plugins', path: '/plugins/wabs', icon: 'settings' }}
      />
      <div className="overview-plugin-summary">
        <CountTag count={props.data.plugins.registryIssues} singular="registry issue" plural="registry issues" negative />
        <CountTag count={props.data.plugins.incompatible} singular="incompatible" plural="incompatible" negative />
        <CountTag count={props.data.plugins.skippedRuntimePlugins} singular="skipped" plural="skipped" negative />
        <CountTag count={props.data.plugins.dangerousInstalled} singular="elevated" plural="elevated" />
      </div>
      {rows.length ? (
        <div className="overview-plugin-list">
          {rows.map((plugin) => (
            <div key={plugin.pluginId} className="overview-plugin-row">
              <div className="overview-item-main">
                <Typography.Text strong>{plugin.name}</Typography.Text>
                <Typography.Text code copyable>{plugin.pluginId}</Typography.Text>
              </div>
              <Space size={[4, 4]} wrap>
                <StatusTag value={plugin.installed ? 'installed' : 'available'} positive={['installed']} />
                {plugin.updateAvailable ? <StatusTag value="update" /> : null}
                {!plugin.compatible ? <StatusTag value="incompatible" negative={['incompatible']} /> : null}
              </Space>
            </div>
          ))}
        </div>
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No plugin signals" />
      )}
    </section>
  );
}

function OverviewActivity(props: { events: OperatorConsoleOverviewAuditEvent[] }): ReactElement {
  return (
    <section className="overview-section">
      <SectionHeader title="Recent Operator Activity" detail={`${props.events.length} events`} />
      {props.events.length ? (
        <div className="overview-activity-list">
          {props.events.map((event) => (
            <article key={event.id} className="overview-activity-row">
              <div className="overview-item-main">
                <Typography.Text strong>{event.action}</Typography.Text>
                <Typography.Text type="secondary">{event.actorLabel} · {formatTimestamp(event.createdAt)}</Typography.Text>
                {[event.targetLabel, event.scopeLabel, event.groupLabel].filter(Boolean).length ? (
                  <Space size={[4, 4]} wrap>
                    {[event.targetLabel, event.scopeLabel, event.groupLabel].filter(Boolean).map((label) => <Tag key={String(label)}>{label}</Tag>)}
                  </Space>
                ) : null}
              </div>
              <Typography.Text code copyable>{event.id}</Typography.Text>
            </article>
          ))}
        </div>
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No recent activity" />
      )}
    </section>
  );
}

function SectionHeader(props: { title: string; detail: string; action?: OperatorConsoleOverviewAction | undefined }): ReactElement {
  return (
    <div className="overview-section-header">
      <div>
        <Typography.Title level={4}>{props.title}</Typography.Title>
        <Typography.Text type="secondary">{props.detail}</Typography.Text>
      </div>
      {props.action ? <OverviewActions actions={[props.action]} reload={() => undefined} /> : null}
    </div>
  );
}

function OverviewActions(props: { actions: OperatorConsoleOverviewAction[]; reload: () => void }): ReactElement | null {
  const navigate = useNavigate();
  const { message } = App.useApp();
  if (!props.actions.length) {
    return null;
  }
  const run = async (action: Extract<OperatorConsoleOverviewAction, { kind: 'request' }>) => {
    try {
      await api(action.path, { method: action.method, bodyJson: {} });
      message.success(`${action.label} completed.`);
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Space wrap size="small" className="overview-actions">
      {props.actions.map((action) => {
        const button = (
          <Button
            key={`${action.kind}-${action.label}-${action.path}`}
            size="small"
            icon={actionIcon(action.icon)}
            onClick={() => {
              if (action.kind === 'navigate') {
                navigate(action.path);
                return;
              }
              if (!action.confirm) {
                void run(action);
              }
            }}
          >
            {action.label}
          </Button>
        );
        if (action.kind === 'request' && action.confirm) {
          return (
            <Popconfirm
              key={`${action.kind}-${action.label}-${action.path}`}
              title={action.label}
              description="Confirm this runtime action."
              okText="Run"
              onConfirm={() => void run(action)}
            >
              {button}
            </Popconfirm>
          );
        }
        return button;
      })}
    </Space>
  );
}

function SeverityTag(props: { severity: OperatorConsoleOverviewIncident['severity'] }): ReactElement {
  const color = props.severity === 'critical' ? 'red' : props.severity === 'warning' ? 'gold' : 'blue';
  return <Tag color={color}>{props.severity}</Tag>;
}

function CountTag(props: { count: number; singular: string; plural: string; negative?: boolean | undefined }): ReactElement {
  const label = `${props.count} ${props.count === 1 ? props.singular : props.plural}`;
  return (
    <StatusTag
      value={label}
      positive={[`0 ${props.plural}`]}
      negative={props.negative && props.count > 0 ? [label] : []}
    />
  );
}

function actionIcon(icon: OperatorConsoleOverviewActionIcon): ReactElement {
  const size = 15;
  const icons = {
    eye: <Eye size={size} />,
    settings: <Settings size={size} />,
    play: <Play size={size} />,
    stop: <Square size={size} />,
    restart: <RotateCw size={size} />,
    refresh: <RefreshCw size={size} />,
    external: <ExternalLink size={size} />
  } satisfies Record<OperatorConsoleOverviewActionIcon, ReactElement>;
  return (
    <Tooltip title={iconLabel(icon)}>
      {icons[icon]}
    </Tooltip>
  );
}

function iconLabel(icon: OperatorConsoleOverviewActionIcon): string {
  return icon === 'eye'
    ? 'Inspect'
    : icon === 'settings'
      ? 'Settings'
      : icon === 'play'
        ? 'Start'
        : icon === 'stop'
          ? 'Stop'
          : icon === 'restart'
            ? 'Restart'
            : icon === 'refresh'
              ? 'Refresh'
              : 'Open';
}

function statusLabel(status: OperatorConsoleOverviewState['overallStatus']): string {
  if (status === 'ok') {
    return 'healthy';
  }
  return status;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) {
    return value;
  }
  return date.toLocaleString();
}
