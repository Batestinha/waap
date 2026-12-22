import { installedPluginsPath } from './pluginNavigation';
import type { AuditEventRecord } from '../audit';
import type {
  AccountRuntimeState,
  LauncherState,
  OperatorConsoleDatabaseStatus,
  OperatorConsoleOverviewAction,
  OperatorConsoleOverviewAuditEvent,
  OperatorConsoleOverviewIncident,
  OperatorConsoleOverviewPlugin,
  OperatorConsoleOverviewRuntime,
  OperatorConsoleOverviewSeverity,
  OperatorConsoleOverviewState,
  WhatsappConnectionState
} from './types';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import type { OperatorConsoleOperationsService } from './operationsService';

const OVERVIEW_ACCOUNTS_PATH = '/platform/whatsapp-accounts-providers';
const OVERVIEW_PLUGINS_PATH = installedPluginsPath;
const OVERVIEW_REMOTE_ACCESS_PATH = '/operator-console/notifications?focus=health';

function assistantWorkflowIncident(count: number): OperatorConsoleOverviewIncident {
  return { id: 'assistant-workflows-stalled', severity: 'warning', domain: 'runtime',
    title: 'Assistant workflows are stalled',
    detail: `${count} assistant workflow${count === 1 ? '' : 's'} have not progressed or delivered confirmation.`,
    primaryLabel: 'Assistant workflows', referenceId: 'assistant-workflows', actions: [inspectAccountsAction()] };
}

export interface OperatorNotificationSnapshot {
  incidents: OperatorConsoleOverviewIncident[];
  completeDomains: OperatorConsoleOverviewIncident['domain'][];
  stoppedByOperator: string[];
  startedByOperator: string[];
}

/** The collector consumes full source data, independently of dashboard display limits. */
export async function operatorNotificationSnapshot(deps: OperatorConsoleOverviewDeps): Promise<OperatorNotificationSnapshot> {
  const [launcher, database, store, assistant, webCompatibility, configuration] = await Promise.allSettled([
    deps.accountRuntimes.launcherState(), deps.operations.databaseStatus(), deps.operations.pluginStoreOverview(),
    deps.operations.assistantWorkflowHealth?.() ?? Promise.resolve({ stalled: 0 }),
    deps.operations.webCompatibilityIncidents?.() ?? Promise.resolve([]),
    deps.operations.configurationIncidents?.() ?? Promise.resolve([])
  ]);
  const result: OperatorNotificationSnapshot = { incidents: [], completeDomains: [], stoppedByOperator: [], startedByOperator: [] };
  const skippedPlugins = new Map<string, string>();
  let runtimePluginsComplete = launcher.status === 'fulfilled';
  if (database.status === 'fulfilled') {
    result.incidents.push(...databaseIncidents(database.value));
    result.completeDomains.push('database');
  }
  if (assistant.status === 'fulfilled' && assistant.value.stalled > 0) {
    result.incidents.push(assistantWorkflowIncident(assistant.value.stalled));
  }
  if (launcher.status === 'fulfilled') {
    if (configuration.status === 'fulfilled') {
      result.incidents.push(...configuration.value);
      result.completeDomains.push('runtime');
    }
    result.completeDomains.push('whatsapp');
    result.incidents.push(...recoveryIncidents(launcher.value));
    const states = await Promise.all(launcher.value.runtimes.map(async (runtime) => {
      const connection = await deps.accountRuntimes.whatsappConnectionStatus(runtime.envFile)
        .then((value) => ({ envFile: runtime.envFile, connection: value }))
        .catch((error: unknown) => ({ envFile: runtime.envFile, error: errorMessage(error) }));
      const lifecycle = runtime.bot.lifecycle;
      if (lifecycle?.action === 'stop' && (lifecycle.status === 'succeeded' || lifecycle.status === 'pending')) result.stoppedByOperator.push(runtime.runtimeBindingId);
      if (runtime.bot.running || (lifecycle && lifecycle.action !== 'stop')) result.startedByOperator.push(runtime.runtimeBindingId);
      const state = overviewRuntime(runtime, connection, launcher.value);
      if (runtime.bot.running) {
        const pluginRuntime = 'connection' in connection ? connection.connection.runtimeStatus?.pluginRuntime : undefined;
        if (!pluginRuntime) runtimePluginsComplete = false;
        for (const skipped of pluginRuntime?.skippedPlugins ?? []) {
          skippedPlugins.set(skipped.pluginId, skipped.reason);
        }
      }
      // A configured but never-started runtime is not an outage.
      if (!state.running && !state.lastReadyAt && !runtime.bot.exit?.code && !runtime.settings.startOnOperatorConsoleBoot) return null;
      if (state.running && !state.bridgeReachable) {
        result.incidents.push({ id: `runtime-bridge:${state.runtimeBindingId}`, severity: 'warning', domain: 'runtime', title: 'Bot runtime is unreachable', detail: state.lastError ?? `The console cannot reach ${state.label}.`, primaryLabel: state.label, referenceId: state.runtimeBindingId, actions: [inspectAccountsAction()] });
        result.completeDomains = result.completeDomains.filter((domain) => domain !== 'whatsapp');
      }
      return state;
    }));
    for (const state of states) {
      if (!state) continue;
      for (const incident of runtimeIncidents([state])) {
        if (incident.domain === 'whatsapp' && !state.running) continue;
        result.incidents.push(incident.id.startsWith('whatsapp-not-ready-') ? { ...incident, severity: 'warning' } : incident);
      }
    }
    result.incidents.push(...whatsappAccountIncidents(launcher.value));
  }
  if (store.status === 'fulfilled') {
    if (runtimePluginsComplete) result.completeDomains.push('plugins');
    const data = record(store.value);
    for (const raw of array(data.plugins)) {
      const plugin = record(raw);
      if (plugin.installed !== true) continue;
      const pluginId = stringValue(plugin.pluginId);
      const label = stringValue(plugin.name, pluginId);
      if (plugin.compatible === false) result.incidents.push({ id: `plugin-incompatible:${pluginId}`, severity: 'critical', domain: 'plugins', title: 'Installed plugin is incompatible', detail: `${label} is incompatible with this runtime.`, primaryLabel: label, referenceId: pluginId, actions: [pluginsAction()] });
      if (plugin.updateAvailable === true) {
        const version = stringValue(plugin.latestCompatibleVersion);
        result.incidents.push({ id: `plugin-update:${pluginId}:${version}`, severity: 'info', domain: 'plugins', title: 'Plugin update available', detail: `${label}${version ? ` ${version}` : ''} is available.`, primaryLabel: label, referenceId: pluginId, actions: [pluginsAction()] });
      }
    }
    result.incidents.push(...registryIncidents(data.registries));
    for (const raw of array(data.skippedRuntimePlugins)) {
      const plugin = record(raw);
      const id = stringValue(plugin.pluginId, 'unknown');
      skippedPlugins.set(id, stringValue(plugin.reason, 'The runtime skipped this plugin.'));
    }
  }
  for (const [id, reason] of skippedPlugins) {
    result.incidents.push({ id: `plugin-skipped:${id}`, severity: 'warning', domain: 'plugins', title: 'Plugin could not start', detail: reason, primaryLabel: id, referenceId: id, actions: [pluginsAction()] });
  }
  if (webCompatibility.status === 'fulfilled') result.incidents.push(...webCompatibility.value);
  else result.completeDomains = result.completeDomains.filter(domain => domain !== 'whatsapp');
  return result;
}

export interface OperatorConsoleOverviewDeps {
  accountRuntimes: OperatorConsoleAccountRuntimeService;
  operations: OperatorConsoleOperationsService;
}

export async function operatorConsoleOverview(deps: OperatorConsoleOverviewDeps): Promise<OperatorConsoleOverviewState> {
  const [launcher, database, pluginStore, auditEvents, assistantHealth] = await Promise.all([
    deps.accountRuntimes.launcherState(),
    deps.operations.databaseStatus(),
    deps.operations.pluginStoreOverview().catch((error) => ({
      generatedAt: new Date().toISOString(),
      plugins: [],
      installations: [],
      instances: [],
      registries: [],
      skippedRuntimePlugins: [{ pluginId: 'plugin-store', reason: errorMessage(error) }]
    })),
    deps.operations.auditRecent({ limit: 6 }).catch(() => []),
    deps.operations.assistantWorkflowHealth?.().catch(() => ({ stalled: 0 })) ?? Promise.resolve({ stalled: 0 })
  ]);
  const connections = await Promise.all(
    launcher.runtimes.map((runtime) =>
      deps.accountRuntimes.whatsappConnectionStatus(runtime.envFile)
        .then((connection) => ({ envFile: runtime.envFile, connection }))
        .catch((error) => ({ envFile: runtime.envFile, error: errorMessage(error) }))
    )
  );
  return buildOperatorConsoleOverview({
    launcher,
    database,
    pluginStore,
    auditEvents,
    connections,
    assistantStalled: assistantHealth.stalled
  });
}

export function buildOperatorConsoleOverview(input: {
  launcher: LauncherState;
  database: OperatorConsoleDatabaseStatus;
  pluginStore: unknown;
  auditEvents: AuditEventRecord[];
  connections: Array<{ envFile: string; connection?: WhatsappConnectionState | undefined; error?: string | undefined }>;
  assistantStalled?: number | undefined;
}): OperatorConsoleOverviewState {
  const connectionByEnvFile = new Map(input.connections.map((entry) => [entry.envFile, entry]));
  const runtimes = input.launcher.runtimes.map((runtime) =>
    overviewRuntime(runtime, connectionByEnvFile.get(runtime.envFile), input.launcher)
  );
  const store = record(input.pluginStore);
  const skippedPlugins = new Map(array(store.skippedRuntimePlugins).map((entry) => {
    const skipped = record(entry);
    return [stringValue(skipped.pluginId), skipped] as const;
  }));
  for (const { connection } of input.connections) {
    for (const skipped of connection?.runtimeStatus?.pluginRuntime?.skippedPlugins ?? []) {
      skippedPlugins.set(skipped.pluginId, skipped);
    }
  }
  const registryProblems = registryIncidents(store.registries);
  const plugins = overviewPlugins({ ...store, skippedRuntimePlugins: [...skippedPlugins.values()] }, registryProblems.length);
  const incidents = [
    ...databaseIncidents(input.database),
    ...recoveryIncidents(input.launcher),
    ...runtimeIncidents(runtimes),
    ...whatsappAccountIncidents(input.launcher),
    ...pluginIncidents(plugins),
    ...registryProblems,
    ...(input.assistantStalled ? [assistantWorkflowIncident(input.assistantStalled)] : [])
  ].slice(0, 12);
  const overallStatus = incidentStatus(incidents, input.database);
  return {
    generatedAt: new Date().toISOString(),
    overallStatus,
    summary: {
      totalAccounts: input.launcher.accounts.length,
      totalRuntimes: runtimes.length,
      runningRuntimes: runtimes.filter((runtime) => runtime.running).length,
      whatsappReadyRuntimes: runtimes.filter((runtime) => runtime.whatsappReady).length,
      actionRequired: incidents.filter((incident) => incident.severity === 'warning' || incident.severity === 'critical').length,
      installedPlugins: plugins.installed,
      pluginUpdates: plugins.updatesAvailable,
      recentAuditEvents: input.auditEvents.length
    },
    health: {
      operatorConsole: {
        ok: true,
        service: 'operator-console'
      },
      database: input.database,
      runtimeBridge: {
        available: runtimes.filter((runtime) => runtime.bridgeActionsAvailable).length,
        unavailable: runtimes.filter((runtime) => runtime.running && !runtime.bridgeActionsAvailable).length
      }
    },
    runtimes,
    plugins,
    incidents,
    recentActivity: input.auditEvents.map(overviewAuditEvent)
  };
}

function recoveryIncidents(launcher: LauncherState): OperatorConsoleOverviewIncident[] {
  return launcher.runtimes.flatMap((runtime) => {
    if (!runtime.autoRecoverEnabled || !runtime.desiredRunning || !runtime.recovery?.incident) return [];
    return [{
      id: `bot-recovery:${runtime.runtimeBindingId}`,
      severity: 'critical' as const,
      domain: 'runtime' as const,
      title: 'Bot recovery missed its readiness target',
      detail: runtime.recovery.incident,
      primaryLabel: runtime.runtimeBindingDisplayName ?? runtime.runtimeBindingId,
      referenceId: runtime.runtimeBindingId,
      actions: [inspectAccountsAction()]
    }];
  });
}

function overviewRuntime(
  runtime: AccountRuntimeState,
  connectionEntry: { connection?: WhatsappConnectionState | undefined; error?: string | undefined } | undefined,
  launcher: LauncherState
): OperatorConsoleOverviewRuntime {
  const connection = connectionEntry?.connection;
  const account = launcher.accounts.find((candidate) => candidate.whatsAppAccountId === runtime.whatsAppAccountId);
  const lastError = connectionEntry?.error
    ?? connection?.runtimeStatusError?.message
    ?? connection?.runtimeStatus?.lastError
    ?? connection?.bridge.lastBridgeError?.message
    ?? (runtime.bot.running ? null : runtime.bot.exit?.reason)
    ?? null;
  return {
    runtimeBindingId: runtime.runtimeBindingId,
    envFile: runtime.envFile,
    label: runtimeLabel(runtime),
    whatsAppAccountId: runtime.whatsAppAccountId,
    whatsAppAccountLabel: account ? accountLabel(account) : runtimeLabel(runtime),
    whatsAppSessionId: runtime.whatsAppSessionId,
    whatsAppSessionLabel: runtime.whatsAppSessionDisplayName,
    appBaseUrl: runtime.appBaseUrl,
    running: runtime.bot.running,
    managed: runtime.bot.managed,
    task: runtime.bot.task,
    startedAt: runtime.bot.startedAt,
    lastReadyAt: runtime.whatsAppSessionLastReadyAt,
    sessionState: runtime.whatsAppSessionState,
    relinkRequired: runtime.whatsappSession.relinkRequired,
    bridgeReachable: connection?.bridge.healthReachable ?? false,
    bridgeActionsAvailable: connection?.bridge.bridgeActionAvailability === 'available',
    lifecycleActionsAvailable: launcher.launcher.lifecycleActionsAvailable !== false,
    whatsappReady: connection?.runtimeStatus?.whatsappReady ?? null,
    whatsappEnabled: true,
    transportState: connection?.runtimeStatus?.state ?? null,
    activeProviderId: connection?.runtimeStatus?.transport.activeProviderId ?? null,
    lastError,
    hasQrCode: Boolean(connection?.runtimeStatus?.qrCode),
    hasPairingCode: Boolean(connection?.runtimeStatus?.pairingCode),
    appStateRecovery: connection?.runtimeStatus?.appStateRecovery ?? []
  };
}

// Health matches open notifications by incident ID. Keep one ID per failing source in both views.
function registryIncidents(registries: unknown): OperatorConsoleOverviewIncident[] {
  const incidents: OperatorConsoleOverviewIncident[] = [];
  for (const registry of array(registries).map(record)) {
    // The store returns ok=false for a disabled source without attempting a check.
    if (registry.enabled === false || registry.lastStatus === 'disabled' || registry.ok !== false) continue;
    const id = stringValue(registry.id ?? registry.url);
    incidents.push({
      id: `plugin-registry:${id}`, severity: 'warning', domain: 'plugins', title: 'Plugin source needs attention',
      detail: stringValue(registry.lastError, 'The plugin source could not be checked.'),
      primaryLabel: stringValue(registry.name, id), referenceId: id, actions: [pluginsAction()]
    });
  }
  return incidents;
}

function overviewPlugins(pluginStore: unknown, registryIssues: number): OperatorConsoleOverviewState['plugins'] {
  const store = record(pluginStore);
  const rows = array(store.plugins).map(record).map((plugin): OperatorConsoleOverviewPlugin => ({
    pluginId: stringValue(plugin.pluginId),
    name: stringValue(plugin.name ?? plugin.pluginId, 'Unknown plugin'),
    installed: plugin.installed === true,
    installedVersion: nullableString(plugin.installedVersion),
    compatible: plugin.compatible !== false,
    updateAvailable: plugin.updateAvailable === true,
    enabledScopeCount: numberValue(plugin.enabledScopeCount),
    trust: nullableString(plugin.installedTrustLevel ?? plugin.trust),
    dangerousActions: array(plugin.dangerousActions).length
  }));
  const installed = rows.filter((plugin) => plugin.installed);
  const skippedRuntimePlugins = array(store.skippedRuntimePlugins);
  return {
    installed: installed.length,
    updatesAvailable: installed.filter((plugin) => plugin.updateAvailable).length,
    incompatible: rows.filter((plugin) => plugin.installed && !plugin.compatible).length,
    skippedRuntimePlugins: skippedRuntimePlugins.length,
    registryIssues,
    dangerousInstalled: installed.filter((plugin) => plugin.dangerousActions > 0).length,
    rows: rows.filter((plugin) =>
      plugin.installed ||
      plugin.updateAvailable ||
      (plugin.installed && !plugin.compatible)
    ).slice(0, 8)
  };
}

function databaseIncidents(database: OperatorConsoleDatabaseStatus): OperatorConsoleOverviewIncident[] {
  if (database.ok) {
    return [];
  }
  return [{
    id: 'database-unhealthy',
    severity: 'critical',
    domain: 'database',
    title: 'Database requires attention',
    detail: database.message,
    referenceId: database.reason,
    actions: [{
      kind: 'navigate',
      label: 'Open settings',
      path: OVERVIEW_REMOTE_ACCESS_PATH,
      icon: 'settings'
    }]
  }];
}

/** How long a repair may wait for the phone before the console says so. */
export const APP_STATE_RECOVERY_NOTICE_MS = 30 * 60_000;
const APP_STATE_COLLECTION_CONTENTS: Record<string, string> = {
  regular_low: 'favourite stickers and other low-priority settings',
  regular_high: 'chat settings such as mute and pin',
  regular: 'chat settings',
  critical_block: 'blocked contacts',
  critical_unblock_low: 'contact and chat settings'
};

function appStateRecoveryIncidents(runtime: OperatorConsoleOverviewRuntime, now: number): OperatorConsoleOverviewIncident[] {
  return runtime.appStateRecovery.flatMap((recovery): OperatorConsoleOverviewIncident[] => {
    const requested = Date.parse(recovery.requestedAt);
    if (!recovery.pending || !Number.isFinite(requested) || now - requested < APP_STATE_RECOVERY_NOTICE_MS) return [];
    const contents = APP_STATE_COLLECTION_CONTENTS[recovery.collection] ?? `the ${recovery.collection} collection`;
    const minutes = Math.floor((now - requested) / 60_000);
    return [{
      id: `app-state-recovery-${runtime.runtimeBindingId}-${recovery.collection}`,
      severity: 'warning',
      domain: 'whatsapp',
      title: 'WhatsApp needs the primary device',
      detail: `${runtime.whatsAppAccountLabel} keeps ${contents} in a synced WhatsApp list that is out of step with the server. `
        + `A repair was requested from the primary device ${minutes} minutes ago and has not arrived: open this account in WhatsApp on the primary device `
        + 'and keep it in the foreground for a minute. Until then the bot cannot add favourite stickers or change these settings.',
      primaryLabel: runtime.label,
      referenceId: runtime.whatsAppSessionId,
      actions: [inspectAccountsAction()]
    }];
  });
}

function runtimeIncidents(runtimes: OperatorConsoleOverviewRuntime[], now = Date.now()): OperatorConsoleOverviewIncident[] {
  const incidents: OperatorConsoleOverviewIncident[] = [];
  for (const runtime of runtimes) {
    if (!runtime.running) {
      incidents.push({
        id: `runtime-stopped-${runtime.runtimeBindingId}`,
        severity: 'warning',
        domain: 'runtime',
        title: 'Bot runtime is stopped',
        detail: `${runtime.label} is configured but not running.`,
        primaryLabel: runtime.label,
        referenceId: runtime.runtimeBindingId,
        actions: runtime.lifecycleActionsAvailable
          ? [
              requestAction('Start', 'POST', `/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}/start`, 'play'),
              inspectAccountsAction()
            ]
          : [inspectAccountsAction()]
      });
      continue;
    }
    if (!runtime.bridgeActionsAvailable) {
      incidents.push({
        id: `runtime-bridge-unavailable-${runtime.runtimeBindingId}`,
        severity: 'warning',
        domain: 'runtime',
        title: 'Runtime bridge is unavailable',
        detail: runtime.lastError ?? `${runtime.label} is running, but live bridge actions are unavailable.`,
        primaryLabel: runtime.label,
        referenceId: runtime.runtimeBindingId,
        actions: runtime.lifecycleActionsAvailable
          ? [
              requestAction('Restart', 'POST', `/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}/restart`, 'restart', true),
              inspectAccountsAction()
            ]
          : [inspectAccountsAction()]
      });
    }
    if (runtime.whatsappEnabled && runtime.whatsappReady === false) {
      incidents.push({
        id: `whatsapp-not-ready-${runtime.runtimeBindingId}`,
        severity: runtime.hasQrCode || runtime.hasPairingCode ? 'warning' : 'info',
        domain: 'whatsapp',
        title: runtime.hasQrCode || runtime.hasPairingCode ? 'WhatsApp login is waiting' : 'WhatsApp is not ready',
        detail: runtime.lastError ?? `${runtime.label} has WhatsApp runtime started but is not ready.`,
        primaryLabel: runtime.label,
        referenceId: runtime.whatsAppSessionId,
        actions: [inspectAccountsAction()]
      });
    }
    if (runtime.relinkRequired) {
      incidents.push({
        id: `whatsapp-relink-${runtime.runtimeBindingId}`,
        severity: 'warning',
        domain: 'whatsapp',
        title: 'WhatsApp session needs relinking',
        detail: `${runtime.label} has a session storage mismatch or missing credentials.`,
        primaryLabel: runtime.label,
        referenceId: runtime.whatsAppSessionId,
        actions: [inspectAccountsAction()]
      });
    }
    incidents.push(...appStateRecoveryIncidents(runtime, now));
  }
  return incidents;
}

function whatsappAccountIncidents(launcher: LauncherState): OperatorConsoleOverviewIncident[] {
  if (launcher.accounts.length === 0) {
    return [{
      id: 'no-whatsapp-accounts',
      severity: 'info',
      domain: 'whatsapp',
      title: 'No WhatsApp accounts are linked',
      detail: 'Link an account before starting managed bot runtimes.',
      actions: [inspectAccountsAction()]
    }];
  }
  return launcher.accounts.flatMap((account) =>
    account.providerLinks
      .filter((provider) => provider.status === 'ERROR' || provider.status === 'MISMATCHED')
      .map((provider): OperatorConsoleOverviewIncident => ({
        id: `provider-${provider.status.toLowerCase()}-${account.whatsAppAccountId}-${provider.providerId}`,
        severity: provider.status === 'ERROR' ? 'critical' : 'warning',
        domain: 'whatsapp',
        title: `Provider ${provider.status.toLowerCase()}`,
        detail: provider.lastError ?? `${provider.providerLabel} for ${accountLabel(account)} is ${provider.status.toLowerCase()}.`,
        primaryLabel: accountLabel(account),
        referenceId: provider.providerId,
        actions: [inspectAccountsAction()]
      }))
  );
}

function pluginIncidents(plugins: OperatorConsoleOverviewState['plugins']): OperatorConsoleOverviewIncident[] {
  const incidents: OperatorConsoleOverviewIncident[] = [];
  if (plugins.incompatible > 0) {
    incidents.push({
      id: 'plugin-incompatible',
      severity: 'critical',
      domain: 'plugins',
      title: 'Installed plugin incompatibility',
      detail: `${plugins.incompatible} installed plugin${plugins.incompatible === 1 ? ' is' : 's are'} incompatible with this runtime.`,
      actions: [pluginsAction()]
    });
  }
  if (plugins.skippedRuntimePlugins > 0) {
    incidents.push({
      id: 'plugin-runtime-skipped',
      severity: 'warning',
      domain: 'plugins',
      title: 'Plugin runtime skipped entries',
      detail: `${plugins.skippedRuntimePlugins} plugin runtime entr${plugins.skippedRuntimePlugins === 1 ? 'y was' : 'ies were'} skipped.`,
      actions: [pluginsAction()]
    });
  }
  if (plugins.updatesAvailable > 0) {
    incidents.push({
      id: 'plugin-updates',
      severity: 'info',
      domain: 'plugins',
      title: 'Plugin updates available',
      detail: `${plugins.updatesAvailable} installed plugin update${plugins.updatesAvailable === 1 ? ' is' : 's are'} available.`,
      actions: [pluginsAction()]
    });
  }
  return incidents;
}

function overviewAuditEvent(event: AuditEventRecord): OperatorConsoleOverviewAuditEvent {
  return {
    id: event.id,
    createdAt: event.createdAt.toISOString(),
    action: event.action,
    actorLabel: event.actorDisplayName?.trim() || event.actorWid?.trim() || 'system',
    targetLabel: targetLabel(event.targetJson),
    unitLabel: event.scopeName?.trim() || event.unitId?.trim() || null,
    groupLabel: event.groupDisplayName?.trim() || event.groupChatId?.trim() || event.groupId?.trim() || null
  };
}

function incidentStatus(
  incidents: OperatorConsoleOverviewIncident[],
  database: OperatorConsoleDatabaseStatus
): OperatorConsoleOverviewSeverity {
  if (!database.ok || incidents.some((incident) => incident.severity === 'critical')) {
    return 'critical';
  }
  if (incidents.some((incident) => incident.severity === 'warning')) {
    return 'warning';
  }
  if (incidents.some((incident) => incident.severity === 'info')) {
    return 'info';
  }
  return 'ok';
}

function inspectAccountsAction(): OperatorConsoleOverviewAction {
  return {
    kind: 'navigate',
    label: 'Inspect',
    path: OVERVIEW_ACCOUNTS_PATH,
    icon: 'eye'
  };
}

function pluginsAction(): OperatorConsoleOverviewAction {
  return {
    kind: 'navigate',
    label: 'Open plugins',
    path: OVERVIEW_PLUGINS_PATH,
    icon: 'settings'
  };
}

function requestAction(
  label: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  icon: OperatorConsoleOverviewAction['icon'],
  confirm = false
): OperatorConsoleOverviewAction {
  return {
    kind: 'request',
    label,
    method,
    path,
    icon,
    ...(confirm ? { confirm } : {})
  };
}

function runtimeLabel(runtime: AccountRuntimeState): string {
  const placeholders = [
    runtime.whatsAppAccountFormattedPhoneNumber,
    runtime.whatsAppAccountPhoneNumber,
    runtime.whatsAppAccountWid,
    runtime.whatsAppSessionWid,
    runtime.whatsAppSessionId,
    runtime.runtimeBindingId,
    runtime.whatsAppAccountId
  ];
  return readableDisplayName(runtime.runtimeBindingDisplayName, placeholders)
    || readableDisplayName(runtime.whatsAppAccountDisplayName, placeholders)
    || readableDisplayName(runtime.whatsAppSessionDisplayName, placeholders)
    || runtime.whatsAppAccountFormattedPhoneNumber?.trim()
    || runtime.whatsAppAccountPhoneNumber?.trim()
    || runtime.whatsAppAccountWid?.trim()
    || runtime.runtimeBindingId;
}

function accountLabel(account: LauncherState['accounts'][number]): string {
  return readableDisplayName(account.displayName, [
    account.formattedPhoneNumber,
    account.phoneNumber,
    account.wid,
    account.whatsAppAccountId
  ])
    || account.formattedPhoneNumber?.trim()
    || account.phoneNumber?.trim()
    || account.wid?.trim()
    || account.whatsAppAccountId;
}

function targetLabel(value: unknown): string | null {
  const target = record(value);
  const candidates = [
    target.displayName,
    target.label,
    target.name,
    target.title,
    target.principalDisplayName,
    target.pushName,
    target.pushname,
    target.notify,
    target.fullName,
    target.businessName,
    target.pluginId,
    target.unitId,
    target.chatId,
    target.wid,
    target.id
  ];
  const placeholders = [
    target.formattedPhoneNumber,
    target.phoneNumber,
    target.whatsAppAccountFormattedPhoneNumber,
    target.whatsAppAccountPhoneNumber,
    target.wid,
    target.lid,
    target.targetWid,
    target.principalWid,
    target.whatsAppAccountId,
    target.runtimeBindingId,
    target.whatsAppAccountWid,
    target.whatsAppSessionId,
    target.whatsAppSessionWid,
    target.id,
    target.chatId
  ];
  return nullableString(
    readableDisplayNameFromCandidates(candidates, placeholders)
      ?? candidates.find((candidate) => nullableString(candidate))
  );
}

function readableDisplayNameFromCandidates(candidates: unknown[], placeholders: unknown[]): string | null {
  for (const candidate of candidates) {
    const readable = readableDisplayName(candidate, placeholders);
    if (readable) {
      return readable;
    }
  }
  return null;
}

function readableDisplayName(value: unknown, placeholders: unknown[]): string | null {
  const trimmed = nullableString(value);
  if (!trimmed) {
    return null;
  }
  const normalizedValues = normalizeLabelPlaceholderCandidates(trimmed);
  if (/^wa-(?:link|session)-[a-z0-9-]+$/i.test(trimmed)) {
    return null;
  }
  for (const placeholder of placeholders) {
    const candidate = nullableString(placeholder);
    if (candidate && normalizedValues.some((valueCandidate) => normalizeLabelPlaceholderCandidates(candidate).includes(valueCandidate))) {
      return null;
    }
  }
  return trimmed;
}

function normalizeLabelPlaceholderCandidates(value: string): string[] {
  const normalized = value.trim().toLowerCase().replace(/[^\da-z@.]/gi, '');
  const values = [normalized];
  const [localPart, server] = normalized.split('@', 2);
  if (server && localPart && /^\d{7,15}$/.test(localPart)) {
    values.push(localPart);
  }
  return [...new Set(values.filter(Boolean))];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown, fallback = ''): string {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  return String(value);
}

function nullableString(value: unknown): string | null {
  const text = stringValue(value).trim();
  return text || null;
}

function numberValue(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
