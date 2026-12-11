import { createContext, Fragment, useContext, useMemo, useRef, useState, type ReactElement } from 'react';
import { StandInText } from './StandInText';
import { markStandIn, standsIn, withoutStandInMarks } from './standIn';
import { Alert, Button, Checkbox, Input, Space, Typography } from 'antd';
import { Braces, Pencil, Plus, Trash2 } from 'lucide-react';
import { useOperatorDraftActivity } from '../app/editActivity';
import { ConfiguredTextContext } from './ConfiguredTextContext';
import { WHATSAPP_TEXT_SURFACES, whatsAppTextLength, type WhatsAppTextSurface } from '../../../../../../packages/plugin-sdk/src/text-surfaces';
import { TemplateMentionEditor, type TemplateChipOptions, type TemplateEditorHandle } from './TemplateMentionEditor';
import { describeConditionChip } from './templateChips';
import { TemplatePredicateInput, TemplateComparisonValue, defaultTemplatePredicate } from './TemplatePredicateInput';
import {
  describeTemplatePredicate, listValueTemplateConditions, valueTemplateConditionBlock, updateValueTemplateCondition,
  unwrapValueTemplateCondition, validateValueTemplate, renderValueTemplate, previewTemplateFragment,
  type TemplateConditionVariable, type TemplatePredicate, type TemplateScalar, type TemplateMentionCapabilities,
  type ValueTemplateConditionPath, type ValueTemplateDefinition
} from '../../../../templates/conditionalTemplate';

export interface ValueTemplateBuilderProps {
  label: string; value: string; variables: TemplateConditionVariable[]; conditionVariables?: TemplateConditionVariable[] | undefined;
  templateActivation?: 'always' | 'when-used' | 'when-condition-used' | undefined;
  emptyResult?: 'reject' | 'suppress' | undefined; multiline?: boolean | undefined; disabled?: boolean | undefined;
  maxLength?: number | undefined; placeholder?: string | undefined; mentions?: TemplateMentionCapabilities | undefined;
  allowDefault?: boolean | undefined; defaultSource?: string | undefined; preview?: string | undefined;
  previewForConditions?: ((presence: Readonly<Record<string, boolean>>, values?: Readonly<Record<string, string | number | boolean | undefined>>) => {
    values: Record<string, string | undefined>; unavailableTokens?: string[] | undefined;
  }) | undefined;
  onChange(value: string): void; onCommit?: ((value: string) => void) | undefined;
  /** Core API 0.3.73: where the text goes in WhatsApp; the rendered preview is counted against that surface's limit. */
  surface?: WhatsAppTextSurface | undefined;
  /** Core API 0.3.73: other plugins' text variable sets offered here (their variables come from the page's controls response). */
  integrationSets?: string[] | undefined;
}
/**
 * Core API 0.3.80: an editor that lets operators make variables (a structured-list item with `variables`) offers "New
 * variable" in every text's palette: it asks for the variable and resolves with its name (undefined when cancelled), which
 * is then inserted where the cursor was.
 */
/** 12-09: the sample event an editor shares with its text fields (structured-list timelines); a field's own choice wins. */
export const TemplateSampleContext = createContext<Readonly<Record<string, { value: TemplateScalar; available: boolean }>> | undefined>(undefined);
const RAW_TEXT_KEY = 'wabp.templateRawText';
const storedRawText = () => { try { return typeof window !== 'undefined' && window.localStorage.getItem(RAW_TEXT_KEY) === '1'; } catch { return false; } };
interface Draft { predicate: TemplatePredicate; truthySource: string; falsySource: string; hasElse: boolean; path?: ValueTemplateConditionPath }
export function ValueTemplateBuilder(props: ValueTemplateBuilderProps): ReactElement {
  const editor = useRef<TemplateEditorHandle | null>(null);
  const [draft, setDraft] = useState<Draft>();
  const [removing, setRemoving] = useState<string>();
  const [focused, setFocused] = useState(false);
  const [samples, setSamples] = useState<Record<string, TemplateScalar>>({});
  const [missing, setMissing] = useState<Record<string, boolean>>({});
  // 12-09: variables and conditions read as chips; the text as written is one click away, remembered in this browser.
  const [rawText, setRawText] = useState(storedRawText);
  // 12-09: a long list of fields waits behind "Insert a field", with a search, so the text stays the first thing you see.
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteFilter, setPaletteFilter] = useState('');
  useOperatorDraftActivity({ focused, dirty: Boolean(draft) });
  const textContext = useContext(ConfiguredTextContext);
  const shared = useContext(TemplateSampleContext);
  const isMissing = (token: string) => Object.hasOwn(missing, token) ? Boolean(missing[token]) : shared?.[token] ? !shared[token]!.available : false;
  const own = new Set([...props.variables, ...(props.conditionVariables ?? [])].map(variable => variable.token));
  const offered = (props.integrationSets ?? []).flatMap(id => (textContext?.textVariableSets ?? []).filter(set => set.id === id))
    .map(set => ({ set, variables: set.variables.filter(variable => !own.has(variable.token)) as unknown as TemplateConditionVariable[] }));
  const offeredVariables = offered.flatMap(item => item.variables);
  const variables = offeredVariables.length ? [...props.variables, ...offeredVariables] : props.variables;
  const fields = offeredVariables.length ? [...(props.conditionVariables ?? props.variables), ...offeredVariables] : props.conditionVariables ?? props.variables;
  const definition: ValueTemplateDefinition = { variables, conditionVariables: fields,
    mentions: props.mentions, activation: props.templateActivation, allowDefault: props.allowDefault };
  const surface = props.surface ? WHATSAPP_TEXT_SURFACES[props.surface] : undefined;
  const chipsKey = JSON.stringify([...variables, ...fields].map(field => [field.token, field.label, field.options?.map(option => [option.value, option.label])]));
  const chips = useMemo<TemplateChipOptions>(() => ({ key: chipsKey,
    label: token => [...variables, ...fields].find(field => field.token === token)?.label,
    describe: block => describeConditionChip(block, fields) }), [chipsKey]);
  const toggleRaw = () => { const next = !rawText; setRawText(next); try { window.localStorage.setItem(RAW_TEXT_KEY, next ? '1' : '0'); } catch { /* private mode */ } };
  const issues = validateValueTemplate(props.value, definition);
  if (props.maxLength !== undefined && props.value.length > props.maxLength) issues.push({ message: `Template must be ${props.maxLength} characters or fewer.` });
  const conditions = useMemo(() => { try { return listValueTemplateConditions(props.value); } catch { return []; } }, [props.value]);
  const used = new Set(conditions.flatMap(condition => predicateFields(condition.predicate)));
  const displayValues: Record<string, string | undefined> = {};
  const conditionValues: Record<string, TemplateScalar | undefined> = {};
  for (const field of [...variables, ...fields]) {
    const raw = samples[field.token] ?? shared?.[field.token]?.value ?? field.conditionSampleValue ?? (field.valueType === 'boolean' ? true : field.valueType === 'number' ? 1 : field.options?.[0]?.value ?? field.sampleValue ?? field.label);
    conditionValues[field.token] = isMissing(field.token) ? undefined : raw;
    displayValues[field.token] = isMissing(field.token) ? undefined : typeof raw === 'boolean' ? raw ? 'true' : undefined
      : field.options?.find(option => option.value === raw)?.label ?? (Object.hasOwn(samples, field.token) || shared?.[field.token] ? String(raw)
        : standsIn(field) ? markStandIn(field.label) : field.sampleValue ?? String(raw));
  }
  const scenario = props.previewForConditions?.(Object.fromEntries([...used].map(token =>
    [token, conditionValues[token] !== undefined && conditionValues[token] !== false])), conditionValues);
  if (scenario) {
    for (const [token, value] of Object.entries(scenario.values)) {
      if (!Object.hasOwn(samples, token) && !shared?.[token] && !isMissing(token)) {
        displayValues[token] = value;
        const field = fields.find(candidate => candidate.token === token);
        if (field?.valueType === 'boolean') conditionValues[token] = value === 'true';
        else if (!field?.valueType || field.valueType === 'text') conditionValues[token] = value;
      }
    }
    for (const token of scenario.unavailableTokens ?? []) {
      displayValues[token] = undefined; conditionValues[token] = undefined;
    }
  }
  let preview = '';
  try { preview = previewTemplateFragment(renderValueTemplate(props.allowDefault && !props.value.trim() ? '{{default}}' : props.value, definition, { displayValues, conditionValues, defaultSource: props.defaultSource ?? props.preview ?? 'Default message' })); } catch { /* Validation renders the error above. */ }
  // The surface's limit: the text WhatsApp gets, not the template. Its own words (every field empty, the preview's branches)
  // must fit, or no value could make it fit; a longer preview only warns, since the plugin shortens what it sends.
  const fixedLength = (value: string): number | undefined => {
    if (!surface) return undefined;
    try {
      const empty = Object.fromEntries(Object.entries(displayValues).map(([token, shown]) => [token, shown === undefined ? undefined : '']));
      return whatsAppTextLength(previewTemplateFragment(renderValueTemplate(props.allowDefault && !value.trim() ? '{{default}}' : value, definition,
        { displayValues: empty, conditionValues, defaultSource: props.defaultSource ?? props.preview ?? 'Default message' })));
    } catch { return undefined; }
  };
  const surfaceIssue = (value: string): string | undefined => {
    const fixed = fixedLength(value);
    return surface && fixed !== undefined && fixed > surface.maxCodepoints
      ? `Too long for a ${surface.label}: its own words take ${fixed} characters before any field is filled in, and WhatsApp keeps ${surface.maxCodepoints}.`
      : undefined;
  };
  const ownWordsIssue = surfaceIssue(props.value);
  if (ownWordsIssue) issues.push({ message: ownWordsIssue });
  const previewLength = surface ? whatsAppTextLength(withoutStandInMarks(preview)) : 0;
  const commit = (value: string) => { if (!validateValueTemplate(value, definition).length && (props.maxLength === undefined || value.length <= props.maxLength) && !surfaceIssue(value)) props.onCommit?.(value); };
  let draftIssue = '';
  let block = '';
  if (draft) {
    try {
      block = valueTemplateConditionBlock({ predicate: draft.predicate, truthySource: draft.truthySource, ...(draft.hasElse ? { falsySource: draft.falsySource } : {}) });
      draftIssue = validateValueTemplate(block, definition)[0]?.message ?? '';
      const next = draft.path ? updateValueTemplateCondition(props.value, draft.path, draft) : props.value.slice(0, Math.max(0, props.value.length - (editor.current?.selectedText().length ?? 0))) + block;
      if (props.maxLength !== undefined && next.length > props.maxLength) draftIssue = `Template must be ${props.maxLength} characters or fewer.`;
    } catch (error) { draftIssue = error instanceof Error ? error.message : String(error); }
  }
  const paletteCount = props.variables.length + offeredVariables.length;
  const foldPalette = paletteCount > PALETTE_FOLD_AT;
  const palette = matchPalette(foldPalette ? paletteFilter : '', [
    { variables: props.variables, source: '' },
    ...offered.map(({ set, variables }) => ({ variables, source: `${set.providerName} ${set.label}` }))
  ]);
  const fieldButtons = <>
      {paletteGroups(props.variables.filter(field => palette.has(field.token))).map(([group, groupVariables]) => {
        const buttons = groupVariables.map(field => <Button key={field.token} size="small" className="guided-token-button" disabled={Boolean(props.disabled)}
          onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.insert(`{${field.token}}`)}><span>{field.label}</span><small>{`{${field.token}}`}</small></Button>);
        return group ? <div key={group} className="guided-token-source"><Typography.Text type="secondary">{group}</Typography.Text>
          <div className="guided-token-palette">{buttons}</div></div> : <Fragment key="">{buttons}</Fragment>;
      })}
      {offered.map(item => ({ ...item, variables: item.variables.filter(field => palette.has(field.token)) })).filter(item => item.variables.length).map(({ set, variables: setVariables }) => <div key={set.id} className="guided-token-source" data-text-variable-set={set.id}>
        <Typography.Text type="secondary">From {set.providerName}: {set.label}{set.available ? '' : ` (${set.providerName} is off here, so these stay empty until it is on)`}</Typography.Text>
        <div className="guided-token-palette">{setVariables.map(field => <Button key={field.token} size="small" className="guided-token-button" disabled={Boolean(props.disabled)}
          onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.insert(`{${field.token}}`)}><span>{field.label}</span><small>{`{${field.token}}`}</small></Button>)}</div>
      </div>)}
  </>;
  return <div className="guided-token-template value-template-builder" onFocusCapture={() => setFocused(true)} onBlurCapture={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
  }}>
    <Typography.Text strong>{props.label}</Typography.Text>
    <TemplateMentionEditor label={props.label} value={props.value} onChange={props.onChange} onCommit={commit} handleRef={editor}
      mentions={props.mentions} multiline={props.multiline} disabled={Boolean(props.disabled)} placeholder={props.placeholder}
      chips={rawText ? undefined : chips} onConditionClick={index => {
        const condition = conditions.filter(entry => entry.depth === 0)[index];
        if (condition && !props.disabled && !draft) setDraft(condition);
      }} />
    <div className="guided-token-palette">
      {foldPalette ? <Button size="small" icon={<Braces size={14} />} aria-expanded={paletteOpen} disabled={Boolean(props.disabled)}
        onMouseDown={event => event.preventDefault()} onClick={() => setPaletteOpen(!paletteOpen)}>{paletteOpen ? 'Hide fields' : `Insert a field (${paletteCount})`}</Button> : fieldButtons}
      {props.allowDefault ? <Button size="small" disabled={Boolean(props.disabled)} onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.insert('{{default}}')}>Default message</Button> : null}
      {fields[0] ? <Button size="small" icon={<Plus size={14} />} disabled={props.disabled || Boolean(draft)} onMouseDown={event => event.preventDefault()}
        onClick={() => setDraft({ predicate: defaultTemplatePredicate(fields[0]!), truthySource: editor.current?.selectedText() ?? '', falsySource: '', hasElse: false })}>Add condition</Button> : null}
      <Button size="small" type="link" onMouseDown={event => event.preventDefault()} onClick={toggleRaw}>{rawText ? 'Show as chips' : 'Edit as text'}</Button>
    </div>
    {foldPalette && paletteOpen ? <div className="guided-token-drawer">
      <Input size="small" allowClear placeholder="Find a field" aria-label="Find a field" value={paletteFilter} onChange={event => setPaletteFilter(event.target.value)} />
      <div className="guided-token-palette">{fieldButtons}</div>
    </div> : null}
    {issues[0] ? <Alert type="error" showIcon message="Template needs attention" description={issues[0].message} /> : null}
    {draft ? <div className="guided-builder-card"><Space direction="vertical" className="full-width">
      <Typography.Text strong>{draft.path ? 'Edit conditional text' : 'Add conditional text'}</Typography.Text>
      <TemplatePredicateInput fields={fields} value={draft.predicate} onChange={predicate => setDraft({ ...draft, predicate })} />
      <ValueTemplateBuilder {...props} surface={undefined} label="Then show" value={draft.truthySource} multiline onChange={truthySource => setDraft({ ...draft, truthySource })} onCommit={undefined} />
      <Checkbox checked={draft.hasElse} onChange={event => setDraft({ ...draft, hasElse: event.target.checked })}>Add otherwise text</Checkbox>
      {draft.hasElse ? <ValueTemplateBuilder {...props} surface={undefined} label="Otherwise show" value={draft.falsySource} multiline onChange={falsySource => setDraft({ ...draft, falsySource })} onCommit={undefined} /> : null}
      {draftIssue ? <Alert type="error" message={draftIssue} /> : null}
      <Space><Button type="primary" disabled={Boolean(draftIssue)} onClick={() => {
        if (draft.path) { const next = updateValueTemplateCondition(props.value, draft.path, draft); props.onChange(next); commit(next); }
        else editor.current?.insert(block);
        setDraft(undefined);
      }}>Apply condition</Button><Button onClick={() => setDraft(undefined)}>Cancel</Button></Space>
    </Space></div> : null}
    {conditions.map(condition => { const key = JSON.stringify(condition.path); return <div className="guided-condition-row" key={key} style={{ marginInlineStart: condition.depth * 14 }}>
      <Typography.Text>{describeTemplatePredicate(condition.predicate, fields)}</Typography.Text>
      {removing === key ? <Space wrap>{(['truthy', ...(condition.hasElse ? ['falsy' as const] : []), 'none'] as const).map(branch => <Button key={branch} size="small" danger={branch === 'none'} onClick={() => {
        const next = unwrapValueTemplateCondition(props.value, condition.path, branch); props.onChange(next); commit(next); setRemoving(undefined);
      }}>{branch === 'truthy' ? 'Keep Then' : branch === 'falsy' ? 'Keep Otherwise' : 'Remove all text'}</Button>)}<Button size="small" onClick={() => setRemoving(undefined)}>Cancel</Button></Space>
        : <Space><Button type="text" size="small" disabled={Boolean(props.disabled)} icon={<Pencil size={14} />} aria-label="Edit condition" onClick={() => setDraft(condition)} />
          <Button type="text" size="small" disabled={Boolean(props.disabled)} danger icon={<Trash2 size={14} />} aria-label="Remove condition" onClick={() => setRemoving(key)} /></Space>}
    </div>; })}
    <div className="guided-template-preview"><Typography.Text strong>Preview</Typography.Text>
      {fields.filter(field => used.has(field.token)).map(field => <div key={field.token} className="template-preview-field">
        <Typography.Text>{field.label}</Typography.Text>
        <TemplateComparisonValue field={field} value={conditionValues[field.token] ?? field.conditionSampleValue ?? field.sampleValue ?? (field.valueType === 'boolean' ? true : field.valueType === 'number' ? 0 : '')}
          onChange={value => { if (!Array.isArray(value)) setSamples({ ...samples, [field.token]: value }); }} />
        <Checkbox checked={!isMissing(field.token)} onChange={event => setMissing({ ...missing, [field.token]: !event.target.checked })}>Available</Checkbox>
      </div>)}
      <div className="template-preview-output" aria-live="polite">{preview ? <StandInText text={preview} /> : props.emptyResult === 'reject' ? 'No output — this message cannot be sent' : 'No output — message is suppressed'}</div>
      {surface ? <Typography.Text type={previewLength > surface.maxCodepoints ? 'danger' : 'secondary'} className="template-length" data-text-surface={props.surface}>
        {previewLength} / {surface.maxCodepoints} characters · {surface.label}</Typography.Text> : null}
      {surface && !ownWordsIssue && previewLength > surface.maxCodepoints ? <Alert type="warning" showIcon message={`Longer than a ${surface.label} allows with these sample values`}
        description={`WhatsApp keeps ${surface.maxCodepoints} characters; the bot shortens longer text to fit and ends it with “…”.`} /> : null}
    </div>
  </div>;
}
/** Palette groups in first-seen order; variables without a group come first, ungrouped. */
/** More fields than this wait behind "Insert a field". */
const PALETTE_FOLD_AT = 8;
const foldText = (text: string): string => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
/** Human labels and sources win for a word like “gym”. Exact tokens remain searchable even when a label matches. */
export function matchPalette(query: string, sources: ReadonlyArray<{ source: string;
  variables: readonly (TemplateConditionVariable & { group?: string | undefined })[] }>): Set<string> {
  const wanted = foldText(query.trim());
  const labels = new Set<string>();
  const tokens = new Set<string>();
  for (const { source, variables } of sources) for (const field of variables) {
    const key = foldText(field.token);
    if (!wanted || key === wanted || foldText(`${field.label} ${field.group ?? source}`).includes(wanted)) labels.add(field.token);
    else if (key.includes(wanted)) tokens.add(field.token);
  }
  return labels.size ? labels : tokens;
}

function paletteGroups(variables: readonly TemplateConditionVariable[]): Array<[string, TemplateConditionVariable[]]> {
  const groups = new Map<string, TemplateConditionVariable[]>();
  for (const variable of variables) {
    const group = (variable as TemplateConditionVariable & { group?: string }).group ?? '';
    groups.set(group, [...(groups.get(group) ?? []), variable]);
  }
  return [...groups.entries()].sort(([a], [b]) => a ? b ? 0 : 1 : -1);
}
function predicateFields(predicate: TemplatePredicate): string[] {
  return predicate.kind === 'all' || predicate.kind === 'any' ? predicate.rules.flatMap(predicateFields) : [predicate.token];
}
