import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Descriptions, Empty, Input, Space, Switch, Typography } from 'antd';
import { Play, RotateCw, Search, Settings, Square } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { StatusTag } from '../../components/StatusTag';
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
          <Space direction="vertical" size="middle" className="full-width">
            <Input
              allowClear
              prefix={<Search size={15} />}
              placeholder="Search bot containers"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {accounts.length ? (
              <div className="entity-card-grid">
                {accounts.map((account) => (
                  <AccountBotCard
                    key={account.whatsAppAccountId}
                    account={account}
                    lifecycleActionsAvailable={data.lifecycleActionsAvailable}
                    onManage={props.runtimeContext.setSelectedRuntimeBindingId}
                    onChanged={() => {
                      void state.reload();
                      void props.runtimeContext.reload();
                    }}
                  />
                ))}
              </div>
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query.trim() ? 'No matching bot containers' : 'No bot containers'} />
            )}
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

function AccountBotCard(props: {
  account: ContainerRuntimeAccountState;
  lifecycleActionsAvailable: boolean;
  onManage: (runtimeBindingId: string) => void;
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

  return (
    <Card
      size="small"
      title={props.account.label}
      extra={<StatusTag value={statusLabel(status)} positive={['running']} negative={['stopped', 'not configured']} />}
    >
      <Space direction="vertical" size="middle" className="full-width">
        <AccountReference account={props.account} />
        {runtime?.bot.lifecycle ? <LifecycleNotice lifecycle={runtime.bot.lifecycle} /> : null}
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Bot">{runtimeBotLabel(props.account)}</Descriptions.Item>
          <Descriptions.Item label="Container"><StatusTag value={statusLabel(status)} positive={['running']} negative={['stopped', 'not configured']} /></Descriptions.Item>
          <Descriptions.Item label="Env file">{runtime?.envFile ?? 'None'}</Descriptions.Item>
          <Descriptions.Item label="Endpoint">{runtime?.appBaseUrl ?? 'None'}</Descriptions.Item>
          <Descriptions.Item label="Last start">{runtime?.bot.startedAt ?? 'Never'}</Descriptions.Item>
          <Descriptions.Item label="Desired state">{runtime?.desiredRunning ? 'Running' : 'Stopped'}</Descriptions.Item>
          <Descriptions.Item label="Recovery">{runtime?.autoRecoverEnabled
            ? runtime.recovery?.incident ? `Critical: ${runtime.recovery.incident}`
              : runtime.recovery?.lastOutcome ? `${runtime.recovery.lastOutcome}${runtime.recovery.lastReason ? ` (${runtime.recovery.lastReason})` : ''}`
              : 'Watching'
            : 'Off'}</Descriptions.Item>
          {runtime?.recovery?.lastAttemptAt ? <Descriptions.Item label="Last recovery attempt">{new Date(runtime.recovery.lastAttemptAt).toLocaleString()}</Descriptions.Item> : null}
        </Descriptions>
        <Space wrap className="runtime-action-row">
          {runtime && props.lifecycleActionsAvailable ? (
            <Space className="runtime-boot-action" size={8}>
              <Typography.Text strong>Always on</Typography.Text>
              <Switch checked={alwaysOnEnabled} loading={savingAlwaysOn} checkedChildren="On" unCheckedChildren="Off"
                aria-label={`Always on recovery for ${runtimeBotLabel(props.account)}`}
                onChange={(enabled) => void setAlwaysOn(enabled)} />
            </Space>
          ) : null}
          {runtime && props.lifecycleActionsAvailable ? (
            <Space className="runtime-boot-action" size={8}>
              <Typography.Text strong>Start on Operator Console boot</Typography.Text>
              <Switch
                checked={bootStartEnabled}
                loading={savingBootStart}
                checkedChildren="On"
                unCheckedChildren="Off"
                aria-label={`Start ${runtimeBotLabel(props.account)} on Operator Console boot`}
                onChange={(enabled) => void setStartOnOperatorConsoleBoot(enabled)}
              />
            </Space>
          ) : null}
          <Button
            icon={<Settings size={15} />}
            disabled={!runtime}
            onClick={() => {
              if (!runtime) return;
              props.onManage(runtime.runtimeBindingId);
              message.success(`${runtimeBotLabel(props.account)} selected.`);
            }}
          >
            Manage bot
          </Button>
          {props.lifecycleActionsAvailable ? (
            <>
              <Button
                type="primary"
                icon={<Play size={15} />}
                disabled={!canStart}
                loading={busyAction === 'start' || pendingAction === 'start'}
                onClick={() => void requestRuntimeAction('start')}
              >
                Start
              </Button>
              <Button
                icon={<Square size={15} />}
                disabled={!canStop}
                loading={busyAction === 'stop' || pendingAction === 'stop'}
                onClick={() => void requestRuntimeAction('stop')}
              >
                Stop
              </Button>
              <Button
                icon={<RotateCw size={15} />}
                disabled={!canRestart}
                loading={busyAction === 'restart' || pendingAction === 'restart'}
                onClick={() => void requestRuntimeAction('restart')}
              >
                Restart
              </Button>
            </>
          ) : (
            <Typography.Text type="secondary">Lifecycle is managed by the reviewed host release.</Typography.Text>
          )}
        </Space>
      </Space>
    </Card>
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
      message={`${lifecycleActionLabel(lifecycle.action)} ${lifecycle.status}`}
      description={(
        <Space direction="vertical" size={0}>
          <Typography.Text>{lifecycle.message}</Typography.Text>
          <Typography.Text type="secondary">
            Requested {new Date(lifecycle.requestedAt).toLocaleString()}
          </Typography.Text>
        </Space>
      )}
    />
  );
}

function lifecycleActionLabel(action: LifecycleAction): string {
  if (action === 'restart') return 'Restart';
  if (action === 'stop') return 'Stop';
  return 'Start';
}

function AccountReference(props: { account: ContainerRuntimeAccountState }): ReactElement {
  const secondary = [
    props.account.formattedPhoneNumber,
    props.account.wid
  ].filter((value): value is string => Boolean(value?.trim()));
  return (
    <Space direction="vertical" size={2} className="full-width">
      {secondary.slice(0, 2).map((value) => (
        <Typography.Text key={value} type="secondary">{value}</Typography.Text>
      ))}
      <Typography.Text type="secondary" copyable>{props.account.whatsAppAccountId}</Typography.Text>
    </Space>
  );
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
