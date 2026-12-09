import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Alert, App, Button, Card, Collapse, Empty, Input, InputNumber, Popconfirm, Select, Space, Switch, Typography } from 'antd';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import {
  parseStructuredListLayout,
  structuredPrune,
  structuredGet,
  structuredSet,
  structuredTemplate,
  type StructuredField,
  type StructuredItem,
  type StructuredListLayout,
  type StructuredOption
} from '../../../../../../packages/plugin-sdk/src/structured-list';
import { preserveLocalizedTextTree } from '../../../../../../packages/plugin-sdk/src/configured-text';
import { api, errorMessage, withQueryParams } from '../api/client';
import { useOptionalPageData } from '../app/hooks';
import { useOperatorDraftActivity } from '../app/editActivity';
import { AsyncBoundary } from '../components/AsyncState';
import { resolveSourceTextTree } from '../components/ConfiguredTextContext';
import { BuilderTokenTemplateInput } from '../components/GuidedBuilder';
import { StringListInput } from '../components/SchemaForm';
import { asArray, asRecord, stringValue, type JsonRecord } from '../components/value';
import { GenericConsoleView } from './GenericConsoleView';
import { parseTextCapabilities, textPathKey } from './GenericConfiguredMessagesBuilder';
import type { TextEditorCapabilities } from './ConfiguredMessagesBuilder';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

/**
 * generic.structured-list.v1 (Core API 0.3.52): edits a plugin configuration value that is a list of objects with a
 * layout the plugin serves from its `layout` endpoint (structured-list.v1). Token pickers of template fields come from
 * the optional `capabilities` endpoint (as generic.configured-messages.v1); `permission` fields use the host's
 * permission editor for the plugin's own action; a section `panel` embeds the plugin's console view for a saved item.
 * The whole list saves through the ordinary configuration save, which validates it against the plugin's schema.
 * 12-09: edits save on their own, as every console setting does. Only new entries wait for Save, because their IDs
 * are fixed once saved. A draft that could not save yet survives leaving the page.
 */

type Item = Record<string, unknown>;
type Path = Array<string | number>;
export type PermissionRenderer = (props: { pluginId: string; action: string; savedAction: string; label: string; itemKey: string;
  context: JsonRecord; refreshKey: number; onAuthLost: () => void; onBeforeApply: () => Promise<boolean>;
  memberAccess?: boolean | undefined; onMemberAccessChange?: ((enabled: boolean) => Promise<void>) | undefined }) => ReactElement;

let permissionRenderer: PermissionRenderer | undefined;
/** The builder host registers its permission editor here (it owns the permission inventory components). */
export function registerStructuredPermissionRenderer(renderer: PermissionRenderer): void { permissionRenderer = renderer; }

const endpointUrl = (template: string | undefined, context: JsonRecord, extra: Record<string, string> = {}) => {
  if (!template) return null;
  const values: Record<string, string> = { scopeId: stringValue(context.scopeId), ...extra };
  const url = template.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (match, name: string) => Object.hasOwn(values, name) ? encodeURIComponent(values[name]!) : match);
  return /:[A-Za-z]/.test(url.replace(/^[a-z]+:\/\//i, '')) ? null : withQueryParams(url, { runtimeBindingId: stringValue(context.runtimeBindingId) });
};

export function controlConfigPath(props: OperatorControlBuilderProps): string {
  const storage = asRecord((props.control.descriptor as unknown as JsonRecord).storage);
  return stringValue(storage.path, stringValue((props.control.descriptor as unknown as JsonRecord).path));
}
export function controlPluginId(props: OperatorControlBuilderProps): string {
  return stringValue(asRecord((props.control.descriptor as unknown as JsonRecord).storage).pluginId);
}

/** Where the plugin has a Permissions page, a list item's permission is managed there and only linked from the item. */
export const hasPermissionsPage = (props: OperatorControlBuilderProps): boolean =>
  props.controls.some((control) => control.descriptor.ui.builderId === 'generic.operation-permissions.v1');

export function useStructuredListLayout(props: OperatorControlBuilderProps): StructuredListLayout | undefined {
  const state = useOptionalPageData<unknown>(endpointUrl(props.control.descriptor.ui.builderEndpoints?.layout, props.context), props.refreshKey, props.onAuthLost);
  const parsed = state.data ? parseStructuredListLayout(state.data, Object.keys(props.control.descriptor.ui.builderEndpoints ?? {})) : undefined;
  return parsed?.ok ? parsed.layout : undefined;
}

export interface ListPermission { action: string; title: string; description: string; members: Array<{ id: string; label: string; path: string; allowed: boolean }>; }

/** One entry per permission: items that share an action share its entry. */
export function listPermissions(layout: StructuredListLayout, items: Item[]): ListPermission[] {
  const rows = new Map<string, ListPermission & { names: string[]; field: string }>();
  for (const field of layout.sections.flatMap((section) => section.fields)) {
    if (field.kind !== 'permission' || !field.action) continue;
    for (const item of items) {
      const action = structuredTemplate(field.action, item);
      if (!action) continue;
      const id = String(structuredGet(item, layout.item.idPath) ?? '');
      const label = String(structuredGet(item, layout.item.labelPath) || id);
      const row = rows.get(action) ?? { action, title: '', description: field.help ?? '', members: [], names: [], field: field.label };
      row.names.push(label);
      if (field.memberAccessPath) row.members.push({ id, label, path: field.memberAccessPath, allowed: structuredGet(item, field.memberAccessPath) === true });
      rows.set(action, row);
    }
  }
  return [...rows.values()].map(({ names, field, ...row }) => ({ ...row, title: `${names.join(', ')} · ${field}` }));
}

/** Keep unsaved edits when the saved list changes elsewhere: untouched fields take the new value. */
export function rebaseItems(draft: Item[], before: Item[], after: Item[], idPath: string): Item[] {
  const id = (item: Item) => String(structuredGet(item, idPath) ?? '');
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const kept = draft.flatMap((item) => {
    const old = before.find((row) => id(row) === id(item));
    const next = after.find((row) => id(row) === id(item));
    if (!old) return [item];
    if (!next) return same(item, old) ? [] : [item];
    const merged: Item = { ...next };
    for (const key of new Set([...Object.keys(item), ...Object.keys(old)])) {
      if (same(item[key], old[key])) continue;
      if (key in item) merged[key] = item[key]; else delete merged[key];
    }
    return [merged];
  });
  return [...kept, ...after.filter((row) => !before.some((old) => id(old) === id(row)) && !draft.some((item) => id(item) === id(row)))];
}

/** Drafts that have not saved yet outlive the editor, so leaving the page and coming back keeps them. */
const keptDrafts = new Map<string, { draft: Item[]; saved: Item[] }>();

export function keptListDraft(key: string, saved: Item[], idPath: string): Item[] {
  const kept = keptDrafts.get(key);
  return kept ? rebaseItems(kept.draft, kept.saved, saved, idPath) : saved;
}

export function keepListDraft(key: string, draft: Item[], saved: Item[]): void {
  if (JSON.stringify(draft) === JSON.stringify(saved)) keptDrafts.delete(key);
  else keptDrafts.set(key, { draft, saved });
}

/** New entries in the draft: a new item, or a new row in one of its lists. Their IDs are fixed once saved, so they wait for Save. */
export function unsavedEntries(draft: Item[], saved: Item[], item: Pick<StructuredItem, 'idPath' | 'fields'>): number {
  const id = (row: Item) => String(structuredGet(row, item.idPath) ?? '');
  return draft.reduce((count, row) => {
    const before = saved.find((old) => id(old) === id(row));
    if (!before) return count + 1;
    return count + item.fields.reduce((nested, field) => field.kind === 'list' && field.item
      ? nested + unsavedEntries(asArray(structuredGet(row, field.path)).map(asRecord) as Item[],
        asArray(structuredGet(before, field.path)).map(asRecord) as Item[], field.item)
      : nested, 0);
  }, 0);
}

const AUTOSAVE_DELAY_MS = 800;

export function StructuredListEditor(props: OperatorControlBuilderProps): ReactElement {
  const endpoints = props.control.descriptor.ui.builderEndpoints ?? {};
  const layoutState = useOptionalPageData<unknown>(endpointUrl(endpoints.layout, props.context), props.refreshKey, props.onAuthLost);
  const capabilitiesState = useOptionalPageData<unknown>(endpointUrl(endpoints.capabilities, props.context), props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={layoutState}>{(raw) => {
    const parsed = parseStructuredListLayout(raw, Object.keys(endpoints));
    if (!parsed.ok) return <Alert type="error" showIcon message="This editor sent a layout the console cannot show" description={parsed.reason} />;
    const capabilities = capabilitiesState.data ? parseTextCapabilities(capabilitiesState.data) : undefined;
    return <StructuredListBody {...props} layout={parsed.layout} endpoints={endpoints}
      capabilities={new Map((capabilities?.texts ?? []).map((text) => [textPathKey(text.path), text]))} />;
  }}</AsyncBoundary>;
}

function uniqueId(items: Item[], idPath: string, base: string): string {
  const taken = new Set(items.map((item) => String(structuredGet(item, idPath) ?? '')));
  let n = items.length + 1;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function StructuredListBody(props: OperatorControlBuilderProps & { layout: StructuredListLayout; endpoints: Record<string, string>;
  capabilities: Map<string, TextEditorCapabilities & { path: Path }> }): ReactElement {
  const { message } = App.useApp();
  const configPath = controlConfigPath(props);
  const idPath = props.layout.item.idPath;
  const draftKey = `${stringValue(props.context.runtimeBindingId)}:${stringValue(props.context.scopeId)}:${props.control.descriptor.id}`;
  const source = useMemo(() => asArray(asRecord(resolveSourceTextTree(props.config))[configPath]).map(asRecord) as Item[], [props.config, configPath]);
  const [draft, setDraft] = useState<Item[]>(() => keptListDraft(draftKey, source, idPath));
  const [selected, setSelected] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const savedIds = useMemo(() => new Set(source.map((item) => String(structuredGet(item, idPath) ?? ''))), [source, idPath]);
  const allFields = props.layout.sections.flatMap((section) => section.fields);
  const baseline = useRef(source);
  // The draft this editor last sent: after its own save, edits made while saving stay and the rest takes the saved value.
  const sent = useRef<Item[] | undefined>(undefined);
  useEffect(() => {
    const before = sent.current ?? baseline.current;
    baseline.current = source;
    sent.current = undefined;
    const next = rebaseItems(draft, before, source, idPath);
    setDraft(next); setSelected((current) => Math.min(current, Math.max(0, next.length - 1)));
  }, [source]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(source);
  const newEntries = unsavedEntries(draft, source, { idPath, fields: allFields });
  const item = draft[selected];
  const itemId = item ? String(structuredGet(item, idPath) ?? '') : '';
  const save = async (edited = draft, explicit = false): Promise<boolean> => {
    const next = edited.map((row) => structuredPrune(row, allFields));
    setSaving(true); sent.current = edited;
    try {
      await props.onConfigSaved(asRecord(preserveLocalizedTextTree({ ...props.config, [configPath]: next }, props.config)),
        explicit ? `${props.layout.item.noun} saved.` : '', { reloadControls: false, changedConfigPaths: [configPath] });
      setError(''); return true;
    } catch (reason) { sent.current = undefined; setError(errorMessage(reason)); return false; }
    finally { setSaving(false); }
  };
  // Field edits save on their own once typing pauses; new entries and refused drafts wait for the operator.
  useEffect(() => {
    if (!dirty || saving || error || newEntries) return;
    const timer = window.setTimeout(() => void save(), AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [draft, dirty, saving, error, newEntries]);
  useEffect(() => keepListDraft(draftKey, draft, source), [draftKey, draft, source]);
  useOperatorDraftActivity({ dirty, saving });
  // Leaving the page while an edit waits for its save still saves it.
  const pending = useRef({ ready: false, save });
  pending.current = { ready: dirty && !saving && !error && !newEntries, save };
  useEffect(() => () => { if (pending.current.ready) void pending.current.save(); }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const edit = (change: (current: Item[]) => Item[]) => { setError(''); setDraft(change); };
  const update = (next: Item) => edit((current) => current.map((row, index) => index === selected ? next : row));
  const add = () => {
    const id = uniqueId(draft, idPath, props.layout.item.noun.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    const row = structuredSet(structuredClone(props.layout.item.newItem) as Item, idPath, id);
    edit((current) => [...current, row]); setSelected(draft.length);
  };
  const remove = () => {
    if (draft.length <= (props.layout.item.minItems ?? 0)) { message.error(`Keep at least ${props.layout.item.minItems} ${props.layout.item.noun.toLowerCase()}.`); return; }
    const next = draft.filter((_row, index) => index !== selected);
    edit(() => next); setSelected(Math.max(0, selected - 1));
  };
  const textPrefix: Path = [configPath, selected];
  // The bar sits beside the list, not inside it, so it can stay at the bottom of the screen while the list scrolls.
  return <div className="structured-list-frame"><Space direction="vertical" size="middle" className="full-width structured-list-editor">
    <Space wrap>
      <Select aria-label={props.layout.item.noun} style={{ minWidth: 280 }} {...(draft.length ? { value: selected } : {})} placeholder={`No ${props.layout.item.noun.toLowerCase()}`}
        options={draft.map((row, index) => ({ value: index, label: `${String(structuredGet(row, props.layout.item.labelPath) || structuredGet(row, props.layout.item.idPath) || `${props.layout.item.noun} ${index + 1}`)}${savedIds.has(String(structuredGet(row, props.layout.item.idPath) ?? '')) ? '' : ' (new)'}` }))}
        onChange={(value: number) => setSelected(value)} />
      <Button icon={<Plus size={15} />} onClick={add}>Add {props.layout.item.noun.toLowerCase()}</Button>
      {item ? <Popconfirm title={`Remove this ${props.layout.item.noun.toLowerCase()}?`} description="Its settings are removed with it." onConfirm={remove}>
        <Button danger icon={<Trash2 size={15} />}>Remove</Button></Popconfirm> : null}
    </Space>
    {!item ? <Empty description={`No ${props.layout.item.noun.toLowerCase()} yet.`} /> : <Collapse className="structured-list-sections"
      defaultActiveKey={props.layout.sections.flatMap((section, sectionIndex) => section.collapsed ? [] : [String(sectionIndex)])}
      items={props.layout.sections.map((section, sectionIndex) => ({ key: String(sectionIndex), label: section.title, children:
        <Space direction="vertical" size="middle" className="full-width">
          {section.help ? <Typography.Text type="secondary">{section.help}</Typography.Text> : null}
          <FieldGroup fields={section.fields} value={item} saved={savedIds.has(itemId)} root={item}
            onChange={update} textPath={[...textPrefix]} parentIds={[itemId]} capabilities={props.capabilities} endpoints={props.endpoints}
            builder={props} savedItem={source.find((row) => String(structuredGet(row, props.layout.item.idPath) ?? '') === itemId)} onBeforeApply={() => dirty ? save() : Promise.resolve(true)} />
          {section.panel && savedIds.has(itemId) ? <SectionPanel {...props} panel={section.panel} item={item} /> : null}
          {section.panel && !savedIds.has(itemId) ? <Typography.Text type="secondary">Save this {props.layout.item.noun.toLowerCase()} first.</Typography.Text> : null}
        </Space> }))} />}
  </Space>
    {dirty || saving || error ? <div className="structured-list-savebar">
      {error ? <Alert type="error" showIcon message="Not saved. Your changes are kept." description={error} /> : null}
      <Space wrap>
        {saving || newEntries || !error ? <Typography.Text role="status">{saving ? 'Saving…' : newEntries === 1
          ? 'A new entry is not saved yet. Check its ID first: it cannot change once saved.'
          : newEntries ? `${newEntries} new entries are not saved yet. Check their IDs first: they cannot change once saved.`
          : 'Unsaved changes, saving…'}</Typography.Text> : null}
        {newEntries || error ? <Button type="primary" loading={saving} onClick={() => void save(draft, true)}>{error ? 'Try again' : 'Save'}</Button> : null}
        {dirty ? <Button disabled={saving} onClick={() => edit(() => source)}>Discard changes</Button> : null}
      </Space>
    </div> : null}
  </div>;
}

function SectionPanel(props: OperatorControlBuilderProps & { panel: NonNullable<StructuredListLayout['sections'][number]['panel']>; endpoints: Record<string, string>; item: Item }): ReactElement {
  const params = Object.fromEntries(Object.entries(props.panel.params ?? {}).map(([key, template]) => [key, structuredTemplate(template, props.item) ?? '']));
  const template = props.endpoints[props.panel.endpoint] ?? '';
  const state = template.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (match, name: string) => Object.hasOwn(params, name) ? encodeURIComponent(params[name]!) : match);
  // The embedded view acts only through the control's own endpoints, as any console view.
  const control = { ...props.control, descriptor: { ...props.control.descriptor, ui: { ...props.control.descriptor.ui, builderEndpoints: { ...props.endpoints, state } } } };
  return <GenericConsoleView {...props} control={control} />;
}

interface FieldProps {
  field: StructuredField; value: Item; root: Item; saved: boolean; onChange: (next: Item) => void; textPath: Path; parentIds: string[];
  capabilities: Map<string, TextEditorCapabilities & { path: Path }>; endpoints: Record<string, string>; builder: OperatorControlBuilderProps;
  savedItem?: Item | undefined; onBeforeApply: () => Promise<boolean>;
}

/** Everyday fields first; the ones marked `advanced` (and visible now) wait in one closed group. */
export function splitAdvanced(fields: readonly StructuredField[], item: Item): { everyday: StructuredField[]; advanced: StructuredField[] } {
  return { everyday: fields.filter((field) => !field.advanced), advanced: fields.filter((field) => field.advanced && fieldVisible(field, item)) };
}

function FieldGroup({ fields, ...props }: Omit<FieldProps, 'field'> & { fields: StructuredField[] }): ReactElement {
  const { everyday, advanced } = splitAdvanced(fields, props.value);
  const editor = (field: StructuredField) => <FieldEditor key={field.path} {...props} field={field} />;
  return <>
    {everyday.map(editor)}
    {advanced.length ? <Collapse size="small" ghost items={[{ key: 'advanced', label: 'Advanced',
      children: <Space direction="vertical" size="middle" className="full-width">{advanced.map(editor)}</Space> }]} /> : null}
  </>;
}

function optionsFor(field: StructuredField, item: Item): StructuredOption[] {
  if (field.options) return field.options;
  if (!field.optionsFrom) return [];
  return asArray(structuredGet(item, field.optionsFrom.list)).map(asRecord).map((row) => {
    const value = String(structuredGet(row, field.optionsFrom!.value) ?? '');
    return { value, label: String(structuredGet(row, field.optionsFrom!.label ?? field.optionsFrom!.value) || value) };
  }).filter((option) => option.value);
}

export function fieldVisible(field: StructuredField, item: Item): boolean {
  if (!field.visibleWhen) return true;
  const current = structuredGet(item, field.visibleWhen.path);
  return field.visibleWhen.values.some((value) => value === current || String(value) === String(current ?? ''));
}

function FieldEditor(props: FieldProps): ReactElement | null {
  const { field, value } = props;
  if (!fieldVisible(field, value)) return null;
  const current = structuredGet(value, field.path);
  const set = (next: unknown) => props.onChange(structuredSet(value, field.path, next));
  const label = <Typography.Text strong>{field.label}</Typography.Text>;
  const help = field.help ? <Typography.Text type="secondary">{field.help}</Typography.Text> : null;
  const fixed = Boolean(field.fixedOnceSaved && props.saved);
  if (field.kind === 'list' && field.item) return <ListEditor {...props} item={field.item} />;
  if (field.kind === 'template') {
    const textPath: Path = [...props.textPath, ...field.path.split('.'), '$text'];
    const caps = props.capabilities.get(textPathKey(textPath));
    return <BuilderTokenTemplateInput label={field.label} value={stringValue(current)} variables={caps?.variables ?? []} multiline
      templateDialect={caps?.dialect ?? 'conditional-values-v2'} {...(caps?.mentions ? { mentions: caps.mentions } : {})}
      {...(caps?.activation ? { templateActivation: caps.activation } : {})} {...(caps?.maxLength ? { maxLength: caps.maxLength } : {})}
      {...(caps?.surface ? { surface: caps.surface } : {})} {...(caps?.integrationSets ? { integrationSets: caps.integrationSets } : {})}
      onChange={(text: string) => set(text)} onCommit={(text: string) => set(text)} />;
  }
  if (field.kind === 'permission' && field.action) {
    const action = structuredTemplate(field.action, value);
    const savedAction = props.savedItem ? structuredTemplate(field.action, props.savedItem) : undefined;
    if (!permissionRenderer) return null;
    // Only while its action is being changed does the grant editor stay here: it moves the grants along.
    if (props.value === props.root && hasPermissionsPage(props.builder) && action === savedAction && action) return <PermissionsLink label={field.label} />;
    return <Space direction="vertical" className="full-width">{label}{help}
      {action && props.saved && savedAction ? permissionRenderer({ pluginId: controlPluginId(props.builder), action, savedAction, label: field.label,
        itemKey: props.parentIds.join('/'), context: props.builder.context, refreshKey: props.builder.refreshKey, onAuthLost: props.builder.onAuthLost,
        onBeforeApply: props.onBeforeApply,
        ...(field.memberAccessPath ? { memberAccess: structuredGet(value, field.memberAccessPath) === true,
          onMemberAccessChange: async (enabled: boolean) => { set(enabled); } } : {}) })
        : <Typography.Text type="secondary">Save first to manage who has {action ?? 'this permission'}.</Typography.Text>}
    </Space>;
  }
  let input: ReactElement;
  switch (field.kind) {
    case 'textarea': input = <Input.TextArea aria-label={field.label} autoSize={{ minRows: 2, maxRows: 10 }} value={stringValue(current)} disabled={fixed}
      {...(field.placeholder ? { placeholder: field.placeholder } : {})} onChange={(event) => set(event.target.value)} />; break;
    case 'number': input = <InputNumber aria-label={field.label} value={typeof current === 'number' ? current : null} disabled={fixed}
      {...(field.min !== undefined ? { min: field.min } : {})} {...(field.max !== undefined ? { max: field.max } : {})} {...(field.unit ? { addonAfter: field.unit } : {})}
      onChange={(next) => set(next ?? null)} />; break;
    case 'switch': input = <Switch aria-label={field.label} checked={current === true} disabled={fixed} onChange={(next) => set(next)} />; break;
    case 'select': input = <Select aria-label={field.label} style={{ minWidth: 240 }} {...(current === undefined || current === null || current === '' ? {} : { value: String(current) })}
      allowClear placeholder={field.placeholder ?? 'Select'} disabled={fixed} options={optionsFor(field, props.root)} onChange={(next?: string) => set(next ?? '')} />; break;
    case 'multiselect': input = <StringListInput mode="multiple" value={asArray(current).map(String)} disabled={fixed} options={optionsFor(field, props.root)}
      onChange={(next) => set(next)} onCommit={(next) => set(next)} />; break;
    case 'string-list': input = <StringListInput value={asArray(current).map(String)} disabled={fixed} placeholder={field.placeholder}
      onChange={(next) => set(next)} onCommit={(next) => set(next)} />; break;
    case 'time': input = <Input aria-label={field.label} inputMode="numeric" placeholder="HH:MM" maxLength={5} style={{ maxWidth: 140 }} value={stringValue(current)}
      disabled={fixed} onChange={(event) => set(event.target.value)} />; break;
    default: input = <Input aria-label={field.label} value={current === undefined || current === null ? '' : String(current)} disabled={fixed}
      {...(field.placeholder ? { placeholder: field.placeholder } : {})} onChange={(event) => set(event.target.value)} />;
  }
  return <Space direction="vertical" size={4} className="full-width">
    {label}{input}{help}
    {fixed && field.rename ? <RenameValue {...props} from={String(current ?? '')} /> : null}
  </Space>;
}

function PermissionsLink({ label }: { label: string }): ReactElement {
  const [params] = useSearchParams();
  const next = new URLSearchParams(params); next.set('section', 'Permissions'); next.delete('text');
  return <Typography.Text><Typography.Text strong>{label}: </Typography.Text><Link to={`?${next}`}>set in Permissions</Link></Typography.Text>;
}

function RenameValue(props: FieldProps & { from: string }): ReactElement {
  const { message } = App.useApp();
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const url = endpointUrl(props.endpoints[props.field.rename!], props.builder.context);
  const run = async () => {
    if (!url || !to.trim() || to.trim() === props.from) return;
    setBusy(true);
    try {
      // ids: the saved item ids from the outer list inwards (e.g. [profileId] for a question key); from/to: the value.
      await api(url, { method: 'POST', bodyJson: { ids: props.parentIds.slice(0, -1).length ? props.parentIds.slice(0, -1) : props.parentIds,
        from: props.from, to: to.trim(), runtimeBindingId: stringValue(props.builder.context.runtimeBindingId) } });
      message.success(`${props.field.label} renamed.`); setTo(''); props.builder.onChanged();
    } catch (reason) { message.error(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  return <Space wrap><Input aria-label={`New ${props.field.label}`} placeholder={`Rename ${props.from} to…`} value={to} onChange={(event) => setTo(event.target.value)} style={{ maxWidth: 240 }} />
    <Popconfirm title={`Rename ${props.from} to ${to.trim()}?`} description="Saved events and templates that use it are updated." onConfirm={() => void run()} disabled={!to.trim()}>
      <Button loading={busy} disabled={!to.trim() || to.trim() === props.from}>Rename</Button></Popconfirm></Space>;
}

function ListEditor(props: FieldProps & { item: StructuredItem }): ReactElement {
  const rows = asArray(structuredGet(props.value, props.field.path)).map(asRecord) as Item[];
  const savedRows = asArray(props.savedItem ? structuredGet(props.savedItem, props.field.path) : []).map(asRecord) as Item[];
  const savedIds = new Set(savedRows.map((row) => String(structuredGet(row, props.item.idPath) ?? '')));
  const set = (next: Item[]) => props.onChange(structuredSet(props.value, props.field.path, next));
  const move = (index: number, delta: number) => {
    const next = [...rows]; const [row] = next.splice(index, 1); next.splice(index + delta, 0, row!); set(next);
  };
  return <Space direction="vertical" size="small" className="full-width">
    <Typography.Text strong>{props.field.label}</Typography.Text>
    {props.field.help ? <Typography.Text type="secondary">{props.field.help}</Typography.Text> : null}
    {rows.map((row, index) => {
      const rowId = String(structuredGet(row, props.item.idPath) ?? '');
      return <Card key={`${index}:${rowId}`} size="small" title={String(structuredGet(row, props.item.labelPath) || rowId || `${props.item.noun} ${index + 1}`)}
        extra={<Space>
          {props.item.orderable ? <><Button size="small" aria-label="Move up" icon={<ArrowUp size={14} />} disabled={index === 0} onClick={() => move(index, -1)} />
            <Button size="small" aria-label="Move down" icon={<ArrowDown size={14} />} disabled={index === rows.length - 1} onClick={() => move(index, 1)} /></> : null}
          <Popconfirm title={`Remove this ${props.item.noun.toLowerCase()}?`} disabled={rows.length <= (props.item.minItems ?? 0)}
            onConfirm={() => set(rows.filter((_row, candidate) => candidate !== index))}>
            <Button size="small" danger aria-label={`Remove ${props.item.noun}`} icon={<Trash2 size={14} />} disabled={rows.length <= (props.item.minItems ?? 0)} />
          </Popconfirm></Space>}>
        <Space direction="vertical" size="middle" className="full-width">
          <FieldGroup {...props} fields={props.item.fields} value={row} saved={savedIds.has(rowId)}
            savedItem={savedRows.find((saved) => String(structuredGet(saved, props.item.idPath) ?? '') === rowId)}
            textPath={[...props.textPath, ...props.field.path.split('.'), index]} parentIds={[...props.parentIds, rowId]}
            onChange={(next) => set(rows.map((candidate, candidateIndex) => candidateIndex === index ? next : candidate))} />
        </Space>
      </Card>;
    })}
    <Button icon={<Plus size={15} />} onClick={() => set([...rows, structuredSet(structuredClone(props.item.newItem) as Item, props.item.idPath,
      uniqueId(rows, props.item.idPath, props.item.noun.toLowerCase().replace(/[^a-z0-9]+/g, '')))])}>Add {props.item.noun.toLowerCase()}</Button>
  </Space>;
}
