import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { App, Alert, Button, Card, Descriptions, Space, Tag, Typography } from 'antd';
import { Play, RefreshCw, ShieldAlert, Square } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { StringListInput } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import type { OperatorConsoleActionDescriptor, RuntimeContextState } from '../../types';
import { api, errorMessage, runOperatorAction } from '../../api/client';

type LifecycleAction = 'start' | 'stop' | 'restart';

export function ContainerRuntimePage(props: RoutedPageProps): ReactElement {
  const state = usePageData<JsonRecord>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(data) => (
        <Space direction="vertical" size="large" className="full-width">
          <Alert type="warning" showIcon message={stringValue(data.adminWarning, 'Container runtime actions can change platform services.')} />
          <BotLifecycleCard
            runtimeContext={props.runtimeContext}
            onChanged={() => {
              state.reload();
              void props.runtimeContext.reload();
            }}
          />
          <Card title="Platform Actions">
            <ActionGrid actions={props.actions} actionIds={asArray(data.platformActions).map(String)} onDone={state.reload} />
          </Card>
          <Card title="Start Sequence">
            <Space wrap>{asArray(data.startSequence).map((step, index) => <Tag key={`${index}-${String(step)}`}>{String(step)}</Tag>)}</Space>
          </Card>
          <div className="entity-card-grid">
            {asArray(data.services).map((service, index) => (
              <ServiceCard
                key={`${stringValue(asRecord(service).service)}-${index}`}
                service={asRecord(service)}
                actions={props.actions}
                onDone={state.reload}
              />
            ))}
          </div>
          <Card title="Persistent Volumes">
            <div className="entity-card-grid compact">
              {asArray(data.volumes).map((volume, index) => <VolumeCard key={`${stringValue(asRecord(volume).name)}-${index}`} volume={asRecord(volume)} />)}
            </div>
          </Card>
        </Space>
      )}
    </AsyncBoundary>
  );
}

function BotLifecycleCard(props: {
  runtimeContext: RoutedPageProps['runtimeContext'];
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const bots = props.runtimeContext.state?.bots ?? [];
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    props.runtimeContext.selectedRuntimeBindingId ? [props.runtimeContext.selectedRuntimeBindingId] : []
  );
  const [busyAction, setBusyAction] = useState<LifecycleAction | null>(null);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedBots = bots.filter((bot) => selectedSet.has(bot.runtimeBindingId));
  const canStart = selectedBots.some((bot) => !bot.running);
  const canStop = selectedBots.some((bot) => bot.running);
  const busy = busyAction !== null;

  useEffect(() => {
    const validIds = new Set(bots.map((bot) => bot.runtimeBindingId));
    setSelectedIds((current) => current.filter((runtimeBindingId) => validIds.has(runtimeBindingId)));
  }, [bots]);

  const runLifecycle = async (action: LifecycleAction) => {
    if (!selectedIds.length || busy) {
      return;
    }
    setBusyAction(action);
    try {
      const next = await api<RuntimeContextState>('/api/v1/runtime-context/lifecycle', {
        method: 'POST',
        bodyJson: { runtimeBindingIds: selectedIds, action }
      });
      props.runtimeContext.replaceState(next);
      message.success(lifecycleSuccessMessage(action));
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Card title="Bot Lifecycle">
      <Space direction="vertical" size="middle" className="full-width">
        <StringListInput
          mode="multiple"
          allowClear
          maxTagCount="responsive"
          className="operator-runtime-select"
          loading={props.runtimeContext.loading}
          disabled={props.runtimeContext.loading || !bots.length || busy}
          placeholder="Select bots"
          value={selectedIds}
          options={bots.map((bot) => ({
            value: bot.runtimeBindingId,
            label: `${bot.label}${bot.running ? ' (running)' : ' (stopped)'}`
          }))}
          optionFilterProp="label"
          onChange={setSelectedIds}
        />
        <Space wrap>
          <Button
            icon={<Play size={15} />}
            disabled={!canStart || busy}
            loading={busyAction === 'start'}
            onClick={() => void runLifecycle('start')}
          >
            Start
          </Button>
          <Button
            icon={<Square size={15} />}
            disabled={!canStop || busy}
            loading={busyAction === 'stop'}
            onClick={() => void runLifecycle('stop')}
          >
            Stop
          </Button>
          <Button
            icon={<RefreshCw size={15} />}
            disabled={!canStop || busy}
            loading={busyAction === 'restart'}
            onClick={() => void runLifecycle('restart')}
          >
            Restart
          </Button>
        </Space>
      </Space>
    </Card>
  );
}

function ActionGrid(props: { actions: OperatorConsoleActionDescriptor[]; actionIds: string[]; onDone: () => void }): ReactElement {
  const visible = props.actions.filter((action) =>
    action.status === 'implemented' &&
    props.actionIds.includes(action.id)
  );
  if (!visible.length) {
    return <Typography.Text type="secondary">No lifecycle actions available.</Typography.Text>;
  }
  return (
    <div className="action-grid">
      {visible.map((action) => <RuntimeActionButton key={action.id} action={action} onDone={props.onDone} />)}
    </div>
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

function RuntimeActionButton(props: { action: OperatorConsoleActionDescriptor; onDone: () => void }): ReactElement {
  const { message, modal } = App.useApp();
  const run = async () => {
    try {
      await runOperatorAction(props.action.id, props.action.dangerous ? { confirm: true } : {});
      message.success(`${props.action.title} completed.`);
      props.onDone();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const click = () => {
    if (!props.action.dangerous && props.action.confirmation?.required !== true) {
      void run();
      return;
    }
    modal.confirm({
      title: props.action.title,
      content: props.action.confirmation?.phrase
        ? `Confirm ${props.action.confirmation.phrase}.`
        : props.action.description,
      okButtonProps: { danger: Boolean(props.action.dangerous) },
      onOk: run
    });
  };
  return (
    <Button danger={Boolean(props.action.dangerous)} icon={props.action.dangerous ? <ShieldAlert size={15} /> : <Play size={15} />} onClick={click}>
      {props.action.title}
    </Button>
  );
}

function ServiceCard(props: {
  service: JsonRecord;
  actions: OperatorConsoleActionDescriptor[];
  onDone: () => void;
}): ReactElement {
  const ports = asArray(props.service.publishedPorts);
  const pending = asArray(props.service.pendingRestart);
  const serviceActionIds = asArray(props.service.actions).map(String);
  return (
    <Card
      size="small"
      title={stringValue(props.service.service, 'service')}
      extra={<StatusTag value={props.service.composeStatus ?? props.service.health ?? 'unknown'} />}
    >
      <Space direction="vertical" className="full-width">
        {serviceActionIds.length ? <ActionGrid actions={props.actions} actionIds={serviceActionIds} onDone={props.onDone} /> : null}
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Health"><StatusTag value={props.service.health ?? 'unknown'} /></Descriptions.Item>
          <Descriptions.Item label="Image">{stringValue(props.service.image, 'unknown')}</Descriptions.Item>
          <Descriptions.Item label="Container">{stringValue(props.service.containerName ?? props.service.containerId, 'unknown')}</Descriptions.Item>
          <Descriptions.Item label="Ports">{ports.length ? ports.map(String).join(', ') : 'none'}</Descriptions.Item>
          <Descriptions.Item label="Last start">{stringValue(props.service.lastStartOrRestart, 'unknown')}</Descriptions.Item>
        </Descriptions>
        {pending.length ? <Alert type="info" showIcon message="Pending restart" description={pending.map(String).join('\n')} /> : null}
        {props.service.recentLogs ? <pre className="log-block">{stringValue(props.service.recentLogs)}</pre> : null}
      </Space>
    </Card>
  );
}

function VolumeCard(props: { volume: JsonRecord }): ReactElement {
  return (
    <Card size="small" title={stringValue(props.volume.name, 'volume')}>
      <Typography.Text type="secondary">{stringValue(props.volume.warning, 'Persistent runtime data.')}</Typography.Text>
    </Card>
  );
}
