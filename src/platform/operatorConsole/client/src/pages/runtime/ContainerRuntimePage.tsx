import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { App, Button, Card, Descriptions, Empty, Input, Space, Switch, Typography } from 'antd';
import { Play, RotateCw, Search, Settings, Square } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { routeForPage } from '../../app/paths';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { StatusTag } from '../../components/StatusTag';
import type { BotContainerStatus, ContainerRuntimeAccountState, ContainerRuntimeState } from '../../types';
import { api, errorMessage } from '../../api/client';
import { readableDisplayNameForRecord } from '../../components/value';

type LifecycleAction = 'start' | 'stop' | 'restart';
const BOOT_START_CONTROL_ID = 'runtimeBinding.START_ON_OPERATOR_CONSOLE_BOOT';

export function ContainerRuntimePage(props: RoutedPageProps): ReactElement {
  const navigate = useNavigate();
  const state = usePageData<ContainerRuntimeState>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  const [query, setQuery] = useState('');
  const botOverviewPage = props.manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'bot-overview');

  const manageBot = (runtimeBindingId: string) => {
    props.runtimeContext.setSelectedRuntimeBindingId(runtimeBindingId);
    if (botOverviewPage) {
      navigate(routeForPage(botOverviewPage));
    }
  };

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const accounts = filterAccounts(data.accounts, query);
        return (
          <Space direction="vertical" size="middle" className="full-width">
            <Input
              allowClear
              prefix={<Search size={15} />}
              placeholder="Search accounts"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {accounts.length ? (
              <div className="entity-card-grid">
                {accounts.map((account) => (
                  <AccountBotCard
                    key={account.whatsAppAccountId}
                    account={account}
                    onManage={manageBot}
                    onChanged={() => {
                      void state.reload();
                      void props.runtimeContext.reload();
                    }}
                  />
                ))}
              </div>
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query.trim() ? 'No matching accounts' : 'No WhatsApp accounts'} />
            )}
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

function AccountBotCard(props: {
  account: ContainerRuntimeAccountState;
  onManage: (runtimeBindingId: string) => void;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [busyAction, setBusyAction] = useState<LifecycleAction | null>(null);
  const [savingBootStart, setSavingBootStart] = useState(false);
  const [bootStartDraft, setBootStartDraft] = useState<boolean | null>(null);
  const runtime = props.account.runtime;
  const status: BotContainerStatus = runtime?.status ?? 'not-configured';
  const busy = busyAction !== null;
  const canStart = Boolean(runtime && !runtime.bot.running && !busy);
  const canStop = Boolean(runtime && runtime.bot.running && !busy);
  const canRestart = Boolean(runtime && runtime.bot.running && !busy);
  const bootStartEnabled = bootStartDraft ?? runtime?.settings.startOnOperatorConsoleBoot ?? false;

  useEffect(() => {
    setBootStartDraft(null);
  }, [runtime?.runtimeBindingId, runtime?.settings.startOnOperatorConsoleBoot]);

  const requestRuntimeAction = async (action: LifecycleAction) => {
    if (!runtime || busy) {
      return;
    }
    setBusyAction(action);
    try {
      await api(`/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}/${action}`, { method: 'POST' });
      message.success(lifecycleSuccessMessage(action));
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusyAction(null);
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
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Bot">{runtimeBotLabel(props.account)}</Descriptions.Item>
          <Descriptions.Item label="Container"><StatusTag value={statusLabel(status)} positive={['running']} negative={['stopped', 'not configured']} /></Descriptions.Item>
          <Descriptions.Item label="Env file">{runtime?.envFile ?? 'None'}</Descriptions.Item>
          <Descriptions.Item label="Endpoint">{runtime?.appBaseUrl ?? 'None'}</Descriptions.Item>
          <Descriptions.Item label="Last start">{runtime?.bot.startedAt ?? 'Never'}</Descriptions.Item>
        </Descriptions>
        <Space wrap className="runtime-action-row">
          {runtime ? (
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
            onClick={() => runtime ? props.onManage(runtime.runtimeBindingId) : undefined}
          >
            Manage bot
          </Button>
          <Button
            type="primary"
            icon={<Play size={15} />}
            disabled={!canStart}
            loading={busyAction === 'start'}
            onClick={() => void requestRuntimeAction('start')}
          >
            Start
          </Button>
          <Button
            icon={<Square size={15} />}
            disabled={!canStop}
            loading={busyAction === 'stop'}
            onClick={() => void requestRuntimeAction('stop')}
          >
            Stop
          </Button>
          <Button
            icon={<RotateCw size={15} />}
            disabled={!canRestart}
            loading={busyAction === 'restart'}
            onClick={() => void requestRuntimeAction('restart')}
          >
            Restart
          </Button>
        </Space>
      </Space>
    </Card>
  );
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
