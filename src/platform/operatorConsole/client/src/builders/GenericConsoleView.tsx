import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { Alert, App, Button, Card, Checkbox, Descriptions, Empty, Form, Input, InputNumber, Popconfirm, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import { RefreshCw } from 'lucide-react';
import {
  consoleViewActionNotice,
  consoleViewActionUrl,
  parseConsoleView,
  type ConsoleView,
  type ConsoleViewAction,
  type ConsoleViewBlock,
  type ConsoleViewCell,
  type ConsoleViewField,
  type ConsoleViewTone
} from '../../../../../../packages/plugin-sdk/src/console-view';
import { api, errorMessage, withQueryParams } from '../api/client';
import { useOptionalPageData } from '../app/hooks';
import { AsyncBoundary } from '../components/AsyncState';
import { stringValue } from '../components/value';
import { useIsPhone } from '../components/modern';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';
import { WorkflowProgramBuilder, type WorkflowBuilderAction } from './WorkflowProgramBuilder';
import type { WorkflowProgram } from '../../../../workflows/contracts';

/**
 * Generic renderer for plugin console views (Core API 0.3.41; workflow fields and visibleWhen 0.3.49; date fields, host actions and notices 0.3.50). The panel's `state` endpoint
 * returns a console-view.v1 document; this host component draws it. Actions only call the
 * panel's own declared endpoints, and the view reloads after each one.
 */
export function GenericConsoleView(props: OperatorControlBuilderProps): ReactElement {
  const endpoints = props.control.descriptor.ui.builderEndpoints ?? {};
  const context = useMemo(() => ({
    scopeId: stringValue(props.context.scopeId),
    runtimeBindingId: stringValue(props.context.runtimeBindingId)
  }), [props.context.scopeId, props.context.runtimeBindingId]);
  const statePath = endpoints.state && context.scopeId
    ? withQueryParams(consoleViewActionUrl(endpoints.state, context), { runtimeBindingId: context.runtimeBindingId })
    : null;
  const state = useOptionalPageData<unknown>(statePath, props.refreshKey, props.onAuthLost);
  return <Card size="small" title={props.control.descriptor.label}
    extra={<Button size="small" aria-label="Refresh" icon={<RefreshCw size={14} />} onClick={state.reload}>Refresh</Button>}>
    <AsyncBoundary state={state}>{(raw) => {
      const parsed = parseConsoleView(raw, Object.keys(endpoints));
      if (!parsed.ok) return <Alert type="error" showIcon message="This panel sent a view the console cannot show" description={parsed.reason} />;
      return <ConsoleViewBody view={parsed.view} endpoints={endpoints} context={context} onDone={() => { state.reload(); props.onChanged(); }} />;
    }}</AsyncBoundary>
  </Card>;
}

function ConsoleViewBody(props: { view: ConsoleView; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }): ReactElement {
  return <Space direction="vertical" size="middle" className="full-width">
    {props.view.title ? <Typography.Title level={5}>{props.view.title}</Typography.Title> : null}
    {props.view.blocks.map((block, index) => <ViewBlock key={index} block={block} {...props} />)}
  </Space>;
}

function ViewBlock(props: { block: ConsoleViewBlock; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }): ReactElement | null {
  const { block } = props;
  const phone = useIsPhone();
  switch (block.type) {
    case 'heading': return <Typography.Title level={5} style={{ margin: 0 }}>{block.text}</Typography.Title>;
    case 'text': { const type = textType(block.tone); return <Typography.Paragraph {...(type ? { type } : {})} style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{block.text}</Typography.Paragraph>; }
    case 'alert': return <Alert type={block.tone} showIcon message={block.title} {...(block.text ? { description: block.text } : {})} />;
    case 'stats': return <Descriptions size="small" column={{ xs: 1, sm: 2, md: 3 }} items={block.items.map((item, index) => ({
      key: String(index), label: item.label,
      children: item.tone && item.tone !== 'default' && item.tone !== 'muted' ? <Tag color={tagColor(item.tone)}>{String(item.value)}</Tag> : String(item.value)
    }))} />;
    // On a phone each row becomes a card of label/value pairs, so nothing wraps mid-value.
    case 'table': return phone ? <Space direction="vertical" className="full-width">
      {block.rows.length === 0 ? <Empty description={block.emptyText ?? 'Nothing here yet.'} /> : null}
      {block.rows.map((row) => <Card key={row.id} size="small">
        <Descriptions size="small" column={1} items={block.columns.map((column) => ({ key: column.key, label: column.label,
          children: <span style={{ whiteSpace: 'nowrap' }}>{cellText(row.cells[column.key])}</span> }))} />
        {row.actions?.length ? <Space wrap style={{ marginTop: 8 }}>{row.actions.map((action, index) =>
          <ViewActionButton key={index} action={action} endpoints={props.endpoints} context={props.context} onDone={props.onDone} size="small" />)}</Space> : null}
      </Card>)}
      {block.truncated ? <Typography.Text type="secondary">Only the first {block.rows.length} rows are shown.</Typography.Text> : null}
    </Space> : <Space direction="vertical" className="full-width">
      <Table size="small" rowKey="id" pagination={block.rows.length > 20 ? { pageSize: 20 } : false} scroll={{ x: true }}
        locale={{ emptyText: <Empty description={block.emptyText ?? 'Nothing here yet.'} /> }}
        dataSource={block.rows}
        columns={[
          ...block.columns.map((column) => ({ key: column.key, title: <span style={{ whiteSpace: 'nowrap' }}>{column.label}</span>,
            render: (_: unknown, row: typeof block.rows[number]) => cellText(row.cells[column.key]) })),
          ...(block.rows.some((row) => row.actions?.length) ? [{ key: '__actions', title: '', render: (_: unknown, row: typeof block.rows[number]) =>
            <Space wrap>{(row.actions ?? []).map((action, index) => <ViewActionButton key={index} action={action} endpoints={props.endpoints} context={props.context} onDone={props.onDone} size="small" />)}</Space> }] : [])
        ]} />
      {block.truncated ? <Typography.Text type="secondary">Only the first {block.rows.length} rows are shown.</Typography.Text> : null}
    </Space>;
    case 'form': return <ViewForm endpoints={props.endpoints} context={props.context} onDone={props.onDone} block={block} />;
    case 'actions': return <Space wrap>{block.items.map((action, index) => <ViewActionButton key={index} action={action} endpoints={props.endpoints} context={props.context} onDone={props.onDone} />)}</Space>;
    default: return null;
  }
}

function ViewForm(props: { block: Extract<ConsoleViewBlock, { type: 'form' }>; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }): ReactElement {
  const [form] = Form.useForm();
  const initial = useMemo(() => Object.fromEntries(props.block.fields.map((field) => [field.key, field.value ?? (field.kind === 'switch' ? false : undefined)])), [props.block]);
  useEffect(() => { form.setFieldsValue(initial); }, [form, initial]);
  const run = useViewAction(props);
  return <Form form={form} layout="vertical" initialValues={initial}
    onFinish={(values: Record<string, unknown>) => void run(props.block.submit, values)}>
    {props.block.fields.map((field) => <ViewFormItem key={field.key} field={field} endpoints={props.endpoints} context={props.context} />)}
    <Button htmlType="submit" type={props.block.submit.tone === 'primary' ? 'primary' : 'default'} danger={props.block.submit.tone === 'danger'}>{props.block.submit.label}</Button>
  </Form>;
}

/** One form field; with `visibleWhen` it shows (and submits) only while the named field holds one of the values. */
function ViewFormItem(props: { field: ConsoleViewField; endpoints: Record<string, string>; context: Record<string, string> }): ReactElement | null {
  const { field } = props;
  const form = Form.useFormInstance();
  const watched: unknown = Form.useWatch(field.visibleWhen ? field.visibleWhen.field : '__unwatched__', form);
  if (field.visibleWhen && !field.visibleWhen.values.includes(String(watched ?? ''))) return null;
  return <Form.Item name={field.key} label={field.label} {...(field.help ? { extra: field.help } : {})}
    valuePropName={field.kind === 'switch' ? 'checked' : 'value'} rules={[
      ...(field.required ? [{ required: true, message: `${field.label} is required.` }] : []),
      ...(field.kind === 'time' ? [{ pattern: TIME_24H, message: `${field.label}: use 24-hour HH:MM, for example 09:30 or 21:00.` }] : []),
      ...(field.kind === 'date' ? [{ pattern: /^\d{4}-\d{2}-\d{2}$/, message: `${field.label}: use a date like 2026-12-01.` }] : [])
    ]}>
    {field.kind === 'workflow'
      ? <WorkflowFieldInput catalog={field.catalog ? props.endpoints[field.catalog] : undefined} context={props.context} />
      : fieldInput(field)}
  </Form.Item>;
}

/** A `workflow` field: the host's workflow editor over the actions its catalog endpoint lists (Core API 0.3.49). */
function WorkflowFieldInput(props: { catalog: string | undefined; context: Record<string, string>;
  value?: WorkflowProgram | null; onChange?: (value: WorkflowProgram | null) => void }): ReactElement {
  const path = props.catalog ? withQueryParams(consoleViewActionUrl(props.catalog, props.context),
    { runtimeBindingId: props.context.runtimeBindingId, scopeId: props.context.scopeId }) : null;
  const catalog = useOptionalPageData<{ actions: WorkflowBuilderAction[] }>(path, 0, () => undefined);
  return <Space direction="vertical" className="full-width">
    {catalog.error ? <Alert type="warning" message={catalog.error} /> : null}
    <WorkflowProgramBuilder actions={catalog.data?.actions ?? []} value={props.value ?? undefined}
      onChange={(program) => props.onChange?.(program ?? null)} />
  </Space>;
}

function ViewActionButton(props: { action: ConsoleViewAction; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void; size?: 'small' | undefined }): ReactElement {
  const run = useViewAction(props);
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); try { await run(props.action); } finally { setBusy(false); } };
  const button = <Button {...(props.size ? { size: props.size } : {})} loading={busy} type={props.action.tone === 'primary' ? 'primary' : 'default'} danger={props.action.tone === 'danger'}
    onClick={props.action.confirm ? undefined : () => void go()}>{props.action.label}</Button>;
  return props.action.confirm
    ? <Popconfirm title={props.action.confirm.title} {...(props.action.confirm.text ? { description: props.action.confirm.text } : {})} onConfirm={() => go()}>{button}</Popconfirm>
    : button;
}

function useViewAction(props: { endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }) {
  const { message } = App.useApp();
  return async (action: ConsoleViewAction, values: Record<string, unknown> = {}) => {
    try {
      const template = props.endpoints[action.endpoint];
      if (!template) throw new Error('This action is not one of the panel\'s endpoints.');
      const url = withQueryParams(consoleViewActionUrl(template, props.context, action.params), { runtimeBindingId: props.context.runtimeBindingId });
      // The runtime binding travels in the body too: host actions (Core API 0.3.50) read it there.
      const response = await api<unknown>(url, { method: 'POST', bodyJson: { ...(action.body ?? {}), ...values, runtimeBindingId: props.context.runtimeBindingId } });
      const notice = consoleViewActionNotice(response);
      if (notice) message.open({ type: notice.tone, content: notice.text, duration: 8 });
      else message.success(`${action.label}: done.`);
      props.onDone();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
}

function fieldInput(field: ConsoleViewField): ReactElement {
  switch (field.kind) {
    case 'textarea': return <Input.TextArea autoSize={{ minRows: 3, maxRows: 12 }} aria-label={field.label} />;
    case 'number': return <InputNumber aria-label={field.label} className="full-width" />;
    case 'switch': return <Switch aria-label={field.label} />;
    case 'select': return <Select aria-label={field.label} options={field.options ?? []} />;
    // A short fixed list (weekdays, for example) reads best as checkboxes.
    case 'multiselect': return <Checkbox.Group aria-label={field.label} options={field.options ?? []} />;
    // Always 24 h (HH:MM), like stored values and the table; the browser's picker follows the OS clock.
    case 'time': return <Input inputMode="numeric" placeholder="HH:MM" maxLength={5} aria-label={field.label} style={{ maxWidth: 140 }} />;
    // A plain calendar date as text (YYYY-MM-DD), as the plugin stores it; the browser offers its date picker.
    case 'date': return <Input type="date" aria-label={field.label} style={{ maxWidth: 200 }} />;
    default: return <Input aria-label={field.label} />;
  }
}

export const TIME_24H = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

export function cellText(value: ConsoleViewCell | undefined): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}

function textType(tone: ConsoleViewTone | undefined): 'secondary' | 'success' | 'warning' | 'danger' | undefined {
  if (tone === 'muted') return 'secondary';
  if (tone === 'success') return 'success';
  if (tone === 'warning') return 'warning';
  if (tone === 'error') return 'danger';
  return undefined;
}

function tagColor(tone: ConsoleViewTone): string {
  return tone === 'success' ? 'green' : tone === 'warning' ? 'orange' : tone === 'error' ? 'red' : 'blue';
}
