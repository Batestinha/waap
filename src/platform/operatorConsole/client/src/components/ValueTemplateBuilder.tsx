import { DateFormatPicker } from './DateFormatPicker';
import { dateVariables, type DateField } from './templateDates';
import { createContext, Fragment, useContext, useMemo, useRef, useState, type ReactElement } from 'react';
import { StandInText } from './StandInText';
import { markStandIn, standsIn, withoutStandInMarks } from './standIn';
import { Alert, Button, Checkbox, DrawerPanel, Input, Space, BodyText, useBreakpoint } from '#ui';
import { Braces } from "./ActionSymbols";
import { Plus } from "#ui/icons";
import { useOperatorDraftActivity } from '../app/editActivity';
import { ConfiguredTextContext } from './ConfiguredTextContext';
import { WHATSAPP_TEXT_SURFACES, whatsAppTextLength, type WhatsAppTextSurface } from '../../../../../../packages/plugin-sdk/src/text-surfaces';
import { TemplateMentionEditor, type TemplateChipOptions, type TemplateEditorHandle } from './TemplateMentionEditor';
import { ConditionalTemplateEditor, templateConditionRanges } from './ConditionalTemplateEditor';
import { TemplatePredicateInput, TemplateComparisonValue, defaultTemplatePredicate } from './TemplatePredicateInput';
import {
  evaluateTemplatePredicate, describeTemplatePredicate, listValueTemplateConditions, valueTemplateConditionBlock, validateValueTemplate, renderValueTemplate, previewTemplateFragment,
  type TemplateConditionVariable, type TemplatePredicate, type TemplateScalar, type TemplateMentionCapabilities,
  type ValueTemplateDefinition
} from '../../../../templates/conditionalTemplate';

export interface ValueTemplateBuilderProps {
  fragment?: boolean;
  hidePreview?: boolean;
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
type Block = ReturnType<typeof templateConditionRanges>[number];
interface Draft { original: string; range?: Block; predicate: TemplatePredicate; truthySource: string; falsySource: string; hasElse: boolean }
export function ValueTemplateBuilder(props: ValueTemplateBuilderProps): ReactElement {
  const editor = useRef<TemplateEditorHandle | null>(null);
  const [draft, setDraft] = useState<Draft>();
  const [chip, setChip] = useState<string>();
  const [inline, setInline] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const phone = useBreakpoint().md === false;
  const [focused, setFocused] = useState(false);
  const [samples, setSamples] = useState<Record<string, TemplateScalar>>({});
  const [missing, setMissing] = useState<Record<string, boolean>>({});
  // The source view preserves the stored template and remains available for advanced editing.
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
  const offeredFields = offeredVariables.length ? [...props.variables, ...offeredVariables] : props.variables;
  const variables = dateVariables(offeredFields, draft
    ? [props.value,draft.truthySource,draft.falsySource].join('\n') : props.value);
  const selected = variables.find(field=>field.token===chip);
  const base = selected?.formatOf ? variables.find(field=>field.token===selected.formatOf) : selected;
  const paletteVariables = props.variables.filter((field: DateField) => !field.formatOf);
  const conditionFields: DateField[] = props.conditionVariables ?? props.variables;
  const fields = [...conditionFields.filter(field => !field.formatOf), ...offeredVariables];
  const definition: ValueTemplateDefinition = { variables, conditionVariables: fields,
    mentions: props.mentions, activation: props.templateActivation, allowDefault: props.allowDefault };
  const surface = props.surface ? WHATSAPP_TEXT_SURFACES[props.surface] : undefined;
  const chipsKey = JSON.stringify([...variables, ...fields].map(field => [field.token, field.label, field.options?.map(option => [option.value, option.label])]));
  const chips = useMemo<TemplateChipOptions>(() => ({ key: chipsKey,
    label: token => [...variables, ...fields].find(field => field.token === token)?.label,
    describe: source => {
      const block = templateConditionRanges(source)[0];
      if (!block) return 'If';
      const text = source.slice(block.openingEnd, block.otherwise?.start ?? block.closingStart);
      const label = variables.find(field => text === `{${field.token}}`)?.label ?? text;
      return `⑂ ${label.slice(0, 60)} · If ${describeTemplatePredicate(block.predicate, fields)}`;
    } }), [chipsKey]);
  const toggleRaw = () => { const next = !rawText; setRawText(next); try { window.localStorage.setItem(RAW_TEXT_KEY, next ? '1' : '0'); } catch { /* private mode */ } };
  const issues = validateValueTemplate(props.value, definition);
  if (props.maxLength !== undefined && props.value.length > props.maxLength) issues.push({ message: `Template must be ${props.maxLength} characters or fewer.` });
  const conditions = useMemo(() => { try { return listValueTemplateConditions(props.value); } catch { return []; } }, [props.value]);
  const blocks = useMemo(() => { try { return templateConditionRanges(props.value); } catch { return undefined; } }, [props.value]);
  const visibleBlocks = blocks?.filter(range => {
    const source = props.value.slice(range.start, range.end);
    if (expanded.has(source)) return true;
    if (inline.has(source)) return false;
    const isVariable = (value: string) => /^\{[a-zA-Z][\w-]*\}$/u.test(value);
    return !isVariable(props.value.slice(range.openingEnd, range.otherwise?.start ?? range.closingStart))
      || Boolean(range.otherwise && !isVariable(props.value.slice(range.otherwise.end, range.closingStart)));
  });
  const grouped = Boolean(!rawText && visibleBlocks?.length);
  function openRule(replace = false) {
    const field = fields.find(item => item.token === base?.token) ?? fields[0];
    if (!field) return;
    setPaletteOpen(false);
    const selected = chip ? `{${chip}}` : editor.current?.selectedText() ?? '';
    setDraft({ original: props.value, predicate: defaultTemplatePredicate(field), truthySource: replace ? '' : selected,
      falsySource: replace ? selected : '', hasElse: replace });
    setChip(undefined);
  }
  function editRule(index: number) {
    const range = blocks?.[index];
    if (!range) return;
    setDraft({ original: props.value, range, predicate: range.predicate,
      truthySource: props.value.slice(range.openingEnd, range.otherwise?.start ?? range.closingStart),
      falsySource: range.otherwise ? props.value.slice(range.otherwise.end, range.closingStart) : '', hasElse: Boolean(range.otherwise) });
  }
  const used = new Set(conditions.flatMap(condition => predicateFields(condition.predicate)));
  if (draft) for (const token of predicateFields(draft.predicate)) used.add(token);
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
  for (const field of variables) if (field.formatOf && !displayValues[field.formatOf]) displayValues[field.token] = undefined;
  const renderSample = (source: string) => previewTemplateFragment(renderValueTemplate(source, definition, {
    displayValues, conditionValues, defaultSource: props.defaultSource ?? props.preview ?? 'Default message'
  }));
  let preview = '';
  try { preview = renderSample(props.allowDefault && !props.value.trim() ? '{{default}}' : props.value); } catch { /* Validation renders the error above. */ }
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
  const commit = (value: string) => {
    const next = {...definition, variables:dateVariables(variables,value)};
    if (!validateValueTemplate(value, next).length && (props.maxLength === undefined || value.length <= props.maxLength)
      && !surfaceIssue(value)) props.onCommit?.(value);
  };
  let draftIssue = '';
  let block = '';
  let rulePreview = '';
  if (draft) {
    try {
      block = valueTemplateConditionBlock({ predicate: draft.predicate, truthySource: draft.truthySource, ...(draft.hasElse ? { falsySource: draft.falsySource } : {}) });
      draftIssue = validateValueTemplate(block, definition)[0]?.message ?? '';
      const replaced = draft.range ? draft.range.end - draft.range.start : editor.current?.selectedText().length ?? 0;
      const next = props.value.slice(0, Math.max(0, props.value.length - replaced)) + block;
      if (props.maxLength !== undefined && next.length > props.maxLength) draftIssue = `Template must be ${props.maxLength} characters or fewer.`;
      if (!draftIssue) rulePreview = renderSample(block);
    } catch (error) { draftIssue = error instanceof Error ? error.message : String(error); }
  }
  const paletteCount = paletteVariables.length + offeredVariables.length;
  const foldPalette = paletteCount > PALETTE_FOLD_AT || Boolean(chip);
  const palette = matchPalette(foldPalette ? paletteFilter : '', [
    { variables: paletteVariables, source: '' },
    ...offered.map(({ set, variables }) => ({ variables, source: `${set.providerName} ${set.label}` }))
  ]);
  const fieldButtons = <>
      {paletteGroups(paletteVariables.filter(field => palette.has(field.token))).map(([group, groupVariables]) => {
        const buttons = groupVariables.map(field => <Button key={field.token} size="small" className="guided-token-button" disabled={Boolean(props.disabled)}
          onMouseDown={event => event.preventDefault()} onClick={() => { editor.current?.insert(`{${field.token}}`); setChip(undefined); setPaletteOpen(false); }}><span>{field.label}</span><small>{`{${field.token}}`}</small></Button>);
        return group ? <div key={group} className="guided-token-source"><BodyText type="secondary">{group}</BodyText>
          <div className="guided-token-palette">{buttons}</div></div> : <Fragment key="">{buttons}</Fragment>;
      })}
      {offered.map(item => ({ ...item, variables: item.variables.filter(field => palette.has(field.token)) })).filter(item => item.variables.length).map(({ set, variables: setVariables }) => <div key={set.id} className="guided-token-source" data-text-variable-set={set.id}>
        <BodyText type="secondary">From {set.providerName}: {set.label}{set.available ? '' : ` (${set.providerName} is off here, so these stay empty until it is on)`}</BodyText>
        <div className="guided-token-palette">{setVariables.map(field => <Button key={field.token} size="small" className="guided-token-button" disabled={Boolean(props.disabled)}
          onMouseDown={event => event.preventDefault()} onClick={() => { editor.current?.insert(`{${field.token}}`); setChip(undefined); setPaletteOpen(false); }}><span>{field.label}</span><small>{`{${field.token}}`}</small></Button>)}</div>
      </div>)}
  </>;
  const draftMatches = draft && evaluateTemplatePredicate(draft.predicate, conditionValues, displayValues);
  const conditionForm = draft ? <div className="guided-builder-card template-rule-draft"><Space direction="vertical" className="full-width">
      <BodyText strong>Add conditional text</BodyText>
      <TemplatePredicateInput fields={fields} value={draft.predicate} onChange={predicate => setDraft({ ...draft, predicate })} />
      <ValueTemplateBuilder {...props} fragment={false} hidePreview surface={undefined} label="Then show" value={draft.truthySource} multiline onChange={truthySource => setDraft({ ...draft, truthySource })} onCommit={undefined} />
      <Checkbox checked={draft.hasElse} onChange={event => setDraft({ ...draft, hasElse: event.target.checked })}>Add otherwise text</Checkbox>
      {draft.hasElse ? <ValueTemplateBuilder {...props} fragment={false} hidePreview surface={undefined} label="Otherwise show" value={draft.falsySource} multiline onChange={falsySource => setDraft({ ...draft, falsySource })} onCommit={undefined} /> : null}
      {draftIssue ? <Alert tone="error" title={draftIssue} /> : <div className="guided-template-preview" aria-live="polite">
        <BodyText strong>Condition preview</BodyText>
        <BodyText type="secondary">{draftMatches ? 'Sample follows Then' : draft.hasElse ? 'Sample follows Otherwise' : 'Sample skips this condition'}</BodyText>
        <div className="template-preview-output">{rulePreview ? <StandInText text={rulePreview} /> : 'No text from this condition'}</div>
      </div>}
      {draft.original !== props.value ? <Alert tone="warning" title="The text changed. Reopen this rule." /> : null}
      <Space wrap className="template-rule-buttons"><Button variant="primary" disabled={Boolean(draftIssue) || draft.original !== props.value} onClick={() => {
        if (draft.range) {
          const value = props.value.slice(0, draft.range.start) + block + props.value.slice(draft.range.end);
          props.onChange(value);
          commit(value);
        } else if (editor.current) editor.current.insert(block, true);
        else { const value = props.value + block; props.onChange(value); commit(value); }
        setDraft(undefined);
      }}>Apply condition</Button><Button onClick={() => setDraft(undefined)}>Cancel</Button>
        {draft.range && <Button onClick={() => {
          setExpanded(new Set(expanded).add(props.value.slice(draft.range!.start, draft.range!.end)));
          setDraft(undefined);
        }}>Expand into If block</Button>}</Space>
    </Space></div> : null;

  return <div className={`guided-token-template value-template-builder${props.fragment ? ' template-run' : ''}${focused || draft || chip ? ' is-active' : ''}`} onFocusCapture={() => setFocused(true)} onBlurCapture={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
  }}>
    {!props.fragment && <BodyText strong>{props.label}</BodyText>}
    {grouped ? <ConditionalTemplateEditor label={props.label} source={props.value} blocks={visibleBlocks!}
      fields={fields} disabled={Boolean(props.disabled)}
      status={range => evaluateTemplatePredicate(range.predicate, conditionValues, displayValues) ? 'Matches' : 'Skipped'}
      onInline={range => {
        const source = props.value.slice(range.start, range.end);
        setInline(new Set(inline).add(source));
        const next = new Set(expanded);
        next.delete(source);
        setExpanded(next);
      }}
      renderRun={(label, value, onChange, onCommit) => <ValueTemplateBuilder {...props} fragment label={label}
        value={value} onChange={onChange} onCommit={onCommit} multiline allowDefault={false} surface={undefined}
        emptyResult="suppress" maxLength={undefined} />}

      onChange={props.onChange} onCommit={commit} />
      : <TemplateMentionEditor label={props.label} value={props.value} onChange={props.onChange} onCommit={commit} handleRef={editor}
        mentions={props.mentions} multiline={props.multiline} disabled={Boolean(props.disabled)} placeholder={props.placeholder}
        onVariableClick={token => { setChip(token); setPaletteOpen(false); }} onConditionClick={editRule}
        chips={rawText || !blocks ? undefined : chips} />}
    {chip && !draft && <div className="template-chip-actions">
      {base?.dateFormat ? <>
        <BodyText strong>{base.label}</BodyText>
        <DateFormatPicker key={chip} token={chip} base={base.token} format={base.dateFormat} apply={token=>{
          editor.current?.insert('{'+token+'}', true);
          setChip(undefined);
        }}/>
      </> : <BodyText code>{`{${chip}}`}</BodyText>}
      {fields.length > 0 && <>
        <Button size="small" onClick={() => openRule(true)}>Replace when…</Button>
        <Button size="small" onClick={() => openRule()}>Show only when…</Button>
      </>}
      <Button size="small" onClick={() => setPaletteOpen(true)}>Change field</Button>
      <Button size="small" destructive onClick={() => { editor.current?.insert('', true); setChip(undefined); }}>Remove</Button>
      <Button size="small" variant="text" onClick={() => setChip(undefined)}>Cancel</Button>
    </div>}
    <div className="guided-token-palette template-local-tools">
      {!grouped && <>
      {fields[0] ? <Button size="small" icon={<Plus size={14} />} disabled={props.disabled || Boolean(draft)} onMouseDown={event => event.preventDefault()}
        onClick={() => openRule()}>Add condition</Button> : null}
      {foldPalette ? <Button size="small" icon={<Braces size={14} />} aria-expanded={paletteOpen} disabled={Boolean(props.disabled)}
        onMouseDown={event => event.preventDefault()} onClick={() => setPaletteOpen(!paletteOpen)}>{paletteOpen ? 'Hide fields' : `Insert a field (${paletteCount})`}</Button> : fieldButtons}
      {props.allowDefault ? <Button size="small" disabled={Boolean(props.disabled)} onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.insert('{{default}}')}>Default message</Button> : null}
      </>}
      {!props.fragment && <Button size="small" variant="link" onMouseDown={event => event.preventDefault()} onClick={toggleRaw}>{rawText ? 'Visual editor' : 'Edit source'}</Button>}
    </div>
    {foldPalette && paletteOpen ? <div className="guided-token-drawer">
      <Input size="small" allowClear placeholder="Find a field" aria-label="Find a field" value={paletteFilter} onChange={event => setPaletteFilter(event.target.value)} />
      <div className="guided-token-palette">{fieldButtons}</div>
    </div> : null}
    {issues[0] ? <Alert tone="error" withIcon title="Template needs attention" detail={issues[0].message} /> : null}
    {draft && phone ? <DrawerPanel open side="bottom" height="85dvh" onDismiss={() => setDraft(undefined)}>{conditionForm}</DrawerPanel> : conditionForm}
    {!props.fragment && !props.hidePreview && <div className="guided-template-preview"><BodyText strong>Preview</BodyText>
      {fields.filter(field => used.has(field.token)).map(field => <div key={field.token} className="template-preview-field">
        <BodyText>{field.label}</BodyText>
        <TemplateComparisonValue field={field} value={conditionValues[field.token] ?? field.conditionSampleValue ?? field.sampleValue ?? (field.valueType === 'boolean' ? true : field.valueType === 'number' ? 0 : '')}
          onChange={value => { if (!Array.isArray(value)) setSamples({ ...samples, [field.token]: value }); }} />
        <Checkbox checked={!isMissing(field.token)} onChange={event => setMissing({ ...missing, [field.token]: !event.target.checked })}>Available</Checkbox>
      </div>)}
      <div className="template-preview-output" aria-live="polite">{preview ? <StandInText text={preview} /> : props.emptyResult === 'reject' ? 'No output — this message cannot be sent' : 'No output — message is suppressed'}</div>
      {surface ? <BodyText type={previewLength > surface.maxCodepoints ? 'danger' : 'secondary'} className="template-length" data-text-surface={props.surface}>
        {previewLength} / {surface.maxCodepoints} characters · {surface.label}</BodyText> : null}
      {surface && !ownWordsIssue && previewLength > surface.maxCodepoints ? <Alert tone="warning" withIcon title={`Longer than a ${surface.label} allows with these sample values`}
        detail={`WhatsApp keeps ${surface.maxCodepoints} characters; the bot shortens longer text to fit and ends it with “…”.`} /> : null}
    </div>}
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
  return predicate.kind === 'all' || predicate.kind === 'any' || predicate.kind === 'none' ? predicate.rules.flatMap(predicateFields) : [predicate.token];
}
