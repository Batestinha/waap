import { ActionIcon } from '../components/ActionIcon';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ItemDetails } from '../components/ItemDetails';
import { CollectionPreview } from '../components/CollectionPreview';
import { Alert, App, Button, Checkbox, Empty, Form, Input, InputNumber, Modal, Popconfirm, Segmented, Select, SkinLabel, Space, Switch, Table, Typography } from '@m3/ui';
import {
  consoleViewActionNotice,
  consoleViewActionUrl,
  parseConsoleView,
  type ConsoleView,
  type ConsoleViewAction,
  type ConsoleViewBlock,
  type ConsoleViewCell,
  type ConsoleViewField,
  type ConsoleWorkflowRouting,
  type ConsoleViewTone
} from '../../../../../../packages/plugin-sdk/src/console-view';
import { parseStructuredListLayout } from '../../../../../../packages/plugin-sdk/src/structured-list';
import { StructuredListBody, capabilityMap } from './structuredList/StructuredListEditor';
import { api, errorMessage, withQueryParams } from '../api/client';
import { useOptionalPageData } from '../app/hooks';
import { AsyncBoundary } from '../components/AsyncState';
import { directorySchema, DirectoryUnits, useDirectoryPhotos, type Directory } from './ConsoleDirectory';
import { asArray, asRecord, stringValue } from '../components/value';
import { useIsPhone } from '../components/modern';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';
import { WorkflowProgramBuilder, type WorkflowBuilderAction } from './WorkflowProgramBuilder';
import type { WorkflowProgram } from '../../../../workflows/contracts';

/**
 * Generic renderer for plugin console views (Core API 0.3.41; workflow fields and visibleWhen 0.3.49; date fields, host actions and notices 0.3.50; button dialogs 0.3.55). The panel's `state` endpoint
 * returns a console-view.v1 document; this host component draws it. Actions only call the
 * panel's own declared endpoints, and the view reloads after each one.
 */
const ReadPanel = createContext<(params: Record<string, string>) => void>(() => undefined);

function extensionQuery(context: Record<string, string>) {
  const { target, targetId, consoleExtension, contextKey, memberWid } = context;
  return target && targetId ? { target, targetId, consoleExtension, contextKey, memberWid } : {};
}

export function GenericConsoleView(props: OperatorControlBuilderProps): ReactElement {
  const endpoints = props.control.descriptor.ui.builderEndpoints ?? {};
  const context = useMemo(() => ({
    target: stringValue(props.context.target),
    targetId: stringValue(props.context.targetId),
    consoleExtension: stringValue(props.context.consoleExtension ?? props.context.consoleTool),
    contextKey: stringValue(props.context.contextKey),
    memberWid: stringValue(props.context.memberWid),
    scopeId: stringValue(props.context.scopeId),
    runtimeBindingId: stringValue(props.context.runtimeBindingId)
  }), [props.context.memberWid, props.context.scopeId, props.context.runtimeBindingId, props.context.target,
    props.context.targetId, props.context.consoleExtension, props.context.consoleTool, props.context.contextKey]);
  const [query, setQuery] = useState<Record<string, string>>({});
  const statePath = endpoints.state && context.scopeId
    ? withQueryParams(consoleViewActionUrl(endpoints.state, context), { ...query, ...extensionQuery(context), runtimeBindingId: context.runtimeBindingId })
    : null;
  const state = useOptionalPageData<unknown>(statePath, props.refreshKey, props.onAuthLost);
  return <ReadPanel.Provider value={setQuery}><section className="m-section view-panel" aria-label={props.control.descriptor.label}>
    <div className="m-section-header"><div className="m-section-heading"><h3 className="m-section-title"><SkinLabel>{props.control.descriptor.label}</SkinLabel></h3></div>
      <div className="m-section-actions"><Button size="small" type="text" aria-label="Refresh" title="Refresh" icon={<ActionIcon name="refresh" />} onClick={state.reload} /></div></div>
    <AsyncBoundary state={state}>{(raw) => {
      const parsed = parseConsoleView(raw, Object.keys(endpoints));
      if (!parsed.ok) return <Alert type="error" showIcon message="This panel sent a view the console cannot show" description={parsed.reason} />;
      const rowId = stringValue(props.context.focusRow);
      const originals = asArray(asRecord(raw).blocks);
      const blocks = parsed.view.blocks.flatMap((block, index): PresentedBlock[] => {
        if (block.type === 'table') {
          const directory = directorySchema.safeParse(asRecord(originals[index]).directory);
          if (directory.success) block = { ...block, directory: directory.data } as PresentedTable;
        }
        if (props.context.formOnly) return block.type === 'form' || block.type === 'structured-list' ? [block] : [];
        if (props.context.listOnly && (block.type === 'form' || block.type === 'structured-list')) return [];
        if (!rowId) return [block];
        return block.type === 'table' ? [{ ...block, rows: block.rows.filter(row => row.id === rowId), emptyText: 'This item is no longer available here.' }] : [];
      });
      return <ConsoleViewBody view={{ ...parsed.view, blocks }} builder={props} endpoints={endpoints} context={context} onDone={() => { state.reload(); props.onChanged(); }} />;
    }}</AsyncBoundary>
  </section></ReadPanel.Provider>;
}

type PresentedTable = Extract<ConsoleViewBlock, { type: 'table' }> & { directory?: Directory };
type PresentedBlock = Exclude<ConsoleViewBlock, { type: 'table' }> | PresentedTable;

function ConsoleViewBody(props: { builder: OperatorControlBuilderProps; view: ConsoleView; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }): ReactElement {
  const { title, blocks } = props.view;
  const [actions, list] = blocks;
  const emptyList = blocks.length === 2 && actions?.type === 'actions' && list?.type === 'table' && !list.rows.length;
  return <Space direction="vertical" size="middle" className="full-width">
    {title && title.trim().toLowerCase() !== props.builder.control.descriptor.label.trim().toLowerCase() && <Typography.Title level={5}>{title}</Typography.Title>}
    {emptyList ? <Empty description={list.emptyText ?? 'Nothing here yet.'}><ViewBlock {...props} block={actions} /></Empty>
      : blocks.map((block, index) => <ViewBlock key={block.type === 'form' || block.type === 'structured-list' ? block.type + '-' + block.id : index} block={block} {...props} />)}
  </Space>;
}

function ViewBlock(props: { block: ConsoleViewBlock; builder: OperatorControlBuilderProps; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }): ReactElement | null {
  const { block } = props;
  switch (block.type) {
    case 'link': return <Typography.Link href={block.href} target="_blank" rel="noopener noreferrer">{block.text}</Typography.Link>;
    case 'heading': return <Typography.Title level={5} style={{ margin: 0 }}>{block.text}</Typography.Title>;
    case 'text': { const type = textType(block.tone); return <Typography.Paragraph {...(type ? { type } : {})} style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{block.text}</Typography.Paragraph>; }
    case 'alert': return <Alert type={block.tone} showIcon message={block.title} {...(block.text ? { description: block.text } : {})} />;
    case 'stats': return <div className="view-stats">{block.items.map((item, index) =>
      <div key={index} className="view-stat" data-tone={item.tone ?? 'default'}>
        <span className="view-stat-value">{typeof item.value === 'number' ? item.value.toLocaleString() : item.value}</span>
        <span className="view-stat-label">{item.label}</span>
      </div>)}</div>;
    case 'table': return <ViewTable block={block} endpoints={props.endpoints} context={props.context} onDone={props.onDone} />;
    case 'form': return <ViewForm endpoints={props.endpoints} context={props.context} onDone={props.onDone} block={block} />;
    case 'structured-list': return <ViewStructuredList {...props} block={block} />;
    case 'actions': return <Space wrap>{block.items.map((action, index) => <ViewActionButton key={index} action={action} endpoints={props.endpoints} context={props.context} onDone={props.onDone} />)}</Space>;
    default: return null;
  }
}

type StructuredBlock = Extract<ConsoleViewBlock, { type: 'structured-list' }>;
type ViewOperations = { endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void };

function ViewStructuredList(props: ViewOperations & { block: StructuredBlock; builder: OperatorControlBuilderProps }): ReactElement {
  const [block, setBlock] = useState(props.block);
  const external = JSON.stringify(props.block);
  useEffect(() => setBlock(JSON.parse(external) as StructuredBlock), [external]);
  const layout = useMemo(() => parseStructuredListLayout(block.layout, Object.keys(props.endpoints)), [block.layout, props.endpoints]);
  const config = useMemo(() => ({ item: [block.item] }), [block.item]);
  const savedCapabilities = useMemo(() => capabilityMap(block.capabilities), [block.capabilities]);
  const endpoints = { ...props.endpoints };
  delete endpoints.draftCapabilities;
  if (block.draftCapabilities) endpoints.draftCapabilities = props.endpoints[block.draftCapabilities]!;
  if (!layout.ok) return <Alert type="error" showIcon message="This editor sent a layout the console cannot show" description={layout.reason} />;
  return <StructuredListBody {...props.builder} context={props.context} controls={[]} config={config}
    layout={layout.layout} savedCapabilities={savedCapabilities}
    endpoints={endpoints}
    onConfigSaved={async (next) => {
      const response = await postViewAction(props, block.submit, { item: (next.item as unknown[])[0] });
      const parsed = parseConsoleView({ kind: 'console-view.v1', blocks: [response] }, Object.keys(props.endpoints));
      const saved = parsed.ok ? parsed.view.blocks[0] : undefined;
      if (saved?.type !== 'structured-list' || saved.id !== block.id) throw new Error('The saved editor item could not be read. Refresh the panel.');
      setBlock(saved);
    }}
    singleItem={{ dataPath: 'item', footer: (blocked) => <Space wrap>
      {block.actions.map((action, index) => <ViewActionButton {...props} key={index} action={action} disabled={blocked} />)}
    </Space> }} />;
}

/** Whether a table keeps readable columns (and its buttons in view) in this width. */
export function tableFits(width: number, columns: number, withActions: boolean): boolean {
  return width >= columns * 110 + (withActions ? 220 : 0);
}

const CARD_PAGE = 20;

/**
 * A plugin's rows (USER 12-14: not records). By default a list: each item is a line with its name, the one or two
 * facts that say what it is, and its main action; the other columns and actions are under "Details". A table is an
 * explicit comparison view on wide screens, for when the operator compares rows.
 */
function ViewTable(props: { block: PresentedTable; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }): ReactElement {
  const [search, setSearch] = useState('');
  const [compare, setCompare] = useState(false);
  const directory = props.block.directory;
  const assignments = new Map(directory?.rows.map(row => [row.id, row.units]));
  const photos = useDirectoryPhotos(directory, props.context.runtimeBindingId ?? '');
  const needle = search.trim().toLocaleLowerCase();
  const block = !needle ? props.block : { ...props.block, rows: props.block.rows.filter(row =>
    [row.id, ...Object.values(row.cells), ...(assignments.get(row.id) ?? []).flatMap(unit => [unit.id, unit.name])].some(value => String(value ?? '').toLocaleLowerCase().includes(needle))) };
  const phone = useIsPhone();
  const withActions = block.rows.some((row) => row.actions?.length);
  const buttons = (actions: ConsoleViewAction[]) => actions.map((action, index) =>
    <ViewActionButton key={index} action={action} endpoints={props.endpoints} context={props.context} onDone={props.onDone} size="small" />);
  const showSearch = Boolean(directory || props.block.rows.length > 8 || search);
  const empty = <Empty description={needle ? 'No matching results.' : block.emptyText ?? 'Nothing here yet.'} />;
  const canCompare = !directory && !phone && props.block.columns.length >= 3 && props.block.rows.length >= 2;
  const [titleColumn, ...rest] = block.columns;
  const summary = rest.slice(0, 2);
  const more = rest.slice(2);
  const fact = (column: { key: string; label: string }, value: ConsoleViewCell | undefined) =>
    typeof value === 'string' && value.trim() && value.length > 3 ? value : `${column.label} ${cellText(value)}`;
  return <div className="view-items-holder">
    {showSearch || canCompare ? <div className="view-items-tools">
      {showSearch ? <Input.Search allowClear aria-label={directory?.search ?? 'Search results'} placeholder={directory?.search ?? 'Search'}
        value={search} onChange={event => setSearch(event.target.value)} /> : null}
      {canCompare ? <Segmented size="small" aria-label="Show as" value={compare ? 'compare' : 'list'} onChange={value => setCompare(value === 'compare')}
        options={[{ value: 'list', label: 'List' }, { value: 'compare', label: 'Compare' }]} /> : null}
    </div> : null}
    {!block.rows.length ? empty : compare && canCompare ? <Table size="small" rowKey="id" pagination={block.rows.length > CARD_PAGE ? { pageSize: CARD_PAGE } : false} scroll={{ x: true }}
      locale={{ emptyText: empty }} dataSource={block.rows}
      columns={[
        ...block.columns.map((column) => ({ key: column.key, title: <span style={{ whiteSpace: 'nowrap' }}>{column.label}</span>, sorter: (a: typeof block.rows[number], b: typeof block.rows[number]) =>
          String(a.cells[column.key] ?? '').localeCompare(String(b.cells[column.key] ?? ''), undefined, { numeric: true }),
          render: (_: unknown, row: typeof block.rows[number]) => cellText(row.cells[column.key]) })),
        ...(withActions ? [{ key: '__actions', title: '', render: (_: unknown, row: typeof block.rows[number]) => <Space wrap>{buttons(row.actions ?? [])}</Space> }] : [])
      ]} />
    : <CollectionPreview key={needle} rows={block.rows} label="items" previewSize={12} pageSize={CARD_PAGE}>
      {rows => <ul className="view-items" data-pairs={(block.columns.length === 2 && !withActions) || undefined}>{rows.map((row) => {
        const [main, ...others] = row.actions ?? [];
        const hidden = more.filter(column => row.cells[column.key] !== null && row.cells[column.key] !== undefined && row.cells[column.key] !== '');
        const title = titleColumn ? cellText(row.cells[titleColumn.key]) : row.id;
        const units = assignments.get(row.id);
        const titleAction = directory && main && !main.fields?.length && main.tone !== 'danger' ? main : undefined;
        const line = <div className="view-item-line" data-directory={directory ? true : undefined}>
            <div className="view-item-copy">
              {titleAction ? <ViewActionButton {...props} action={titleAction} titleText={title} />
                : <span className="view-item-title">{title}</span>}
              {units?.length ? <DirectoryUnits units={units} photos={photos} /> : null}
              {summary.length ? <span className="view-item-facts">{summary.filter(column => (!units?.length || column !== summary[0]) && row.cells[column.key] !== null && row.cells[column.key] !== undefined && row.cells[column.key] !== '')
                .map(column => fact(column, row.cells[column.key])).join(' · ')}</span> : null}
            </div>
            {main ? <div className="view-item-action">{buttons([main])}</div> : null}
          </div>;
        return <li key={row.id} className="view-item">
          {hidden.length || others.length ? <ItemDetails title={title}
            label={others.length ? 'Details and actions' : 'Details'}
            details={<>
              {hidden.length ? <dl>{hidden.map(column => <div key={column.key}><dt>{column.label}</dt><dd>{cellText(row.cells[column.key])}</dd></div>)}</dl> : null}
              {others.length ? <Space wrap>{buttons(others)}</Space> : null}
            </>}>{line}</ItemDetails> : line}
        </li>;
      })}</ul>}
    </CollectionPreview>}
    {block.truncated ? <Typography.Text type="secondary">Only the first {block.rows.length} rows are shown.</Typography.Text> : null}
  </div>;
}

function ViewForm(props: { block: Extract<ConsoleViewBlock, { type: 'form' }>; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }): ReactElement {
  const [form] = Form.useForm();
  const initial = useMemo(() => Object.fromEntries(props.block.fields.map((field) => [field.key, field.value ?? (field.kind === 'switch' ? false : undefined)])), [props.block]);
  // Reloads after an unrelated action can return the same saved draft while the operator is typing.
  const source = JSON.stringify(initial);
  useEffect(() => { form.setFieldsValue(JSON.parse(source)); }, [form, source]);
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
  // Keep schema-provided labels in flow so long instructions can wrap.
  return <Form.Item className="view-form-field" layout="horizontal" name={field.key} label={field.label} {...(field.help ? { extra: field.help } : {})}
    valuePropName={field.kind === 'switch' ? 'checked' : 'value'} rules={[
      ...(field.required ? [{ required: true, message: `${field.label} is required.` }] : []),
      ...(field.kind === 'time' ? [{ pattern: TIME_24H, message: `${field.label}: use 24-hour HH:MM, for example 09:30 or 21:00.` }] : []),
      ...(field.kind === 'date' ? [{ pattern: /^\d{4}-\d{2}-\d{2}$/, message: `${field.label}: use a date like 2026-12-01.` }] : [])
    ]}>
    {field.kind === 'workflow'
      ? <WorkflowFieldInput catalog={field.catalog ? props.endpoints[field.catalog] : undefined} routing={field.routing} context={props.context} />
      : field.lookup ? <ViewLookupSelect field={field} endpoints={props.endpoints} context={props.context} /> : fieldInput(field)}
  </Form.Item>;
}

type LookupPage = { options: Array<{ value: string; label: string }>; next?: string | undefined };

function ViewLookupSelect({ field, endpoints, context, value, onChange }: { field: ConsoleViewField; endpoints: Record<string, string>;
  context: Record<string, string>; value?: string; onChange?: (value: string | undefined) => void }): ReactElement {
  const lookup = field.lookup!;
  const form = Form.useFormInstance();
  const answers = Form.useWatch((values: Record<string, unknown>) => Object.fromEntries(
    (lookup.dependsOn ?? []).flatMap(key => typeof values[key] === 'string' ? [[key, values[key]]] : [])), form);
  const dependency = JSON.stringify(answers ?? {});
  const previous = useRef(dependency);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [page, setPage] = useState<LookupPage>({ options: [] });
  const [activeQuery, setActiveQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (previous.current === dependency) return;
    previous.current = dependency;
    form.setFieldValue(field.key, undefined);
    setCursor(undefined);
  }, [dependency, field.key, form]);

  const query = JSON.stringify([dependency, search]);
  const template = endpoints[lookup.endpoint];
  const waitingForParent = (lookup.dependsOn ?? []).some(key => !answers?.[key]);
  const path = open && template && !waitingForParent ? withQueryParams(consoleViewActionUrl(template, context, lookup.params),
    { ...lookup.params, runtimeBindingId: context.runtimeBindingId, ...extensionQuery(context), q: search.trim(), answers: dependency, cursor }) : undefined;
  useEffect(() => {
    if (!path) {
      setBusy(false);
      return;
    }
    const controller = new AbortController();
    setBusy(true);
    setError('');
    const timer = window.setTimeout(() => {
      void api<LookupPage>(path, { signal: controller.signal }).then(result => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(result?.options) || result.options.some(option => typeof option?.value !== 'string' || typeof option?.label !== 'string')) {
          setError('The choices endpoint returned invalid options.');
          return;
        }
        setPage(prior => ({ ...result, options: cursor ?
          [...new Map([...prior.options, ...result.options].map(option => [option.value, option])).values()] : result.options }));
        setActiveQuery(query);
      }, reason => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    }, search && !cursor ? 250 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, query, search, cursor]);

  const options = activeQuery === query ? page.options : field.options ?? [];
  const more = activeQuery === query ? page.next : undefined;
  return <Select aria-label={field.label} showSearch filterOption={false} allowClear value={value ?? null}
    disabled={waitingForParent} loading={busy} options={options} onChange={next => onChange?.(next ?? undefined)}
    onOpenChange={setOpen} onSearch={next => { setSearch(next); setCursor(undefined); }}
    notFoundContent={error || (busy ? 'Loading…' : 'No choices')}
    popupRender={menu => <>{menu}{more && !error ? <Button type="link" loading={busy}
      onMouseDown={event => event.preventDefault()} onClick={() => setCursor(more)}>Load more</Button> : null}</>} />;
}

/** A `workflow` field: the host's workflow editor over the actions its catalog endpoint lists (Core API 0.3.49). */
function WorkflowFieldInput(props: { catalog: string | undefined; routing?: ConsoleWorkflowRouting | undefined; context: Record<string, string>;
  value?: WorkflowProgram | null; onChange?: (value: WorkflowProgram | null) => void }): ReactElement {
  const path = props.catalog ? withQueryParams(consoleViewActionUrl(props.catalog, props.context),
    { runtimeBindingId: props.context.runtimeBindingId, scopeId: props.context.scopeId }) : null;
  const catalog = useOptionalPageData<{ actions: WorkflowBuilderAction[] }>(path, 0, () => undefined);
  return <Space direction="vertical" className="full-width">
    {catalog.error ? <Alert type="warning" message={catalog.error} /> : null}
    <WorkflowProgramBuilder routing={props.routing} actions={catalog.data?.actions ?? []} value={props.value ?? undefined}
      onChange={(program) => props.onChange?.(program ?? null)} />
  </Space>;
}

function ViewActionButton(props: { titleText?: string | undefined; action: ConsoleViewAction; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void; size?: 'small' | undefined; disabled?: boolean | undefined }): ReactElement {
  const run = useViewAction(props);
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); try { await run(props.action); } finally { setBusy(false); } };
  if (props.action.fields?.length) return <ViewActionDialog {...props} fields={props.action.fields} />;
  const button = <Button {...(props.size ? { size: props.size } : {})} disabled={props.disabled} loading={busy}
    className={props.titleText ? 'view-directory-title' : undefined}
    type={props.titleText ? 'text' : props.action.tone === 'primary' ? 'primary' : 'default'}
    danger={props.action.tone === 'danger'} onClick={props.action.confirm ? undefined : () => void go()}>
    {props.titleText ?? props.action.label}
  </Button>;
  return props.action.confirm
    ? <Popconfirm title={props.action.confirm.title} {...(props.action.confirm.text ? { description: props.action.confirm.text } : {})} onConfirm={() => go()}>{button}</Popconfirm>
    : button;
}

/** A button whose action needs choices: they are made in a dialog that names what they apply to (Core API 0.3.55). */
function ViewActionDialog(props: { action: ConsoleViewAction; fields: ConsoleViewField[]; endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void; size?: 'small' | undefined; disabled?: boolean | undefined }): ReactElement {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm();
  const run = useViewAction(props);
  const { action } = props;
  const danger = action.tone === 'danger';
  const initial = Object.fromEntries(props.fields.map((field) => [field.key, field.value ?? (field.kind === 'switch' ? false : undefined)]));
  const submit = async (values: Record<string, unknown>) => {
    setBusy(true);
    try { if (await run(action, values)) setOpen(false); } finally { setBusy(false); }
  };
  return <>
    <Button {...(props.size ? { size: props.size } : {})} disabled={props.disabled} type={action.tone === 'primary' ? 'primary' : 'default'} danger={danger} onClick={() => setOpen(true)}>{action.label}</Button>
    <Modal open={open} title={action.confirm?.title ?? action.label} okText={action.label} okButtonProps={{ danger, loading: busy }} cancelButtonProps={{ disabled: busy }}
      destroyOnHidden onCancel={() => setOpen(false)} onOk={() => form.submit()}>
      {action.confirm?.text ? <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>{action.confirm.text}</Typography.Paragraph> : null}
      <Form form={form} layout="vertical" preserve={false} initialValues={initial} onFinish={(values: Record<string, unknown>) => void submit(values)}>
        {props.fields.map((field) => <ViewFormItem key={field.key} field={field} endpoints={props.endpoints} context={props.context} />)}
      </Form>
    </Modal>
  </>;
}

function postViewAction(props: Pick<ViewOperations, 'endpoints' | 'context'>, action: ConsoleViewAction, values: Record<string, unknown>) {
  const template = props.endpoints[action.endpoint];
  if (!template) throw new Error('This action is not one of the panel\'s endpoints.');
  const url = withQueryParams(consoleViewActionUrl(template, props.context, action.params), { runtimeBindingId: props.context.runtimeBindingId, ...(template.startsWith('/api/v1/plugins/') ? extensionQuery(props.context) : {}) });
  // The runtime binding travels in the body too: host actions (Core API 0.3.50) read it there.
  return api<unknown>(url, { method: 'POST', bodyJson: { ...(action.body ?? {}), ...values, runtimeBindingId: props.context.runtimeBindingId } });
}

function panelParams(values: Record<string, unknown>) {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (key !== 'scopeId' && key !== 'runtimeBindingId' && (typeof value === 'string' || typeof value === 'number')) params[key] = String(value);
  }
  return params;
}

function useViewAction(props: { endpoints: Record<string, string>; context: Record<string, string>; onDone: () => void }) {
  const { message } = App.useApp();
  const readPanel = useContext(ReadPanel);
  /** True when the action ran; failures are shown, not thrown. */
  return async (action: ConsoleViewAction, values: Record<string, unknown> = {}): Promise<boolean> => {
    try {
      if (action.endpoint === 'state') {
        readPanel(panelParams({ ...action.body, ...values }));
        return true;
      }
      const response = await postViewAction(props, action, values);
      const next = asRecord(response).panelState;
      if (next && typeof next === 'object' && !Array.isArray(next)) {
        readPanel(panelParams(asRecord(next)));
        return true;
      }
      const notice = consoleViewActionNotice(response);
      if (notice) message.open({ type: notice.tone, content: notice.text, duration: 8 });
      else message.success(`${action.label}: done.`);
      props.onDone();
      return true;
    } catch (error) {
      message.error(errorMessage(error));
      return false;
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
    case 'time': return <Input type="time" step={60} aria-label={field.label} style={{ maxWidth: 140 }} />;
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


