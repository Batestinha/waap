import { useEffect, useRef, type ReactElement } from 'react';
import { installedPluginsPath as PLUGINS_PATH } from '../../../../pluginNavigation';
import { PluginRuntimeActivationPanel } from '../plugins/PluginsPage';
import type { PluginStoreResponse } from '../../types';
import { Button, Accordion, Space, BodyText } from '#ui';
import { AlertTriangle, Database, Puzzle, Server, Smartphone, Unplug } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorConsoleActions } from '../../components/OperatorConsoleActions';
import { EmptyState, EntityRow, RowIcon, Section, StatusLabel, TechnicalDetails, formatWhen, toneForSeverity, type Tone } from '../../components/modern';
import type {
  OperatorConsoleOverviewAction,
  OperatorConsoleOverviewRuntime,
  OperatorConsoleOverviewState
} from '../../types';

const OVERVIEW_API_PATH = '/api/v1/operator-console/overview';
const CONNECTIONS_PATH = '/platform/whatsapp-accounts-providers';

function PluginRuntimeStatus(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'>) {
  const store = usePageData<PluginStoreResponse>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={store}>{data => <PluginRuntimeActivationPanel summary={data.runtimeActivation} />}</AsyncBoundary>;
}

/** Health of the installation, under the open problems on Attention. `focused` is a link that asks for it. */
export function HealthPanel(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'> & {
  focused: boolean;
  /** Source ids of the problems the page already lists as open; undefined while they load. */
  listed: string[] | undefined;
  reloadRuntimes: () => void;
}): ReactElement {
  const state = usePageData<OperatorConsoleOverviewState>(OVERVIEW_API_PATH, props.refreshKey, props.onAuthLost);
  const section = useRef<HTMLDivElement>(null);
  const ready = Boolean(state.data);
  useEffect(() => {
    if (props.focused && ready) section.current?.scrollIntoView({ block: 'start' });
  }, [props.focused, ready]);
  return <section ref={section} className="diagnostics-page m-sections">
    <h2 className="m-section-title">Health</h2>
    <AsyncBoundary state={state}>
      {(data) => <HealthContent data={data} focused={props.focused} listed={props.listed} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
        reload={() => { state.reload(); props.reloadRuntimes(); }} />}
    </AsyncBoundary>
  </section>;
}

function overallTone(status: OperatorConsoleOverviewState['overallStatus']): Tone {
  return status === 'ok' ? 'ok' : status === 'critical' ? 'critical' : status === 'warning' ? 'warning' : 'info';
}

function overallLabel(status: OperatorConsoleOverviewState['overallStatus']): string {
  return status === 'ok' ? 'Everything is working' : status === 'critical' ? 'Something is down' : status === 'warning' ? 'Something needs attention' : 'Checking';
}

const BOT_INCIDENTS = ['runtime-stopped-', 'runtime-bridge-unavailable-', 'whatsapp-not-ready-', 'whatsapp-relink-'];

/** Current problems the open list leaves out: dismissed there, or too recent to be announced. The Bots rows show their own. */
function unlistedIncidents(data: OperatorConsoleOverviewState, listed: string[] | undefined) {
  if (!listed) return [];
  const shown = new Set([...listed, ...data.runtimes.flatMap(runtime => BOT_INCIDENTS.map(prefix => prefix + runtime.runtimeBindingId))]);
  return data.incidents.filter(incident => incident.severity !== 'info' && !shown.has(incident.id));
}

function HealthContent(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'> & {
  data: OperatorConsoleOverviewState; focused: boolean; listed: string[] | undefined; reload: () => void
}): ReactElement {
  const { data } = props;
  const summary = data.summary;
  const database = data.health.database;
  const bridge = data.health.runtimeBridge;
  const unlisted = unlistedIncidents(data, props.listed);
  return <>
    <Space wrap>
      <StatusLabel tone={overallTone(data.overallStatus)}>{overallLabel(data.overallStatus)}</StatusLabel>
      <BodyText type="secondary">Checked {formatWhen(data.generatedAt)}</BodyText>
    </Space>
    <details className="diagnostics-disclosure diagnostics-sections" open={props.focused || data.overallStatus !== 'ok' || undefined}>
      <summary>Connections, bots and plugins</summary>
      {unlisted.length ? <Section title="Also happening now" description="Dismissed above, or too recent for a notification." flush>
        <div className="m-list diagnostics-list">
          {unlisted.map(incident => <EntityRow key={incident.id} title={incident.title}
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
      <Accordion sections={[{key:'runtime', label:'Plugin runtime status',
        children:<PluginRuntimeStatus refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} />}]} />
    </details>
  </>;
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
      <summary><>Healthy bots</> ({running.length})</summary>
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
