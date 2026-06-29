import type { ReactElement } from 'react';
import { useMemo, useState } from 'react';
import { Alert, App, Button, Card, Form, Input, Select, Space, Tabs } from 'antd';
import { Play } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import type { CatalogResponse, OperatorConsoleActionDescriptor } from '../../types';
import { errorMessage, runOperatorAction } from '../../api/client';

export function DeveloperToolsPage(props: RoutedPageProps & { mode: 'catalog' | 'commands' | 'actions' }): ReactElement {
  const catalog = usePageData<CatalogResponse>('/api/v1/operator-console/catalog', props.refreshKey, props.onAuthLost);
  const commands = usePageData<unknown[]>('/api/v1/commands', props.refreshKey, props.onAuthLost);
  const actions = useMemo(() => props.manifest.modules.flatMap((module) => module.actions ?? []), [props.manifest]);
  const activeKey = props.mode === 'commands' ? 'commands' : props.mode === 'actions' ? 'actions' : 'catalog';

  return (
    <Tabs
      activeKey={activeKey}
      items={[
        {
          key: 'catalog',
          label: 'Control Catalog',
          children: (
            <Card title="Control Catalog">
              <AsyncBoundary state={catalog}>
                {(data) => (
                  <Space direction="vertical" size="large" className="full-width">
                    <ResourceTable rows={data.controls} preferredColumns={['id', 'label', 'domain', 'section', 'plane', 'visibility', 'configurable', 'dangerous']} />
                    <JsonDeveloperPanel value={data} />
                  </Space>
                )}
              </AsyncBoundary>
            </Card>
          )
        },
        {
          key: 'commands',
          label: 'Command Parity',
          children: (
            <Card title="Command Parity">
              <AsyncBoundary state={commands}>{(data) => <ResourceTable rows={data} />}</AsyncBoundary>
            </Card>
          )
        },
        {
          key: 'actions',
          label: 'Action Runner',
          children: <ActionRunner actions={actions} />
        }
      ]}
    />
  );
}

function ActionRunner(props: { actions: OperatorConsoleActionDescriptor[] }): ReactElement {
  const { message } = App.useApp();
  const runnable = props.actions.filter((action) => action.status === 'implemented');
  const [actionId, setActionId] = useState(runnable[0]?.id ?? '');
  const [body, setBody] = useState('{}');
  const [result, setResult] = useState<unknown>(null);
  const selected = runnable.find((action) => action.id === actionId);

  return (
    <Card title="Raw Action Runner">
      <Space direction="vertical" size="large" className="full-width">
        <Alert type="warning" showIcon message="This developer tool submits raw JSON to operator-console actions." />
        <Form
          layout="vertical"
          onFinish={async () => {
            if (!selected) return;
            try {
              const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
              const payload = await runOperatorAction(selected.id, selected.dangerous ? { ...parsed, confirm: true } : parsed);
              setResult(payload);
              message.success(`${selected.title} completed.`);
            } catch (error) {
              message.error(errorMessage(error));
              setResult({ error: errorMessage(error) });
            }
          }}
        >
          <Form.Item label="Action">
            <Select
              value={actionId}
              showSearch
              optionFilterProp="label"
              onChange={(value) => {
                setActionId(value);
                setResult(null);
              }}
              options={runnable.map((action) => ({
                value: action.id,
                label: `${action.title} (${action.id})`
              }))}
            />
          </Form.Item>
          {selected ? <Alert type={selected.dangerous ? 'error' : 'info'} showIcon message={selected.description} /> : null}
          <Form.Item label="JSON body">
            <Input.TextArea rows={8} value={body} onChange={(event) => setBody(event.target.value)} />
          </Form.Item>
          <Button type={selected?.dangerous ? 'primary' : 'default'} danger={Boolean(selected?.dangerous)} htmlType="submit" icon={<Play size={15} />}>
            Run
          </Button>
        </Form>
        {result !== null ? <JsonDeveloperPanel title="Result" value={result} defaultOpen /> : null}
      </Space>
    </Card>
  );
}
