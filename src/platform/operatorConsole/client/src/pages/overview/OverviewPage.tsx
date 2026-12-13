import type { ReactElement } from 'react';
import { installedPluginsPath as PLUGINS_PATH } from '../../../../pluginNavigation';
import { PluginRuntimeActivationPanel } from '../plugins/PluginsPage';
import type { PluginStoreResponse } from '../../types';
import { Button, Collapse, Typography } from '@m3/ui';
import { Activity, AlertTriangle, Bell, Database, Puzzle, RefreshCw, Server, Smartphone, Unplug } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorConsoleActions } from '../../components/OperatorConsoleActions';
import { EmptyState, EntityRow, MetricGrid, MetricTile, RowIcon, Section, StatusLabel, Toolbar, formatWhen, type Tone } from '../../components/modern';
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
  const summary = data.summary;
  const database = data.health.database;
  const bridge = data.health.runtimeBridge;
  return (
    <div className="m-page diagnostics-page">
      <Toolbar
        start={<>
          <StatusLabel tone={overallTone(data.overallStatus)}>{overallLabel(data.overallStatus)}</StatusLabel>
          <Typography.Text type="secondary">Checked {formatWhen(data.generatedAt)}</Typography.Text>
        </>}
        end={<>
          <Button icon={<Bell size={15} />} href={ATTENTION_PATH}>
            <span className="m-label">Attention</span>{data.incidents.length ? ` (${data.incidents.length})` : ''}
          </Button>
          <Button icon={<Activity size={15} />} href={ACTIVITY_PATH} aria-label="Activity"><span className="m-label">Activity</span></Button>
          <Button icon={<RefreshCw size={15} />} onClick={props.reload} aria-label="Refresh" />
        </>}
      />
      <MetricGrid label="Health summary">
        <MetricTile icon={<Smartphone size={15} />} label="WhatsApp accounts" value={summary.totalAccounts}
          detail={`${summary.whatsappReadyRuntimes} of ${summary.totalRuntimes} ${summary.totalRuntimes === 1 ? 'bot' : 'bots'} connected`}
          tone={summary.whatsappReadyRuntimes < summary.totalRuntimes ? 'warning' : 'ok'} to={CONNECTIONS_PATH} />
        <MetricTile icon={<Server size={15} />} label="Bots running" value={`${summary.runningRuntimes} of ${summary.totalRuntimes}`}
          detail={summary.runningRuntimes < summary.totalRuntimes ? 'Some bots are stopped' : 'All bots are running'}
          tone={summary.runningRuntimes < summary.totalRuntimes ? 'warning' : 'ok'} />
        <MetricTile icon={<AlertTriangle size={15} />} label="Needs attention" value={summary.actionRequired}
          detail={summary.actionRequired ? 'Open Attention for the next step' : 'Nothing to do'}
          tone={summary.actionRequired ? 'warning' : 'ok'} to={ATTENTION_PATH} />
        <MetricTile icon={<Puzzle size={15} />} label="Plugins" value={summary.installedPlugins}
          detail={summary.pluginUpdates ? `${summary.pluginUpdates} ${summary.pluginUpdates === 1 ? 'update' : 'updates'} available` : 'All up to date'}
          tone={summary.pluginUpdates ? 'info' : 'ok'} to={PLUGINS_PATH} />
        <MetricTile icon={<Database size={15} />} label="Database" value={database.ok ? 'Ready' : database.connected ? 'Degraded' : 'Unreachable'}
          detail={database.ok ? 'Connected' : database.reason} tone={database.ok ? 'ok' : 'critical'} />
        <MetricTile icon={<Unplug size={15} />} label="Bot connection" value={bridge.unavailable ? `${bridge.unavailable} offline` : 'Online'}
          detail={`${bridge.available} of ${bridge.available + bridge.unavailable} bots reachable`} tone={bridge.unavailable ? 'warning' : 'ok'} />
      </MetricGrid>
      <OverviewRuntimes runtimes={data.runtimes} reload={props.reload} />
      <OverviewPlugins data={data} />
      <Collapse destroyOnHidden items={[{key:'runtime', label:'Plugin runtime status',
        children:<PluginRuntimeStatus refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} />}]} />
    </div>
  );
}

function OverviewRuntimes(props: { runtimes: OperatorConsoleOverviewRuntime[]; reload: () => void }): ReactElement {
  return (
    <Section title="Bots" description="Each WhatsApp account runs its own bot. Restart one here, or open its account for linking and settings.">
      {props.runtimes.length ? (
        <div className="m-list">
          {props.runtimes.map((runtime) => <RuntimeRow key={runtime.runtimeBindingId} runtime={runtime} reload={props.reload} />)}
        </div>
      ) : (
        <EmptyState compact icon={<Server size={22} />} title="No bots yet" description="Link a WhatsApp account under Accounts to start a bot." />
      )}
    </Section>
  );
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
  const whatsapp = runtime.whatsappReady === null ? { tone: 'neutral' as const, label: 'WhatsApp unknown' }
    : runtime.whatsappReady ? { tone: 'ok' as const, label: 'WhatsApp connected' } : { tone: 'warning' as const, label: 'WhatsApp not connected' };
  return (
    <EntityRow
      leading={<RowIcon tone={runtime.running ? 'neutral' : 'warning'}><Smartphone size={18} /></RowIcon>}
      title={runtime.whatsAppAccountLabel || runtime.label}
      subtitle={runtime.lastError ? <span className="m-text-critical">{runtime.lastError}</span>
        : runtime.relinkRequired ? 'The primary device needs to be linked again'
        : runtime.lastReadyAt ? `Last connected ${formatWhen(runtime.lastReadyAt)}`
        : !runtime.lifecycleActionsAvailable ? 'Started and stopped by the host release' : undefined}
      meta={<>
        <StatusLabel tone={runtime.running ? 'ok' : 'critical'}>{runtime.running ? 'Running' : 'Stopped'}</StatusLabel>
        <StatusLabel tone={whatsapp.tone}>{whatsapp.label}</StatusLabel>
        {!runtime.bridgeActionsAvailable ? <StatusLabel tone="warning">Unreachable</StatusLabel> : null}
      </>}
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
      title="Plugins"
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
              meta={<>
                {plugin.updateAvailable ? <StatusLabel tone="info">Update available</StatusLabel> : null}
                {!plugin.compatible ? <StatusLabel tone="critical">Incompatible</StatusLabel> : null}
                {plugin.dangerousActions ? <StatusLabel tone="warning">Extra permissions</StatusLabel> : null}
              </>}
            />
          ))}
        </div>
      ) : null}
    </Section>
  );
}
