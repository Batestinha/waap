import { PageStatus, useHeaderSlot } from '../../layout/HeaderSlots';
import type { ReactElement } from 'react';
import { installedPluginsPath as PLUGINS_PATH } from '../../../../pluginNavigation';
import { PluginRuntimeActivationPanel } from '../plugins/PluginsPage';
import type { PluginStoreResponse } from '../../types';
import { Button, Collapse, SkinLabel, Space, Typography } from '@m3/ui';
import { useNavigate } from 'react-router-dom';
import { Activity, AlertTriangle, Bell, Database, Puzzle, RefreshCw, Server, Smartphone, Unplug } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { PageActions } from '../../components/PageActions';
import { OperatorConsoleActions } from '../../components/OperatorConsoleActions';
import { EmptyState, EntityRow, RowIcon, Section, StatusLabel, TechnicalDetails, formatWhen, toneForSeverity, type Tone } from '../../components/modern';
import type {
  OperatorConsoleOverviewAction,
  OperatorConsoleOverviewRuntime,
  OperatorConsoleOverviewState
} from '../../types';

const ATTENTION_PATH = '/operator-console/notifications';
const ACTIVITY_PATH = '/operations/activity';
const CONNECTIONS_PATH = '/platform/whatsapp-accounts-providers';
function PluginRuntimeStatus(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'>) {
  const store = usePageData<PluginStoreResponse>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={store}>{data => <PluginRuntimeActivationPanel summary={data.runtimeActivation} />}</AsyncBoundary>;
}

export function OverviewPage(props: RoutedPageProps): ReactElement {
  const state = usePageData<OperatorConsoleOverviewState>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(data) => (
        <OverviewContent
          data={data} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
          reload={() => {
            state.reload();
            void props.runtimeContext.reload();
          }}
        />
      )}
    </AsyncBoundary>
  );
}

function overallTone(status: OperatorConsoleOverviewState['overallStatus']): Tone {
  return status === 'ok' ? 'ok' : status === 'critical' ? 'critical' : status === 'warning' ? 'warning' : 'info';
}

function overallLabel(status: OperatorConsoleOverviewState['overallStatus']): string {
  return status === 'ok' ? 'Everything is working' : status === 'critical' ? 'Something is down' : status === 'warning' ? 'Something needs attention' : 'Checking';
}

function OverviewContent(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'> & { data: OperatorConsoleOverviewState; reload: () => void }): ReactElement {
  const { data } = props;
  const statusBar = useHeaderSlot('status');
  const navigate = useNavigate();
  const summary = data.summary;
  const database = data.health.database;
  const bridge = data.health.runtimeBridge;
  return (
    <div className="m-page diagnostics-page">
      <PageActions secondary={[{ id: 'refresh', label: 'Refresh', icon: <RefreshCw size={17} />, run: props.reload, menu: 'view' }]}
        menu={[
          { key: 'attention', label: data.incidents.length ? `Attention (${data.incidents.length})` : 'Attention',
            icon: <Bell size={16} />, onClick: () => navigate(ATTENTION_PATH) },
          { key: 'activity', label: 'Activity', icon: <Activity size={16} />, onClick: () => navigate(ACTIVITY_PATH) },
        ]} />
      {statusBar ? <PageStatus>{overallLabel(data.overallStatus)} · Checked {formatWhen(data.generatedAt)}</PageStatus> : <Space wrap>
        <StatusLabel tone={overallTone(data.overallStatus)}>{overallLabel(data.overallStatus)}</StatusLabel>
        <Typography.Text type="secondary">Checked {formatWhen(data.generatedAt)}</Typography.Text>
      </Space>}
      {data.incidents.some(incident => incident.severity !== 'info') ? <Section title="Needs attention" flush>
        <div className="m-list diagnostics-list">
          {data.incidents.filter(incident => incident.severity !== 'info').map(incident =>
            <EntityRow key={incident.id} title={incident.title}
              leading={<RowIcon tone={toneForSeverity(incident.severity)}><AlertTriangle size={17} /></RowIcon>}
              subtitle={[incident.primaryLabel, incident.detail].filter(Boolean).join(' · ')} />)}
        </div>
      </Section> : null}
      <Section title="Connections" flush>
        <div className="m-list diagnostics-list">
          <EntityRow leading={<RowIcon tone={database.ok ? 'ok' : 'critical'}><Database size={17} /></RowIcon>}
            title="Database" subtitle={database.ok ? 'Connected' : database.reason ?? (database.connected ? 'Degraded' : 'Unreachable')} />
          <EntityRow leading={<RowIcon tone={bridge.unavailable ? 'warning' : 'ok'}><Unplug size={17} /></RowIcon>}
            title="Bot services" subtitle={bridge.unavailable ? `${bridge.unavailable} unavailable · ${bridge.available} reachable`
              : bridge.available ? 'All bot services reachable' : 'No bot services connected'} />
          <EntityRow leading={<RowIcon tone={summary.whatsappReadyRuntimes < summary.totalRuntimes ? 'warning' : 'ok'}><Smartphone size={17} /></RowIcon>}
            title="WhatsApp" subtitle={`${summary.whatsappReadyRuntimes} of ${summary.totalRuntimes} connected · ${summary.runningRuntimes} running`} to={CONNECTIONS_PATH} />
        </div>
      </Section>
      <OverviewRuntimes runtimes={data.runtimes} reload={props.reload} />
      <OverviewPlugins data={data} />
      <TechnicalDetails title="System counts" items={[
        { label: 'WhatsApp accounts', value: summary.totalAccounts },
        { label: 'Items needing attention', value: summary.actionRequired },
        { label: 'Installed plugins', value: summary.installedPlugins },
        { label: 'Plugin updates', value: summary.pluginUpdates }
      ]} />
      <Collapse destroyOnHidden items={[{key:'runtime', label:'Plugin runtime status',
        children:<PluginRuntimeStatus refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} />}]} />
    </div>
  );
}

function OverviewRuntimes(props: { runtimes: OperatorConsoleOverviewRuntime[]; reload: () => void }): ReactElement {
  const needsAttention = (runtime: OperatorConsoleOverviewRuntime) =>
    !runtime.running || runtime.relinkRequired || runtime.whatsappReady === false || !runtime.bridgeActionsAvailable || Boolean(runtime.lastError);
  const attention = props.runtimes.filter(needsAttention);
  const running = props.runtimes.filter(runtime => !needsAttention(runtime));
  const rows = (items: OperatorConsoleOverviewRuntime[]) => <div className="m-list diagnostics-list">
    {items.map(runtime => <RuntimeRow key={runtime.runtimeBindingId} runtime={runtime} reload={props.reload} />)}
  </div>;
  return <Section title="Bots" flush>
    {attention.length ? rows(attention) : null}
    {running.length ? <details className="diagnostics-disclosure">
      <summary><SkinLabel>Healthy bots</SkinLabel> ({running.length})</summary>
      {rows(running)}
    </details> : null}
    {!props.runtimes.length ? <EmptyState compact icon={<Server size={22} />} title="No bots yet"
      description="Link a WhatsApp account under Accounts to start a bot." /> : null}
  </Section>;
}

function RuntimeRow(props: { runtime: OperatorConsoleOverviewRuntime; reload: () => void }): ReactElement {
  const runtime = props.runtime;
  const actions: OperatorConsoleOverviewAction[] = [
    ...(runtime.lifecycleActionsAvailable ? [{
      kind: 'request',
      label: runtime.running ? 'Restart' : 'Start',
      method: 'POST',
      path: `/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}/${runtime.running ? 'restart' : 'start'}`,
      icon: runtime.running ? 'restart' : 'play',
      confirm: runtime.running
    } satisfies OperatorConsoleOverviewAction] : []),
    { kind: 'navigate', label: 'Open', path: `${CONNECTIONS_PATH}?${new URLSearchParams({ runtimeBindingId: runtime.runtimeBindingId })}`, icon: 'eye' }
  ];
  const whatsapp = runtime.whatsappReady === null ? 'WhatsApp status unknown'
    : runtime.whatsappReady ? 'WhatsApp connected' : 'WhatsApp not connected';
  return (
    <EntityRow
      leading={<RowIcon tone={runtime.running ? 'neutral' : 'warning'}><Smartphone size={18} /></RowIcon>}
      title={runtime.whatsAppAccountLabel || runtime.label}
      subtitle={[
        runtime.running ? 'Running' : 'Stopped',
        whatsapp,
        !runtime.bridgeActionsAvailable ? 'Bot service unavailable' : null,
        runtime.lastError || (runtime.relinkRequired ? 'The primary device needs to be linked again'
          : runtime.lastReadyAt ? `Last connected ${formatWhen(runtime.lastReadyAt)}` : null),
        !runtime.lifecycleActionsAvailable ? 'Runs under host release control' : null
      ].filter(Boolean).join(' · ')}
      trailing={<OperatorConsoleActions actions={actions} reload={props.reload} confirmationDescription="The bot disconnects for a few seconds while it restarts." />}
    />
  );
}

function OverviewPlugins(props: { data: OperatorConsoleOverviewState }): ReactElement {
  const plugins = props.data.plugins;
  const rows = plugins.rows.filter(plugin => plugin.updateAvailable || !plugin.compatible).slice(0, 8);
  const issues = [
    plugins.registryIssues ? `${plugins.registryIssues} plugin source ${plugins.registryIssues === 1 ? 'problem' : 'problems'}` : null,
    plugins.incompatible ? `${plugins.incompatible} incompatible` : null,
    plugins.skippedRuntimePlugins ? `${plugins.skippedRuntimePlugins} not loaded` : null
  ].filter(Boolean);
  return (
    <Section
      title="Plugins" flush
      description={issues.length ? issues.join(' · ') : `${plugins.installed} installed. ${plugins.updatesAvailable ? `${plugins.updatesAvailable} can be updated.` : 'Nothing to update.'}`}
      actions={<Button icon={<Puzzle size={15} />} href={PLUGINS_PATH}>Open plugins</Button>}
    >
      {rows.length ? (
        <div className="m-list">
          {rows.map((plugin) => (
            <EntityRow
              key={plugin.pluginId}
              leading={<RowIcon tone={plugin.compatible ? 'info' : 'critical'}><Puzzle size={18} /></RowIcon>}
              title={plugin.name}
              subtitle={[!plugin.compatible ? 'Incompatible version' : null, plugin.updateAvailable ? 'Update available' : null, plugin.dangerousActions ? 'Extra permissions' : null].filter(Boolean).join(' · ')}
            />
          ))}
        </div>
      ) : null}
    </Section>
  );
}
