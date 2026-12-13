import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, App, Button, Collapse, Input, Space, Switch, Typography } from '@m3/ui';
import { Play, RotateCw, Search, Server, Settings, Square } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import type { RuntimeContextSelection } from '../../types';
import { AsyncBoundary } from '../../components/AsyncState';
import { EmptyState, FactList, Section, SettingRow, StatusLabel, Toolbar, formatWhen, type Tone } from '../../components/modern';
import type { BotContainerStatus, ContainerRuntimeAccountState, ContainerRuntimeState } from '../../types';
import { api, errorMessage } from '../../api/client';
import { readableDisplayNameForRecord } from '../../components/value';

type LifecycleAction = 'start' | 'stop' | 'restart';
const BOOT_START_CONTROL_ID = 'runtimeBinding.START_ON_OPERATOR_CONSOLE_BOOT';

export function ContainerRuntimePage(props: RoutedPageProps): ReactElement {
  const state = usePageData<ContainerRuntimeState>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  const [query, setQuery] = useState('');

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const accounts = filterAccounts(data.accounts, query);
        return (
          <div className="m-page m-page-narrow">
            <Input
              allowClear
              prefix={<Search size={15} />}
              placeholder="Find a bot"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {accounts.length ? accounts.map((account) => (
              <AccountBotCard
                key={account.whatsAppAccountId}
                account={account}
                lifecycleActionsAvailable={data.lifecycleActionsAvailable}
                runtimeContext={props.runtimeContext}
                onChanged={() => {
                  void state.reload();
                  void props.runtimeContext.reload();
                }}
              />
            )) : (
              <EmptyState icon={<Server size={22} />} title={query.trim() ? 'No bot matches' : 'No bots yet'} />
            )}
          </div>
        );
      }}
    </AsyncBoundary>
  );
}

/** One account's bot controls, embedded with its WhatsApp connection. */
export function AccountRuntimePanel(props: {
  apiPath: string;
  whatsAppAccountId: string | null;
  runtimeBindingId?: string | undefined;
  refreshKey: number;
  onAuthLost: () => void;
  runtimeContext: RuntimeContextSelection;
}): ReactElement {
  const state = usePageData<ContainerRuntimeState>(props.apiPath, props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={state}>
    {(data) => {
      const account = data.accounts.find(candidate => candidate.whatsAppAccountId === props.whatsAppAccountId)
        ?? data.accounts.find(candidate => props.runtimeBindingId && candidate.runtime?.runtimeBindingId === props.runtimeBindingId);
      return account
        ? <AccountBotCard account={account} lifecycleActionsAvailable={data.lifecycleActionsAvailable} runtimeContext={props.runtimeContext}
            onChanged={() => { void state.reload(); void props.runtimeContext.reload(); }} />
        : <EmptyState icon={<Server size={22} />} title="No bot for this account" description="A bot is set up for an account when its primary device is linked." />;
    }}
  </AsyncBoundary>;
}

function statusTone(status: BotContainerStatus): Tone {
  return status === 'running' ? 'ok' : status === 'stopped' ? 'critical' : 'neutral';
}

function recoveryText(runtime: NonNullable<ContainerRuntimeAccountState['runtime']>): string {
  if (!runtime.autoRecoverEnabled) return 'Off';
  if (runtime.recovery?.incident) return `Needs help: ${runtime.recovery.incident}`;
  if (runtime.recovery?.lastOutcome) return `${sentence(runtime.recovery.lastOutcome)}${runtime.recovery.lastReason ? ` (${runtime.recovery.lastReason})` : ''}`;
  return 'Watching';
}

function sentence(value: string): string {
  const text = value.replace(/[_-]+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1).toLowerCase() : text;
}

function AccountBotCard(props: {
  account: ContainerRuntimeAccountState;
  lifecycleActionsAvailable: boolean;
  runtimeContext: RuntimeContextSelection;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [busyAction, setBusyAction] = useState<LifecycleAction | null>(null);
  const [savingBootStart, setSavingBootStart] = useState(false);
  const [savingAlwaysOn, setSavingAlwaysOn] = useState(false);
  const [alwaysOnDraft, setAlwaysOnDraft] = useState<boolean | null>(null);
  const [bootStartDraft, setBootStartDraft] = useState<boolean | null>(null);
  const runtime = props.account.runtime;
  const status: BotContainerStatus = runtime?.status ?? 'not-configured';
  const lifecycle = runtime?.bot.lifecycle;
  // Console startup can safely decline a duplicate start because the bot is
  // already running. Keep that past attempt in details, beside successes.
  const lifecycleResolved = lifecycle?.status === 'succeeded'
    || (status === 'running' && lifecycle?.action === 'start' && lifecycle.status === 'blocked');
  const pendingAction = runtime?.bot.lifecycle?.status === 'pending' ? runtime.bot.lifecycle.action : null;
  const locallyBusy = busyAction !== null;
  const canStart = Boolean(runtime && !runtime.bot.running && !locallyBusy && !pendingAction);
  const canStop = Boolean(runtime && runtime.bot.running && !locallyBusy && pendingAction !== 'stop');
  const canRestart = Boolean(runtime && runtime.bot.running && !locallyBusy && !pendingAction);
  const bootStartEnabled = bootStartDraft ?? runtime?.settings.startOnOperatorConsoleBoot ?? false;
  const alwaysOnEnabled = alwaysOnDraft ?? runtime?.autoRecoverEnabled ?? false;

  useEffect(() => {
    setBootStartDraft(null);
  }, [runtime?.runtimeBindingId, runtime?.settings.startOnOperatorConsoleBoot]);

  useEffect(() => {
    setAlwaysOnDraft(null);
  }, [runtime?.runtimeBindingId, runtime?.autoRecoverEnabled]);

  const setAlwaysOn = async (enabled: boolean) => {
    if (!runtime || savingAlwaysOn) return;
    setSavingAlwaysOn(true);
    setAlwaysOnDraft(enabled);
    try {
      await api(`/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}/always-on`, {
        method: 'PATCH', bodyJson: { enabled }
      });
      message.success(enabled ? 'Always on recovery enabled.' : 'Always on recovery disabled.');
      props.onChanged();
    } catch (error) {
      setAlwaysOnDraft(null);
      message.error(errorMessage(error));
    } finally {
      setSavingAlwaysOn(false);
    }
  };

  const requestRuntimeAction = async (action: LifecycleAction) => {
    if (!runtime || locallyBusy) {
      return;
    }
    setBusyAction(action);
    try {
      await api(`/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}/${action}`, { method: 'POST' });
      message.success(lifecycleSuccessMessage(action));
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusyAction(null);
      props.onChanged();
    }
  };

  const setStartOnOperatorConsoleBoot = async (enabled: boolean) => {
    if (!runtime || savingBootStart) {
      return;
    }
    setSavingBootStart(true);
    setBootStartDraft(enabled);
    try {
      await api(`/api/v1/operator-console/controls/${encodeURIComponent(BOOT_START_CONTROL_ID)}`, {
        method: 'PATCH',
        bodyJson: {
          runtimeBindingId: runtime.runtimeBindingId,
          value: enabled
        }
      });
      message.success(enabled ? 'Bot will start on Operator Console boot.' : 'Bot will stay manual on Operator Console boot.');
      props.onChanged();
    } catch (error) {
      setBootStartDraft(null);
      message.error(errorMessage(error));
    } finally {
      setSavingBootStart(false);
    }
  };

  const selectedInConsole = Boolean(runtime && props.runtimeContext.selectedRuntimeBindingId === runtime.runtimeBindingId);
  return (
    <div className="m-sections runtime-panel">
      <Section
        title="Bot"
        description={props.lifecycleActionsAvailable ? undefined : 'This bot is started and stopped by the host release.'}
      >
        <Toolbar
          start={<>
            <StatusLabel tone={statusTone(status)}>{status === 'running' ? 'Running' : status === 'stopped' ? 'Stopped' : 'Not set up'}</StatusLabel>
            {runtime?.bot.startedAt ? <Typography.Text type="secondary">Started {formatWhen(runtime.bot.startedAt)}</Typography.Text> : null}
            {runtime && runtime.desiredRunning !== runtime.bot.running ? <StatusLabel tone="warning">{runtime.desiredRunning ? 'Should be running' : 'Should be stopped'}</StatusLabel> : null}
          </>}
          end={props.lifecycleActionsAvailable ? <Space wrap size={6}>
            <Button type="primary" icon={<Play size={15} />} disabled={!canStart} loading={busyAction === 'start' || pendingAction === 'start'} onClick={() => void requestRuntimeAction('start')}>Start</Button>
            <Button icon={<Square size={15} />} disabled={!canStop} loading={busyAction === 'stop' || pendingAction === 'stop'} onClick={() => void requestRuntimeAction('stop')}>Stop</Button>
            <Button icon={<RotateCw size={15} />} disabled={!canRestart} loading={busyAction === 'restart' || pendingAction === 'restart'} onClick={() => void requestRuntimeAction('restart')}>Restart</Button>
          </Space> : undefined}
        />
        {lifecycle && !lifecycleResolved ? <LifecycleNotice lifecycle={lifecycle} /> : null}
        {runtime && props.lifecycleActionsAvailable ? <div className="runtime-start-options">
        <SettingRow label="Always on" help="Start the bot again by itself if it stops unexpectedly.">
          <Switch checked={alwaysOnEnabled} loading={savingAlwaysOn} aria-label={`Always on recovery for ${runtimeBotLabel(props.account)}`} onChange={(enabled) => void setAlwaysOn(enabled)} />
        </SettingRow>
        <SettingRow label="Start with the console" help="Start this bot whenever the operator console starts.">
          <Switch checked={bootStartEnabled} loading={savingBootStart} aria-label={`Start ${runtimeBotLabel(props.account)} on Operator Console boot`} onChange={(enabled) => void setStartOnOperatorConsoleBoot(enabled)} />
        </SettingRow>
        </div> : null}
        <Collapse ghost size="small" className="runtime-details" items={[{ key: 'details', label: 'Runtime details', children: <>
        <FactList facts={[
          { label: 'Automatic recovery', value: runtime ? recoveryText(runtime) : null },
          { label: 'Last recovery attempt', value: runtime?.recovery?.lastAttemptAt ? formatWhen(runtime.recovery.lastAttemptAt) : null },
          { label: 'WhatsApp number', value: props.account.formattedPhoneNumber },
          { label: 'Settings file', value: null, copy: runtime?.envFile, technical: true },
          { label: 'Address', value: null, copy: runtime?.appBaseUrl, technical: true },
          { label: 'Bot ID', value: null, copy: runtime?.runtimeBindingId, technical: true },
          { label: 'Account ID', value: null, copy: props.account.whatsAppAccountId, technical: true },
          { label: 'WhatsApp ID', value: null, copy: props.account.wid ?? undefined, technical: true }
        ]} />
          {lifecycle && lifecycleResolved ? <LifecycleNotice lifecycle={lifecycle} /> : null}
        </> }]} />
      </Section>
      {runtime && !selectedInConsole ? <Alert type="info" showIcon message="The console is showing another bot."
        action={<Button size="small" icon={<Settings size={15} />} onClick={() => { props.runtimeContext.setSelectedRuntimeBindingId(runtime.runtimeBindingId); message.success(`${runtimeBotLabel(props.account)} selected.`); }}>Use this bot</Button>} /> : null}
    </div>
  );
}

function LifecycleNotice(props: {
  lifecycle: NonNullable<ContainerRuntimeAccountState['runtime']>['bot']['lifecycle'];
}): ReactElement | null {
  const lifecycle = props.lifecycle;
  if (!lifecycle) {
    return null;
  }
  const type = lifecycle.status === 'failed'
    ? 'error'
    : lifecycle.status === 'blocked'
      ? 'warning'
      : lifecycle.status === 'succeeded'
        ? 'success'
        : 'info';
  return (
    <Alert
      showIcon
      type={type}
      message={`${lifecycleActionLabel(lifecycle.action)}: ${lifecycleStatusLabel(lifecycle.status)}`}
      description={(
        <Space direction="vertical" size={0}>
          <Typography.Text>{lifecycle.message}</Typography.Text>
          <Typography.Text type="secondary">
            Requested {formatWhen(lifecycle.requestedAt)}
          </Typography.Text>
        </Space>
      )}
    />
  );
}

function lifecycleStatusLabel(status: string): string {
  return status === 'pending' ? 'in progress' : status === 'succeeded' ? 'done' : status === 'failed' ? 'failed' : status === 'blocked' ? 'blocked' : status;
}

function lifecycleActionLabel(action: LifecycleAction): string {
  if (action === 'restart') return 'Restart';
  if (action === 'stop') return 'Stop';
  return 'Start';
}


function lifecycleSuccessMessage(action: LifecycleAction): string {
  if (action === 'start') {
    return 'Bot start requested.';
  }
  if (action === 'stop') {
    return 'Bot stop requested.';
  }
  return 'Bot restart requested.';
}

function statusLabel(status: BotContainerStatus): string {
  if (status === 'not-configured') {
    return 'not configured';
  }
  return status;
}

function runtimeBotLabel(account: ContainerRuntimeAccountState): string {
  const runtime = account.runtime;
  if (!runtime) {
    return 'No bot configured';
  }
  return readableDisplayNameForRecord({
    displayName: runtime.runtimeBindingDisplayName,
    label: account.label,
    whatsAppAccountDisplayName: account.displayName,
    formattedPhoneNumber: account.formattedPhoneNumber,
    phoneNumber: account.phoneNumber,
    wid: account.wid,
    whatsAppAccountId: account.whatsAppAccountId,
    runtimeBindingId: runtime.runtimeBindingId
  })
    ?? account.formattedPhoneNumber?.trim()
    ?? account.phoneNumber?.trim()
    ?? account.wid?.trim()
    ?? runtime.runtimeBindingId;
}

function filterAccounts(accounts: ContainerRuntimeAccountState[], query: string): ContainerRuntimeAccountState[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return accounts;
  }
  return accounts.filter((account) => searchableAccountText(account).includes(normalized));
}

function searchableAccountText(account: ContainerRuntimeAccountState): string {
  return [
    account.label,
    account.displayName,
    account.phoneNumber,
    account.formattedPhoneNumber,
    account.wid,
    account.whatsAppAccountId,
    account.runtime?.runtimeBindingDisplayName,
    account.runtime?.runtimeBindingId,
    account.runtime?.envFile,
    account.runtime?.appBaseUrl,
    account.runtime?.settings.startOnOperatorConsoleBoot ? 'start on operator console boot' : 'manual operator console boot'
  ].filter((value): value is string => Boolean(value?.trim())).join('\n').toLowerCase();
}
