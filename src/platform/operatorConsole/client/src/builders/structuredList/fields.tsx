import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { App, Button, Card, Checkbox, Drawer, Collapse, ConfigProvider, Input, InputNumber, Popconfirm, Select, Space, Switch, Tag, Typography } from 'antd';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import {
  structuredGet, structuredSet, structuredTemplate, type StructuredField, type StructuredFieldGroup, type StructuredItem
} from '../../../../../../../packages/plugin-sdk/src/structured-list';
import { parseTemplatePredicate, serializeTemplatePredicate, templatePredicateTokens, type TemplatePredicate } from '../../../../../../../packages/plugin-sdk/src/templates';
import { api, errorMessage } from '../../api/client';
import { queueControlMutation } from '../../api/controlMutations';
import { BuilderTokenTemplateInput } from '../../components/GuidedBuilder';
import { StringListInput } from '../../components/SchemaForm';
import { TemplatePredicateInput, defaultTemplatePredicate } from '../../components/TemplatePredicateInput';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import type { OperatorControlBuilderProps } from '../operatorControlBuilderRegistry';
import type { ControlValueResponse } from '../../types';
import {
  capabilityKey, fieldVisible, followIdFrom, newRow, optionsFor, rowRoleEligible, rowRoleHeld, setRowRole, splitAdvanced, summaryBadges, variableAnswers, variableChoices,
  type Capabilities, type CapabilityVariable, type DraftIssue, type Item, type Path
} from './model';
import { useRowKeys } from '../../components/rowKeys';
import { endpointUrl } from './endpoints';

export type PermissionRenderer = (props: { pluginId: string; action: string; savedAction: string; label: string; itemKey: string;
  context: JsonRecord; refreshKey: number; onAuthLost: () => void; onBeforeApply: () => Promise<boolean>;
  memberAccess?: boolean | undefined; onMemberAccessChange?: ((enabled: boolean) => Promise<void>) | undefined }) => ReactElement;

let permissionRenderer: PermissionRenderer | undefined;
/** The builder host registers its permission editor here (it owns the permission inventory components). */
export function registerStructuredPermissionRenderer(renderer: PermissionRenderer): void { permissionRenderer = renderer; }

export function controlPluginId(props: OperatorControlBuilderProps): string {
  return stringValue(asRecord((props.control.descriptor as unknown as JsonRecord).storage).pluginId);
}

/** Where the plugin has a Permissions page, a list item's permission is managed there and only linked from the item. */
export const hasPermissionsPage = (props: OperatorControlBuilderProps): boolean =>
  props.controls.some((control) => control.descriptor.ui.builderId === 'generic.operation-permissions.v1');

/** A request to remove a row that may be used elsewhere: the editor looks for its uses first (safe delete). */
export interface RemoveRowRequest {
  /** The row's list path from the item ([...dot parts, ...]); `index` is the row. */
  listPath: Path; index: number; row: Item; item: StructuredItem;
  parentRow?: Item | undefined; parentItem?: StructuredItem | undefined;
  /** The value selects of that list hold for this row (optionsFrom.value), when the list is the item's own. */
  listName?: string | undefined;
}

export interface StructuredEditorContextValue {
  builder: OperatorControlBuilderProps;
  endpoints: Record<string, string>;
  capabilities: Capabilities;
  loadingFields?: boolean;
  pendingAnswers?: CapabilityVariable[];
  pendingFields?: Capabilities;
  /**
   * 12-11: while a refresh is pending, the last data of fields the current answer has nothing for. A field drawn from it
   * keeps its place and size but is disabled: nothing can be chosen from held data.
   */
  heldFields?: Capabilities;
  retryFields?: () => void;
  /** After a server-side action changes a saved item, replace its local draft on the next config refresh. */
  acceptExternalItemChange?(itemId: string): void;
  revealField?(key: string): void;
  /** Issues by capabilityKey(dataPath). */
  issues: Map<string, DraftIssue[]>;
  /** The field to reveal (Go to): its capabilityKey, and a counter so the same field can be revealed again. */
  focus?: { key: string; nonce: number } | undefined;
  removeRow(request: RemoveRowRequest, remove: () => void): void;
  describeCondition(source: string, variables?: readonly CapabilityVariable[]): string | undefined;
  /**
   * Core API 0.3.80 `shared` fields: their values (a root-shaped object), the item noun, which control saves a path (none:
   * shown, not editable) and a setter.
   */
  shared?: { values: Item; noun: string; owner(path: string): string | undefined; set(path: string, value: unknown): void } | undefined;
}

export const StructuredEditorContext = createContext<StructuredEditorContextValue | undefined>(undefined);
const useEditor = () => useContext(StructuredEditorContext)!;

export interface FieldProps {
  field: StructuredField; value: Item; root: Item; saved: boolean; onChange: (next: Item) => void;
  /** The owner's data path from the configuration root: [configPath, itemIndex, ...]. */
  textPath: Path; parentIds: string[];
  savedItem?: Item | undefined; onBeforeApply: () => Promise<boolean>;
  /** The list item describing `value` when it is a row, and that row's parent (for a choice: its question). */
  ownerItem?: StructuredItem | undefined; parentRow?: Item | undefined; parentItem?: StructuredItem | undefined;
  roleBindings?: { fields: StructuredField[]; update(next: Item): void } | undefined;
}

function visibleRowField(field: StructuredField, props: Pick<FieldProps, 'roleBindings' | 'value' | 'root'>): boolean {
  const role = props.roleBindings?.fields.find(f => f.rowRole?.flagPath === field.path);
  return fieldVisible(field, props.value) && (!role || (fieldVisible(role, props.root) && rowRoleEligible(role, props.value)));
}

/** Unlisted fields keep their ordinary positions. Each group occupies one slot in the declared group order. */
export function rowFieldSections(visible: StructuredField[], declared: StructuredFieldGroup[]) {
  type Section = { group?: StructuredFieldGroup; fields: StructuredField[] };
  const sections: Section[] = [];
  const owners = new Map<string, string>();
  const groups = declared.flatMap(group => {
    const fields = group.fieldPaths.flatMap(path => visible.filter(field => field.path === path));
    for (const field of fields) owners.set(field.path, group.id);
    return fields.length ? [{ group, fields }] : [];
  });
  const used = new Set<string>();
  for (const field of visible) {
    const owner = owners.get(field.path);
    if (owner) {
      if (!used.has(owner)) sections.push(groups[used.size]!);
      used.add(owner);
    } else {
      const last = sections.at(-1);
      if (last && !last.group) last.fields.push(field);
      else sections.push({ fields: [field] });
    }
  }
  return sections;
}

export function GroupedRowFields(props: Omit<FieldProps, 'field'> & { item: StructuredItem; firstGroupExtra?: ReactNode }): ReactElement {
  const { item, firstGroupExtra, ...fieldProps } = props;
  const editor = useEditor();
  const sections = rowFieldSections(item.fields.filter(f => visibleRowField(f, props)), item.fieldGroups ?? []);
  const firstGroup = sections.find(s => s.group)?.group;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const focusKey = editor.focus?.key;
  const target = focusKey && sections.find(({ fields }) => fields.some(field => {
    const key = capabilityKey([...props.textPath, ...field.path.split('.')]);
    return focusKey === key || focusKey.startsWith(key.slice(0, -1) + ',');
  }))?.group?.id;
  useEffect(() => { if (target) setExpanded(current => current[target] ? current : { ...current, [target]: true }); }, [target, editor.focus?.nonce]);
  return <div className="structured-inspector-fields">{sections.map(({ group, fields }) => {
    if (!group) return <FieldGroup key={'field:' + fields[0]!.path} {...fieldProps} fields={fields} />;
    const open = expanded[group.id] ?? !group.collapsed;
    return <Collapse key={'group:' + group.id} size="small" activeKey={open ? [group.id] : []}
      onChange={keys => setExpanded(current => ({ ...current, [group.id]: keys.includes(group.id) }))}
      items={[{ key: group.id, label: group.title, children: <div className="structured-inspector-fields">
        <FieldGroup {...fieldProps} fields={fields.map(field => ({ ...field, advanced: false }))} />
        {group === firstGroup ? firstGroupExtra : null}
      </div> }]} />;
  })}</div>;
}

/** Everyday fields first; the ones marked `advanced` (and visible now) wait in one closed group, opened for an issue. */
export function FieldGroup({ fields, ...props }: Omit<FieldProps, 'field'> & { fields: readonly StructuredField[] }): ReactElement {
  const editor = useEditor();
  const { everyday, advanced } = splitAdvanced(fields, props.value);
  const [open, setOpen] = useState<string[]>([]);
  const keys = advanced.map((field) => capabilityKey([...props.textPath, ...field.path.split('.')]));
  const wanted = keys.some((key) => editor.issues.has(key) || editor.focus?.key === key);
  useEffect(() => { if (wanted) setOpen(['advanced']); }, [wanted, editor.focus?.nonce]);
  const render = (field: StructuredField) => <FieldEditor key={field.path} {...props} field={field} />;
  return <>
    {everyday.map(render)}
    {advanced.length ? <Collapse size="small" ghost activeKey={open} onChange={(next) => setOpen(next as string[])} items={[{ key: 'advanced', label: 'Advanced',
      children: <Space direction="vertical" size="middle" className="full-width">{advanced.map(render)}</Space> }]} /> : null}
  </>;
}

/** A field's own issues, under it; a translation's issue names its language. */
function FieldIssues({ issues }: { issues: DraftIssue[] | undefined }): ReactElement | null {
  if (!issues?.length) return null;
  const language = (locale: string) => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale; } catch { return locale; } };
  return <Space direction="vertical" size={2} className="structured-field-issues" role="alert">
    {issues.map((issue, index) => <Typography.Text key={index} type="danger">
      {issue.locale ? <Tag color="orange">{language(issue.locale)}</Tag> : null}{issue.message}</Typography.Text>)}
  </Space>;
}

/** Reveals the field when Go to names it: scroll it into view and focus its first input. */
function useReveal(key: string) {
  const editor = useEditor();
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (editor.focus?.key !== key) return;
    const frame = window.requestAnimationFrame(() => {
      element.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      element.current?.querySelector<HTMLElement>('[contenteditable="true"], textarea:not(:disabled), input:not(:disabled):not([readonly]), button:not(:disabled)')?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [editor.focus?.nonce, key]);
  return element;
}

const FOCUSABLE = '[contenteditable], textarea, input, button, [tabindex]:not([tabindex="-1"])';

/**
 * 12-11: a field disabled while its data refreshes gives focus back to the same control when it is enabled again (disabling
 * a focused control drops its focus). Focus the operator moved elsewhere in the meantime stays where it is.
 */
export function useHeldFocus(element: RefObject<HTMLElement | null>, held: boolean) {
  const focused = useRef<number | undefined>(undefined);
  const holding = useRef(held);
  holding.current = held;
  const wasHeld = useRef(held);
  useLayoutEffect(() => {
    if (wasHeld.current === held) return;
    wasHeld.current = held;
    const index = focused.current;
    const root = element.current;
    if (held || index === undefined || !root) return;
    const active = root.ownerDocument.activeElement;
    if (active && active !== root.ownerDocument.body && !root.contains(active)) { focused.current = undefined; return; }
    if (active && root.contains(active)) return;
    root.querySelectorAll<HTMLElement>(FOCUSABLE)[index]?.focus({ preventScroll: true });
  }, [held]);
  return {
    onFocusCapture: (event: FocusEvent<HTMLElement>) => {
      const index = element.current ? [...element.current.querySelectorAll(FOCUSABLE)].indexOf(event.target) : -1;
      focused.current = index >= 0 ? index : undefined;
    },
    // A blur to nowhere while held is the disabling itself: remember the control.
    onBlurCapture: (event: FocusEvent<HTMLElement>) => { if (!holding.current || event.relatedTarget) focused.current = undefined; }
  };
}

export function FieldEditor(props: FieldProps): ReactElement | null {
  const editor = useEditor();
  const { field } = props;
  // Core API 0.3.80: a shared field is read from and written to the configuration root, the same for every item.
  const shared = field.shared ? editor.shared : undefined;
  const value = shared ? shared.values : props.value;
  const dataPath: Path = field.shared ? field.path.split('.') : [...props.textPath, ...field.path.split('.')];
  const key = capabilityKey(dataPath);
  const element = useReveal(key);
  const textKey = capabilityKey([...dataPath, '$text']);
  // Held data: shown in place, disabled, until the field's own data arrives.
  const heldKey = field.kind === 'template' ? textKey : key;
  const held = !editor.capabilities.has(heldKey) && Boolean(editor.heldFields?.has(heldKey))
    && (field.kind === 'template' || field.kind === 'condition' || field.kind === 'option-values'
      || (field.kind === 'variable' && !editor.pendingFields?.has(key)));
  const focusKeeper = useHeldFocus(element, held);
  if (!fieldVisible(field, value)) return null;
  const issues = editor.issues.get(key);
  const role = props.roleBindings?.fields.find(f => f.rowRole?.flagPath === field.path);
  if (role && !visibleRowField(field, props)) return null;
  const current = role ? rowRoleHeld(props.root, role, value) : structuredGet(value, field.path);
  const set = (next: unknown) => {
    if (role && props.roleBindings) props.roleBindings.update(setRowRole(props.root, role, value, next === true));
    else if (shared) shared.set(field.path, next);
    else props.onChange(structuredSet(value, field.path, next));
  };
  const sharedTag = field.shared ? <Tag className="structured-shared-tag">Shared by all {(editor.shared?.noun ?? 'item').toLowerCase()}s</Tag> : null;
  const label = <Typography.Text strong>{field.label}{sharedTag ? <> {sharedTag}</> : null}</Typography.Text>;
  const help = field.help ? <Typography.Text type="secondary">{field.help}</Typography.Text> : null;
  const fixed = Boolean(field.fixedOnceSaved && props.saved) || Boolean(field.shared && !editor.shared?.owner(field.path));
  const wrap = (children: ReactElement) => <div ref={element} className={`structured-field${issues?.length ? ' has-issue' : ''}${held ? ' is-held' : ''}`}
    data-field-path={key} {...(held ? { 'aria-busy': true } : {})} {...focusKeeper}>
    {children}<FieldIssues issues={issues} /></div>;
  if (field.kind === 'list' && field.item) return wrap(<ListEditor {...props} item={field.item} />);
  if (field.kind === 'template') {
    // Leaving the editor commits its last value again. Keep existing validation feedback on an unchanged commit.
    const caps = editor.capabilities.get(textKey) ?? (held ? editor.heldFields?.get(textKey) : undefined) ?? editor.pendingFields?.get(textKey);
    return wrap(<Space direction="vertical" size={4} className="full-width">
      {sharedTag}
      <BuilderTokenTemplateInput label={field.label} value={stringValue(current)} variables={caps?.variables ?? []} multiline disabled={fixed || held}
        templateDialect={caps?.dialect ?? 'conditional-values-v2'} {...(caps?.mentions ? { mentions: caps.mentions } : {})}
        {...(caps?.activation ? { templateActivation: caps.activation } : {})} {...(caps?.maxLength ? { maxLength: caps.maxLength } : {})}
        {...(caps?.surface ? { surface: caps.surface } : {})} {...(caps?.integrationSets ? { integrationSets: caps.integrationSets } : {})}
        onChange={(text: string) => set(text)} onCommit={text => { if (text !== stringValue(current)) set(text); }} />
      {help}
    </Space>);
  }
  if (field.kind === 'condition') {
    const variables = editor.capabilities.get(key)?.variables ?? (held ? editor.heldFields?.get(key)?.variables : undefined);
    if (field.actionOptions) return wrap(<ActionRules field={field} current={current} variables={variables} held={held} onChange={set} />);
    return wrap(<ConditionField label={field.label} help={field.help} value={stringValue(current)} variables={variables} held={held}
      pendingAnswers={editor.pendingAnswers} onChange={set} />);
  }
  if (field.kind === 'variable') {
    const pending = !editor.capabilities.has(key) && (editor.pendingFields?.has(key) || held);
    const caps = editor.capabilities.get(key) ?? editor.pendingFields?.get(key) ?? (held ? editor.heldFields?.get(key) : undefined);
    const offered = variableChoices(field, caps?.variables ?? []);
    const chosen = stringValue(current);
    const options = offered.map(variable => ({ value: variable.token, label: variable.label,
      title: `${variable.label} {${variable.token}}`, search: `${variable.label} ${variable.group ?? ''} ${variable.token}` }));
    if (chosen && !options.some(option => option.value === chosen)) options.push({ value: chosen, label: chosen, title: chosen, search: chosen });
    const selectedOption = options.find(option => option.value === chosen);
    const picker = !(caps?.hideEmptyPicker && !chosen && options.length === 0);
    const sourceOptions = offered.find(variable => variable.token === chosen)?.options;
    const explicitPreview = props.ownerItem?.fields.some(sibling =>
      editor.capabilities.get(capabilityKey([...props.textPath, ...sibling.path.split('.')]))?.choicePreview);
    const preview = caps?.choicePreview ?? (!explicitPreview && sourceOptions ? {
      labels: sourceOptions.slice(0, 10).map(option => option.label), more: sourceOptions.length > 10, scope: undefined
    } : undefined);
    if (!picker && !preview) return null;
    return wrap(<div className="structured-variable-field">
      {picker ? <>{label}
        <Select aria-label={field.label} {...(selectedOption ? { title: selectedOption.title, value: selectedOption.value } : {})} allowClear showSearch
          filterOption={(query, option) => (option?.search ?? '').toLocaleLowerCase().includes(query.toLocaleLowerCase())}
          placeholder={caps?.placeholder ?? field.placeholder ?? 'Choose a variable'} disabled={fixed || held || Boolean(pending && offered.every(variable => variable.token === chosen))} options={options}
          onChange={(next?: string) => set(next ?? '')} />
        {help}</> : null}
      {preview ? <details className="structured-choice-preview">
        <summary>Preview choices{preview.scope ? ` · ${preview.scope}` : ''}</summary>
        {pending ? <Typography.Text type="secondary">Updating choices…</Typography.Text> : preview.labels.length ? <ul>{preview.labels.slice(0, 10).map((text, index) => <li key={index}>{text}</li>)}</ul>
          : <p>No choices for this sample.</p>}
        {preview.more || preview.labels.length > 10 ? <Typography.Text type="secondary">Showing the first {Math.min(10, preview.labels.length)} choices.</Typography.Text> : null}
      </details> : null}
    </div>);
  }
  if (field.kind === 'option-values' && field.variablePath) {
    return wrap(<OptionValuesEditor {...props} dataPath={dataPath} label={label} help={help} held={held} />);
  }
  if (field.kind === 'permission' && field.action) {
    const action = structuredTemplate(field.action, value);
    const savedAction = props.savedItem ? structuredTemplate(field.action, props.savedItem) : undefined;
    if (!permissionRenderer) return null;
    // Only while its action is being changed does the grant editor stay here: it moves the grants along.
    if (props.value === props.root && hasPermissionsPage(editor.builder) && action === savedAction && action) return wrap(<PermissionsLink label={field.label} />);
    return wrap(<Space direction="vertical" className="full-width">{label}{help}
      {action && props.saved && savedAction ? permissionRenderer({ pluginId: controlPluginId(editor.builder), action, savedAction, label: field.label,
        itemKey: props.parentIds.join('/'), context: editor.builder.context, refreshKey: editor.builder.refreshKey, onAuthLost: editor.builder.onAuthLost,
        onBeforeApply: props.onBeforeApply,
        ...(field.memberAccessPath ? { memberAccess: structuredGet(value, field.memberAccessPath) === true,
          onMemberAccessChange: async (enabled: boolean) => { props.onChange(structuredSet(value, field.memberAccessPath!, enabled)); } } : {}) })
        : <Typography.Text type="secondary">Save first to manage who has {action ?? 'this permission'}.</Typography.Text>}
    </Space>);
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
      allowClear showSearch optionFilterProp="label" placeholder={field.placeholder ?? 'Select'} disabled={fixed} options={optionsFor(field, props.root)} onChange={(next?: string) => set(next ?? '')} />; break;
    case 'multiselect': input = <StringListInput mode="multiple" value={asArray(current).map(String)} disabled={fixed} options={optionsFor(field, props.root)}
      onChange={(next) => set(next)} onCommit={(next) => set(next)} />; break;
    case 'string-list': input = <StringListInput value={asArray(current).map(String)} disabled={fixed} placeholder={field.placeholder}
      onChange={(next) => set(next)} onCommit={(next) => set(next)} />; break;
    case 'time': input = <Input aria-label={field.label} type="time" step={60} style={{ maxWidth: 140 }} value={stringValue(current)}
      disabled={fixed} onChange={(event) => set(event.target.value)} />; break;
    default: input = <Input aria-label={field.label} value={current === undefined || current === null ? '' : String(current)} disabled={fixed}
      {...(field.placeholder ? { placeholder: field.placeholder } : {})} onChange={(event) => set(event.target.value)} />;
  }
  return wrap(<Space direction="vertical" size={4} className="full-width">
    {label}{input}{help}
    {fixed && field.rename ? <RenameValue {...props} from={String(current ?? '')} /> : null}
  </Space>);
}

/** A predicate source without the parentheses serializing adds around a group. */
export function conditionSource(predicate: TemplatePredicate): string {
  const source = serializeTemplatePredicate(predicate);
  if (!source.startsWith('(') || !source.endsWith(')')) return source;
  const inner = source.slice(1, -1);
  try { return serializeTemplatePredicate(parseTemplatePredicate(inner)) === source ? inner : source; } catch { return source; }
}

/** v2 `condition`: "Always", or a condition over earlier answers built with the console's rule editor; raw text on demand. */
export function ConditionField(props: { label: string; help?: string | undefined; value: string; variables?: readonly CapabilityVariable[] | undefined;
  /** 12-11: `variables` are this field's last ones, held while its own refresh: the rules are drawn in place, disabled. */
  held?: boolean | undefined;
  pendingAnswers?: readonly CapabilityVariable[] | undefined; onChange(value: string): void; alwaysLabel?: string | undefined }): ReactElement {
  const [raw, setRaw] = useState(false);
  const pending = Boolean(props.held) || (props.variables === undefined && props.pendingAnswers !== undefined);
  const variables = [...(props.variables ?? props.pendingAnswers ?? [])];
  const parsed = useMemo(() => {
    if (!props.value.trim()) return undefined;
    try { return parseTemplatePredicate(props.value); } catch { return null; }
  }, [props.value]);
  const textMode = raw || parsed === null || (!pending && !variables.length);
  return <Space direction="vertical" size={4} className="full-width structured-condition">
    <Typography.Text strong>{props.label}</Typography.Text>
    {!props.value.trim() && !raw ? <Space wrap>
      <Typography.Text>{props.alwaysLabel ?? 'Always'}</Typography.Text>
      <Button size="small" icon={<Plus size={14} />} disabled={pending || !variables.length} onClick={() => props.onChange(conditionSource(defaultTemplatePredicate(variables[0]!)))}>Add a condition</Button>
      {!variables.length ? <Typography.Text type="secondary">{pending ? 'Loading rule fields…' : 'Nothing earlier to depend on.'}</Typography.Text> : null}
    </Space> : textMode
      ? <Input.TextArea aria-label={props.label} autoSize={{ minRows: 1, maxRows: 4 }} value={props.value} placeholder='style == "Hike"'
        onChange={(event) => props.onChange(event.target.value)} />
      : pending && (!parsed || !templatePredicateTokens(parsed).every(token => variables.some(v => v.token === token)))
        ? <Typography.Text type="secondary" role="status">Loading rule fields…</Typography.Text>
        : <ConfigProvider componentDisabled={pending}><TemplatePredicateInput fields={variables} value={parsed!}
            onChange={(next) => { if (!pending) props.onChange(conditionSource(next)); }} /></ConfigProvider>}
    {props.value.trim() || raw ? <Space wrap>
      <Button size="small" onClick={() => { props.onChange(''); setRaw(false); }}>{props.alwaysLabel ?? 'Always'}</Button>
      {variables.length && parsed !== null ? <Button size="small" type="link" onClick={() => setRaw(!raw)}>{raw ? 'Edit with rules' : 'Edit as text'}</Button> : null}
    </Space> : null}
    {props.help ? <Typography.Text type="secondary">{props.help}</Typography.Text> : null}
  </Space>;
}

function PermissionsLink({ label }: { label: string }): ReactElement {
  const [params] = useSearchParams();
  const next = new URLSearchParams(params); next.set('section', 'Permissions'); next.delete('text');
  return <Typography.Text><Typography.Text strong>{label}: </Typography.Text><Link to={`?${next}`}>set in Permissions</Link></Typography.Text>;
}

function RenameValue(props: FieldProps & { from: string }): ReactElement {
  const editor = useEditor();
  const { message } = App.useApp();
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const url = endpointUrl(editor.endpoints[props.field.rename!], editor.builder.context);
  const run = async () => {
    if (!url || !to.trim() || to.trim() === props.from) return;
    setBusy(true);
    const runtimeBindingId = stringValue(editor.builder.context.runtimeBindingId);
    try {
      if (props.onBeforeApply && !await props.onBeforeApply()) return;
      await queueControlMutation(runtimeBindingId, async () => {
        const ids = props.parentIds.length > 1 ? props.parentIds.slice(0, -1) : props.parentIds;
        await api(url, { method: 'POST', bodyJson: { ids, from: props.from, to: to.trim(), runtimeBindingId } });
        editor.acceptExternalItemChange?.(props.parentIds[0] ?? '');
        if (editor.builder.onControlReadback) {
          const query = new URLSearchParams({ runtimeBindingId, scopeId: stringValue(editor.builder.context.scopeId) });
          const controlId = encodeURIComponent(editor.builder.control.descriptor.id);
          const saved = await api<ControlValueResponse>(`/api/v1/operator-console/controls/${controlId}?${query}`);
          editor.builder.onControlReadback(saved);
        }
      });
      message.success(`${props.field.label} renamed.`); setTo(''); editor.builder.onChanged();
    } catch (reason) { message.error(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  return <Space wrap><Input aria-label={`New ${props.field.label}`} placeholder={`Rename ${props.from} to…`} value={to} onChange={(event) => setTo(event.target.value)} style={{ maxWidth: 240 }} />
    <Popconfirm title={`Rename ${props.from} to ${to.trim()}?`} description="Saved events and templates that use it are updated." onConfirm={() => void run()} disabled={!to.trim()}>
      <Button loading={busy} disabled={!to.trim() || to.trim() === props.from}>Rename</Button></Popconfirm></Space>;
}

/**
 * Core API 0.3.80 `option-values`: a text for each answer of the variable the sibling `variablePath` names (its options
 * from this field's capabilities). Stored as [{ option, template }]; a row whose answer is gone is shown so it can go.
 */
function OptionValuesEditor(props: FieldProps & { dataPath: Path; label: ReactElement; help: ReactElement | null; held: boolean }): ReactElement {
  const editor = useEditor();
  const token = stringValue(structuredGet(props.value, props.field.variablePath!));
  // Held (12-11): the last answers stay on screen, disabled, until this field's own data arrives.
  const lookup = (key: string) => editor.capabilities.get(key) ?? (props.held ? editor.heldFields?.get(key) : undefined);
  const variable = (lookup(capabilityKey(props.dataPath))?.variables ?? []).find((candidate) => candidate.token === token);
  const answers = variableAnswers(variable);
  const rows = asArray(structuredGet(props.value, props.field.path)).map(asRecord);
  const set = (next: JsonRecord[]) => props.onChange(structuredSet(props.value, props.field.path, next));
  const textOf = (option: string) => rows.findIndex((row) => stringValue(row.option) === option);
  const write = (option: string, template: string) => {
    const at = textOf(option);
    if (template === (at >= 0 ? stringValue(rows[at]!.template) : '')) return;
    set(at >= 0 ? rows.map((row, index) => index === at ? { ...row, template } : row) : [...rows, { option, template }]);
  };
  const stale = rows.map((row, index) => ({ row, index })).filter(({ row }) => !answers.some((answer) => answer.value === stringValue(row.option)));
  // Rows are keyed by the console (useRowKeys), never by the answer an operator may still be typing.
  const keys = useRowKeys(answers.map((answer) => answer.value));
  return <Space direction="vertical" size="small" className="full-width structured-option-values">
    {props.label}{props.help}
    {!token ? <Typography.Text type="secondary">Choose the variable first.</Typography.Text>
      : !answers.length ? <Typography.Text type="secondary">{variable ? `{${token}} has no fixed answers.` : `{${token}} is not a variable here.`}</Typography.Text>
      : answers.map((answer, index) => {
        const at = textOf(answer.value);
        const caps = lookup(capabilityKey([...props.dataPath, at >= 0 ? at : rows.length, 'template', '$text']))
          ?? lookup(capabilityKey([...props.dataPath, '$text']));
        return <div key={keys[index]} className="structured-option-value">
          <BuilderTokenTemplateInput label={`When ${variable?.label ?? token} is ${answer.label}`} value={at >= 0 ? stringValue(rows[at]!.template) : ''}
            variables={caps?.variables ?? []} templateDialect={caps?.dialect ?? 'conditional-values-v2'} disabled={props.held}
            {...(caps?.activation ? { templateActivation: caps.activation } : {})} {...(caps?.maxLength ? { maxLength: caps.maxLength } : {})}
            onChange={(text: string) => write(answer.value, text)} onCommit={(text: string) => write(answer.value, text)} />
        </div>;
      })}
    {stale.map(({ row, index }) => <Space key={`stale-${index}`} wrap className="structured-option-value is-stale">
      <Typography.Text type="warning">"{stringValue(row.template)}" was for {stringValue(row.option)}, no longer an answer.</Typography.Text>
      <Button size="small" danger icon={<Trash2 size={14} />} disabled={props.held} onClick={() => set(rows.filter((_row, candidate) => candidate !== index))}>Remove</Button>
    </Space>)}
  </Space>;
}

/** The rows of a list field, as cards or (v2 `display: 'inline'`) one compact line each. */
export function ListEditor(props: FieldProps & { item: StructuredItem }): ReactElement {
  const editor = useEditor();
  const rows = asArray(structuredGet(props.value, props.field.path)).map(asRecord) as Item[];
  const savedRows = asArray(props.savedItem ? structuredGet(props.savedItem, props.field.path) : []).map(asRecord) as Item[];
  const savedIds = new Set(savedRows.map((row) => String(structuredGet(row, props.item.idPath) ?? '')));
  // The console's own row keys: a row's ID may change while someone types in it (idFrom), so it is never the key.
  const keys = useRowKeys(rows.map((row) => String(structuredGet(row, props.item.idPath) ?? '')));
  const set = (next: Item[]) => props.onChange(structuredSet(props.value, props.field.path, next));
  const move = (index: number, delta: number) => {
    const next = [...rows]; const [row] = next.splice(index, 1); next.splice(index + delta, 0, row!); set(next);
  };
  const listPath: Path = [...props.textPath.slice(2), ...props.field.path.split('.')];
  const remove = (index: number) => {
    const run = () => set(rows.filter((_row, candidate) => candidate !== index));
    if (!props.item.provides) { run(); return; }
    editor.removeRow({ listPath, index, row: rows[index]!, item: props.item, parentRow: props.value, parentItem: props.ownerItem,
      ...(props.textPath.length === 2 ? { listName: props.field.path } : {}) }, run);
  };
  const minimum = rows.length <= (props.item.minItems ?? 0);
  const removeButton = (index: number) => props.item.provides
    ? <Button size="small" danger aria-label={`Remove ${props.item.noun}`} icon={<Trash2 size={14} />} disabled={minimum} onClick={() => remove(index)} />
    : <Popconfirm title={`Remove this ${props.item.noun.toLowerCase()}?`} disabled={minimum} onConfirm={() => remove(index)}>
      <Button size="small" danger aria-label={`Remove ${props.item.noun}`} icon={<Trash2 size={14} />} disabled={minimum} /></Popconfirm>;
  const rowChange = (index: number) => (next: Item) => {
    const before = rows[index]!;
    const followed = followIdFrom(before, next, props.item, rows.filter((_row, candidate) => candidate !== index),
      savedIds.has(String(structuredGet(before, props.item.idPath) ?? '')));
    set(rows.map((candidate, candidateIndex) => candidateIndex === index ? followed : candidate));
  };
  const rowProps = (row: Item, index: number) => {
    const rowId = String(structuredGet(row, props.item.idPath) ?? '');
    return { ...props, roleBindings: undefined, value: row, saved: savedIds.has(rowId), ownerItem: props.item, parentRow: props.value, parentItem: props.ownerItem,
      savedItem: savedRows.find((saved) => String(structuredGet(saved, props.item.idPath) ?? '') === rowId),
      textPath: [...props.textPath, ...props.field.path.split('.'), index], parentIds: [...props.parentIds, rowId], onChange: rowChange(index) };
  };
  const rowFields = (row: Item, index: number) => props.item.fieldGroups?.length
    ? <GroupedRowFields {...rowProps(row, index)} item={props.item} />
    : <FieldGroup {...rowProps(row, index)} fields={props.item.fields} />;
  const moveButtons = (index: number) => props.item.orderable ? <>
    <Button size="small" aria-label="Move up" icon={<ArrowUp size={14} />} disabled={index === 0} onClick={() => move(index, -1)} />
    <Button size="small" aria-label="Move down" icon={<ArrowDown size={14} />} disabled={index === rows.length - 1} onClick={() => move(index, 1)} /></> : null;
  const add = <Button icon={<Plus size={15} />} size={props.item.display === 'inline' ? 'small' : 'middle'}
    onClick={() => set([...rows, newRow(props.item, rows, props.item.noun.toLowerCase().replace(/[^a-z0-9]+/g, ''))])}>Add {props.item.noun.toLowerCase()}</Button>;
  if (props.item.display === 'inline') {
    return <Space direction="vertical" size="small" className="full-width structured-inline-list">
      <Typography.Text strong>{props.field.label}</Typography.Text>
      {props.field.help ? <Typography.Text type="secondary">{props.field.help}</Typography.Text> : null}
      {rows.map((row, index) => <div key={keys[index]} className="structured-inline-row">
        <div className="structured-inline-fields">{rowFields(row, index)}</div>
        <Space size={4}>{moveButtons(index)}{removeButton(index)}</Space>
      </div>)}
      {add}
    </Space>;
  }
  return <Space direction="vertical" size="small" className="full-width">
    <Typography.Text strong>{props.field.label}</Typography.Text>
    {props.field.help ? <Typography.Text type="secondary">{props.field.help}</Typography.Text> : null}
    {rows.map((row, index) => {
      const rowId = String(structuredGet(row, props.item.idPath) ?? '');
      const conditionKey = capabilityKey([...props.textPath, ...props.field.path.split('.'), index, ...(props.item.fields.find((f) => f.kind === 'condition')?.path.split('.') ?? [])]);
      const badges = summaryBadges(props.item, row, (source) => editor.describeCondition(source,
        (editor.capabilities.get(conditionKey) ?? editor.heldFields?.get(conditionKey))?.variables));
      return <Card key={keys[index]} size="small" title={<Space wrap size={4}>
        <span>{String(structuredGet(row, props.item.labelPath) || rowId || `${props.item.noun} ${index + 1}`)}</span>
        {badges.map((badge) => <Tag key={badge}>{badge}</Tag>)}</Space>}
        extra={<Space>{moveButtons(index)}{removeButton(index)}</Space>}>
        <Space direction="vertical" size="middle" className="full-width">
          {rowFields(row, index)}
        </Space>
      </Card>;
    })}
    {add}
  </Space>;
}

/** v2 rowRole: "This answer gives the event's date" on a row; one row holds the role, the stage's select says which. */
export function RowRoleSwitches(props: { fields: readonly StructuredField[]; item: Item; row: Item; onChange(next: Item): void;
  /** Variables the row's own condition may read: they describe a role's condition too. */
  variables?: readonly CapabilityVariable[] | undefined }): ReactElement | null {
  const editor = useContext(StructuredEditorContext);
  const describe = (condition: string) => editor?.describeCondition(condition, props.variables);
  const eligible = props.fields.filter((field) => rowRoleEligible(field, props.row));
  if (!eligible.length) return null;
  return <Space direction="vertical" size={4} className="full-width structured-row-roles">
    {eligible.map((field) => {
      const value = String(structuredGet(props.row, field.optionsFrom!.value) ?? '');
      const on = String(structuredGet(props.item, field.path) ?? '') === value;
      const condition = field.rowRole!.condition;
      return <Space key={field.path} wrap><Switch size="small" aria-label={field.rowRole!.label} checked={on}
        onChange={(next) => props.onChange(setRowRole(props.item, field, props.row, next))} /><Typography.Text>{field.rowRole!.label}</Typography.Text>
        {condition ? <Typography.Text type="secondary">{`(then asked only when ${describe(condition) ?? condition})`}</Typography.Text> : null}</Space>;
    })}
  </Space>;
}

interface ActionGroup { when: string; then: string[]; otherwise: string[] }
interface TriggerRules { disabled: string[]; only: Record<string, string>; groups: ActionGroup[] }

function ActionRules(props: { field: StructuredField; current: unknown; variables: readonly CapabilityVariable[] | undefined;
  held: boolean | undefined; onChange(value: TriggerRules): void }): ReactElement {
  const options = props.field.actionOptions!;
  const saved = { disabled: [], only: {}, groups: [], ...asRecord(props.current) } as TriggerRules;
  const [draft, setDraft] = useState<TriggerRules>();
  const rules = draft ?? saved;
  const change = (patch: Partial<TriggerRules>) => setDraft({ ...rules, ...patch });
  const groupChange = (index: number, patch: Partial<ActionGroup>) =>
    change({ groups: rules.groups.map((group, i) => i === index ? { ...group, ...patch } : group) });
  const groupOf = (value: string) => rules.groups.findIndex(group => group.then.includes(value) || group.otherwise.includes(value));
  const invalid = rules.groups.some(group => !group.when.trim() || !(group.then.length || group.otherwise.length));
  const close = () => setDraft(undefined);
  return <Card size="small" title={props.field.label} extra={<Button disabled={Boolean(props.held)} onClick={() => setDraft(saved)}>Edit rules</Button>}>
    <Space wrap>{options.map(({ value, label }) => <Tag key={value} color={saved.disabled.includes(value) ? 'default' : 'blue'}>
      {label} · {saved.disabled.includes(value) ? 'Off' : saved.only[value] || saved.groups.some(g => g.then.includes(value) || g.otherwise.includes(value)) ? 'Conditional' : 'As configured'}
    </Tag>)}</Space>
    <Drawer open={!!draft} width="min(620px, 100vw)" title={props.field.label} onClose={close}
      footer={<Space wrap><Button onClick={close}>Cancel</Button>
        <Popconfirm title="Apply these rules to the draft?" description="Once saved, these limits also affect pending work and existing events. They cannot grant permissions or enable a disabled feature."
          okText="Apply rules" onConfirm={() => { props.onChange(rules); close(); }}>
          <Button type="primary" disabled={invalid || Boolean(props.held)}>Review changes</Button>
        </Popconfirm>{invalid && 'Choose a condition and at least one action for each group.'}</Space>}>
      <Space direction="vertical" className="full-width">
        <Typography.Text>These limits apply wherever the action is enabled in settings.</Typography.Text>
        {options.map(({ value, label }) => <Card key={value} size="small" title={label}
          extra={<Switch aria-label={label} checked={!rules.disabled.includes(value)} checkedChildren="Allowed" unCheckedChildren="Off"
            onChange={enabled => change({ disabled: enabled ? rules.disabled.filter(key => key !== value) : [...rules.disabled, value] })} />}>
          {groupOf(value) >= 0 && <Tag>Group {groupOf(value) + 1} · {rules.groups[groupOf(value)]!.then.includes(value) ? 'Then' : 'Else'}</Tag>}
          {!rules.disabled.includes(value) && <ConditionField label="Run only when" variables={props.variables} value={rules.only[value] ?? ''}
            onChange={source => { const only = { ...rules.only }; if (source) only[value] = source; else delete only[value]; change({ only }); }} />}
        </Card>)}
        <Button icon={<Plus size={14}/>} disabled={!props.variables?.length || options.every(o => groupOf(o.value) >= 0)}
          onClick={() => change({ groups: [...rules.groups, { when: conditionSource(defaultTemplatePredicate(props.variables![0]!)), then: [], otherwise: [] }] })}>Add If / Else group</Button>
        {rules.groups.map((group, index) => <Card size="small" key={index} title={'Group ' + (index + 1)}
          extra={<Button size="small" danger onClick={() => change({ groups: rules.groups.filter((_, i) => i !== index) })}>Remove group</Button>}>
          <ConditionField label="If" variables={props.variables} value={group.when} onChange={when => groupChange(index, { when })} />
          {(['then', 'otherwise'] as const).map(path => <div key={path}>
            <h4>{path === 'then' ? 'Then' : 'Else'}</h4>
            <Checkbox.Group value={group[path]} options={options.map(option => ({ ...option,
              disabled: groupOf(option.value) >= 0 && !group[path].includes(option.value) }))}
              onChange={selected => groupChange(index, { [path]: selected.map(String) })} />
          </div>)}
        </Card>)}
      </Space>
    </Drawer>
  </Card>;
}
