import type { ReactElement } from 'react';
import { useMemo, useState } from 'react';
import { Alert, App, Button, Card, Form, Select, Space, Tabs } from 'antd';
import { Play } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceTable } from '../../components/ResourceTable';
import { ResourceView } from '../../components/ResourceView';
import { SchemaValueInput } from '../../components/SchemaForm';
import type { ActionDescriptor, CatalogResponse } from '../../types';
import { errorMessage, runOperatorAction, withQueryParams } from '../../api/client';

export function DeveloperToolsPage(props: RoutedPageProps & { mode: 'catalog' | 'commands' | 'actions' }): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const requiresRuntime = props.page.runtimeContext === 'single-required';
  const catalog = usePageData<CatalogResponse>('/api/v1/operator-console/catalog', props.refreshKey, props.onAuthLost);
  const commands = useOptionalPageData<unknown[]>(requiresRuntime && !runtimeBindingId ? null : withQueryParams('/api/v1/commands', { runtimeBindingId }), props.refreshKey, props.onAuthLost);
  const actions = useMemo(() => props.manifest.modules.flatMap((module) => module.actions ?? []), [props.manifest]);
  const activeKey = props.mode === 'commands' ? 'commands' : props.mode === 'actions' ? 'actions' : 'catalog';

  if (requiresRuntime && !runtimeBindingId) {
    return <Alert type="info" showIcon message="Select a bot in the header to inspect command parity." />;
  }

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
                    <ResourceView value={{ actions: data.actions, planes: data.planes, generatedAt: data.generatedAt }} />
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
          children: (
            <AsyncBoundary state={catalog}>
              {(data) => <ActionRunner actions={data.actions.filter((action) => actions.some((manifestAction) => manifestAction.id === action.id))} runtimeBindingId={requiresRuntime ? runtimeBindingId : undefined} />}
            </AsyncBoundary>
          )
        }
      ]}
    />
  );
}

function ActionRunner(props: { actions: ActionDescriptor[]; runtimeBindingId?: string | undefined }): ReactElement {
  const { message } = App.useApp();
  const runnable = props.actions.filter((action) => !action.runtimeBridgeRequired);
  const [actionId, setActionId] = useState(runnable[0]?.id ?? '');
  const [body, setBody] = useState<Record<string, unknown>>(() => defaultActionInput(runnable[0]));
  const [result, setResult] = useState<unknown>(null);
  const selected = runnable.find((action) => action.id === actionId);
  const hasInputs = selected ? hasSchemaInputs(selected.inputSchema) : false;

  return (
    <Card title="Action Runner">
      <Space direction="vertical" size="large" className="full-width">
        <Alert type="info" showIcon message="This developer tool uses generated controls from action schemas." />
        <Form
          layout="vertical"
          onFinish={async () => {
            if (!selected) return;
            if (selected.dangerous && body.confirm !== true) {
              message.error('Confirm this action before running it.');
              return;
            }
            try {
              const payload = await runOperatorAction(selected.id, props.runtimeBindingId ? { ...body, runtimeBindingId: props.runtimeBindingId } : body);
              setResult(payload);
              message.success(`${selected.label} completed.`);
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
                setBody(defaultActionInput(runnable.find((action) => action.id === value)));
                setResult(null);
              }}
              options={runnable.map((action) => ({
                value: action.id,
                label: `${action.label} (${action.id})`
              }))}
            />
          </Form.Item>
          {selected ? <Alert type={selected.dangerous ? 'error' : 'info'} showIcon message={selected.description} /> : null}
          {selected && hasInputs ? (
            <Form.Item label="Parameters">
              <SchemaValueInput
                schema={selected.inputSchema}
                ui={selected.ui}
                value={body}
                onChange={(value) => setBody(asActionBody(value))}
                onCommit={(value) => setBody(asActionBody(value))}
              />
            </Form.Item>
          ) : <Alert type="success" showIcon message="No inputs required." />}
          <Button type={selected?.dangerous ? 'primary' : 'default'} danger={Boolean(selected?.dangerous)} htmlType="submit" icon={<Play size={15} />}>
            Run
          </Button>
        </Form>
        {result !== null ? <ResourceView value={result} /> : null}
      </Space>
    </Card>
  );
}

function hasSchemaInputs(schema: ActionDescriptor['inputSchema']): boolean {
  if (schema.type !== 'object') {
    return true;
  }
  return Object.keys(schema.properties ?? {}).length > 0;
}

function defaultActionInput(action: ActionDescriptor | undefined): Record<string, unknown> {
  if (!action || action.inputSchema.type !== 'object') {
    return {};
  }
  return Object.fromEntries(Object.entries(action.inputSchema.properties ?? {}).map(([key, schema]) => [
    key,
    schema.type === 'boolean' ? false : schema.type === 'number' ? schema.min ?? 0 : schema.type === 'array' ? [] : schema.type === 'object' ? {} : ''
  ]));
}

function asActionBody(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
