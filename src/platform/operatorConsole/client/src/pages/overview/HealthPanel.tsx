import { needsAttention, healthMessage, connectionSummary } from './healthSummary';
import { useEffect, useRef, type ReactElement } from 'react';
import { installedPluginsPath as PLUGINS_PATH } from '../../../../pluginNavigation';
import { PluginRuntimeActivationPanel } from '../plugins/PluginsPage';
import type { PluginStoreResponse } from '../../types';
import { Accordion } from '#ui';
import { SymbolicIcon } from '../../components/SymbolicIcon';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorConsoleActions } from '../../components/OperatorConsoleActions';
import { EmptyState, EntityRow, RowIcon, Section, StatusLabel, TechnicalDetails, toneForSeverity, type Tone } from '../../components/modern';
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
export function useHealth(refresh: number, onAuthLost: RoutedPageProps['onAuthLost']) {
  return usePageData<OperatorConsoleOverviewState>(OVERVIEW_API_PATH, refresh, onAuthLost);
}

export function HealthPanel(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'> & {
  state: ReturnType<typeof useHealth>;
  focused: boolean;
  healthStatus: string;
  /** Source ids of the problems the page already lists as open; undefined while they load. */
  listed: string[] | undefined;
  reloadRuntimes: () => void;
}): ReactElement {
  const { state } = props;
  const section = useRef<HTMLDivElement>(null);
  const ready = Boolean(state.data);
  useEffect(() => {
    if (props.focused && ready) section.current?.scrollIntoView({ block: 'start' });
  }, [props.focused, ready]);
  return <section ref={section} className="diagnostics-page m-sections">
    <h2 className="m-section-title">Health</h2>
    <AsyncBoundary state={state}>
      {(data) => <HealthContent healthStatus={props.healthStatus} data={data} listed={props.listed} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
        reload={() => { state.reload(); props.reloadRuntimes(); }} />}
    </AsyncBoundary>
  </section>;
}

function overallTone(status: OperatorConsoleOverviewState['overallStatus']): Tone {
  return status === 'ok' ? 'ok' : status === 'critical' ? 'critical' : status === 'warning' ? 'warning' : 'info';
}

const BOT_INCIDENTS = ['runtime-stopped-', 'runtime-bridge-unavailable-', 'whatsapp-not-ready-', 'whatsapp-relink-'];

/** Current problems the open list leaves out: dismissed there, or too recent to be announced. The Bots rows show their own. */
function unlistedIncidents(data: OperatorConsoleOverviewState, listed: string[] | undefined) {
  if (!listed) return [];
  const shown = new Set([...listed, ...data.runtimes.flatMap(runtime => BOT_INCIDENTS.map(prefix => prefix + runtime.runtimeBindingId))]);
  return data.incidents.filter(incident => incident.severity !== 'info' && !shown.has(incident.id));
}

function HealthContent(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'> & {
  healthStatus: string; data: OperatorConsoleOverviewState; listed: string[] | undefined; reload: () => void
}): ReactElement {
  const { data } = props;
  const summary = data.summary;
  const connection = connectionSummary(data);
  const database = data.health.database;
  const bridge = data.health.runtimeBridge;
  const unlisted = unlistedIncidents(data, props.listed);
  return <>
    <p className="m-section-description"><StatusLabel tone={data.overallStatus === 'ok' && props.healthStatus ? 'warning' : overallTone(data.overallStatus)}>
      {props.healthStatus || healthMessage(data)}
    </StatusLabel></p>
    <div className="diagnostics-sections">
      {unlisted.length ? <Section title="Also Happening Now" description="Dismissed above, or too recent for a notification." flush>
        <div className="m-list diagnostics-list">
          {unlisted.map(incident => <EntityRow key={incident.id} title={incident.title}
            leading={<RowIcon tone={toneForSeverity(incident.severity)}><SymbolicIcon name="attention" size={17} /></RowIcon>}
            subtitle={[incident.primaryLabel, incident.detail].filter(Boolean).join(' · ')} />)}
        </div>
      </Section> : null}
      <Section title="Connections" flush>
        <div className="m-list diagnostics-list">
          <EntityRow leading={<RowIcon tone={database.ok ? 'ok' : 'critical'}><SymbolicIcon name="database" size={17} /></RowIcon>}
            title="Database" subtitle={database.ok ? 'Connected' : (database.connected ? 'Degraded' : 'Unreachable')} />
          <EntityRow leading={<RowIcon tone={bridge.unavailable ? 'warning' : 'ok'}><SymbolicIcon name="runtime" size={17} /></RowIcon>}
            title="Bot Services" subtitle={bridge.unavailable ? `${bridge.unavailable} unavailable · ${bridge.available} reachable`
              : bridge.available ? 'All bot services reachable' : 'No bot services connected'} />
          <EntityRow leading={<RowIcon tone={connection.warning ? 'warning' : 'ok'}><SymbolicIcon name="primary-device" size={17} /></RowIcon>}
            title="WhatsApp" subtitle={connection.text} to={CONNECTIONS_PATH} />
        </div>
      </Section>
      <OverviewRuntimes incomplete={connection.incomplete || Boolean(props.healthStatus)} runtimes={data.runtimes} reload={props.reload} />
      <OverviewPlugins data={data} />
      <Section boxed title="Diagnostics">
      <TechnicalDetails title="System Counts" items={[
        ...(!database.ok && database.reason ? [{ label: 'Database', value: database.reason }] : []),
        { label: 'WhatsApp accounts', value: summary.totalAccounts },
        { label: 'Items needing attention', value: summary.actionRequired },
        { label: 'Installed plugins', value: summary.installedPlugins },
        { label: 'Plugin updates', value: summary.pluginUpdates }
      ]} />
      <Accordion sections={[{key:'runtime', label:'Plugin Runtime Status',
        children:<PluginRuntimeStatus refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} />}]} />
      </Section>
    </div>
  </>;
}

function OverviewRuntimes(props: { incomplete: boolean; runtimes: OperatorConsoleOverviewRuntime[]; reload: () => void }): ReactElement {
  const attention = props.runtimes.filter(needsAttention);
  const running = props.runtimes.filter(runtime => !needsAttention(runtime));
  const rows = (items: OperatorConsoleOverviewRuntime[]) => <div className="m-list diagnostics-list">
    {items.map(runtime => <RuntimeRow key={runtime.runtimeBindingId} runtime={runtime} reload={props.reload} />)}
  </div>;
  return <Section title="Bots" flush>
    {attention.length ? rows(attention) : null}
    {running.length ? <details className="diagnostics-disclosure">
      <summary><>Healthy Bots</> ({running.length})</summary>
      {rows(running)}
    </details> : null}
    {!props.runtimes.length && props.incomplete ? <p className="m-section-description">No bot status reported.</p> : !props.runtimes.length ? <EmptyState compact icon={<SymbolicIcon name="runtime" size={22} />} title="No bots yet"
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
    <div>
    <EntityRow
      leading={<RowIcon tone={runtime.running ? 'neutral' : 'warning'}><SymbolicIcon name="bot" size={18} /></RowIcon>}
      title={runtime.whatsAppAccountLabel || runtime.label}
      subtitle={<span className={needsAttention(runtime) ? 'pref-error' : undefined}>
        {[runtime.running ? 'Running' : 'Stopped', !runtime.bridgeActionsAvailable ? 'Bot service unreachable' : whatsapp,
          runtime.relinkRequired ? 'Link the primary device again' : runtime.lastError ? 'Service error' : null,
          !runtime.lifecycleActionsAvailable ? 'Runs under host release control' : null].filter(Boolean).join(' · ')}
      </span>}
      trailing={<OperatorConsoleActions actions={actions} reload={props.reload} confirmationDescription="The bot disconnects for a few seconds while it restarts." />}
    />
    {runtime.lastError && <details className="pref-expander"><summary>Technical Details</summary>{runtime.lastError}</details>}
    </div>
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
    <Section boxed>
      <EntityRow leading={<RowIcon><SymbolicIcon name="plugins" size={16} /></RowIcon>} title="Plugins" to={PLUGINS_PATH}
        subtitle={[`${plugins.installed} installed`, ...issues, plugins.updatesAvailable ? `${plugins.updatesAvailable} ${plugins.updatesAvailable === 1 ? 'update' : 'updates'} available` : 'Nothing to update'].join(' · ')} />
      {rows.length ? (
        <div className="m-list">
          {rows.map((plugin) => (
            <EntityRow
              key={plugin.pluginId}
              leading={<RowIcon tone={plugin.compatible ? 'info' : 'critical'}><SymbolicIcon name="plugins" size={18} /></RowIcon>}
              title={plugin.name}
              subtitle={[!plugin.compatible ? 'Incompatible version' : null, plugin.updateAvailable ? 'Update available' : null, plugin.dangerousActions ? 'Extra permissions' : null].filter(Boolean).join(' · ')}
            />
          ))}
        </div>
      ) : null}
    </Section>
  );
}
