import type { ReactElement } from 'react';
import { App, Alert, Button, Card, Descriptions, Space, Tag, Typography } from 'antd';
import { Play, RefreshCw, ShieldAlert } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import type { OperatorConsoleActionDescriptor } from '../../types';
import { errorMessage, runOperatorAction } from '../../api/client';

export function ContainerRuntimePage(props: RoutedPageProps): ReactElement {
  const state = usePageData<JsonRecord>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(data) => (
        <Space direction="vertical" size="large" className="full-width">
          <Alert type="warning" showIcon message={stringValue(data.adminWarning, 'Container runtime actions can change platform services.')} />
          <Card title="Platform Actions">
            <ActionGrid actions={props.actions} actionIds={platformActionIds(asArray(data.actions).map(String))} onDone={state.reload} />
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
                actionIds={asArray(data.actions).map(String)}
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

function platformActionIds(actionIds: string[]): string[] {
  const serviceActions = new Set([
    'compose.infrastructure.start',
    'compose.bot.start',
    'compose.bot.stop',
    'compose.bot.restart',
    'compose.worker.start',
    'compose.worker.stop',
    'compose.operator-console.restart',
    'compose.migrate'
  ]);
  return actionIds.filter((actionId) => !serviceActions.has(actionId));
}

function ActionGrid(props: { actions: OperatorConsoleActionDescriptor[]; actionIds: string[]; onDone: () => void }): ReactElement {
  const visible = props.actions.filter((action) =>
    action.status === 'implemented' &&
    (props.actionIds.length === 0 || props.actionIds.includes(action.id))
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
  actionIds: string[];
  onDone: () => void;
}): ReactElement {
  const ports = asArray(props.service.publishedPorts);
  const pending = asArray(props.service.pendingRestart);
  const serviceActionIds = actionIdsForService(stringValue(props.service.service), props.actionIds);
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

function actionIdsForService(service: string, availableActionIds: string[]): string[] {
  const map: Record<string, string[]> = {
    postgres: ['compose.infrastructure.start'],
    redis: ['compose.infrastructure.start'],
    bot: ['compose.bot.start', 'compose.bot.stop', 'compose.bot.restart'],
    worker: ['compose.worker.start', 'compose.worker.stop'],
    'operator-console': ['compose.operator-console.restart'],
    migrate: ['compose.migrate']
  };
  const allowed = new Set(map[service] ?? []);
  return availableActionIds.filter((actionId) => allowed.has(actionId));
}

function VolumeCard(props: { volume: JsonRecord }): ReactElement {
  return (
    <Card size="small" title={stringValue(props.volume.name, 'volume')}>
      <Typography.Text type="secondary">{stringValue(props.volume.warning, 'Persistent runtime data.')}</Typography.Text>
    </Card>
  );
}
