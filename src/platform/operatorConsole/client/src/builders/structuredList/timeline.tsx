import { useContext, useEffect, useState, type ReactElement, type ReactNode } from 'react';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DeleteIcon from '@mui/icons-material/Delete';
import { Badge, Button, Space, Switch, Tabs, Tag, Typography } from 'antd';
import { ArrowDown, ArrowUp, Clock, GitBranch, Lock, Plus, SkipForward, Trash2 } from 'lucide-react';
import { useInRouterContext } from 'react-router-dom';
import {
  structuredGet, structuredLayoutFields, structuredSequence, structuredSequenceEntries, structuredSequenceInsertRow, structuredSequenceMove, structuredSequenceRowSlots, structuredSet, structuredSlug,
  type StructuredField, type StructuredItem, type StructuredListLayout, type StructuredSection, type StructuredSequenceEntry, type StructuredStage,
  type StructuredStepBuiltIn, type StructuredStepBuiltIns, type StructuredTimeline
} from '../../../../../../../packages/plugin-sdk/src/structured-list';
import { SampleEventBar } from './sampleEvent';
import { TemplateSampleContext } from '../../components/ValueTemplateBuilder';
import { ConfiguredTextContext } from '../../components/ConfiguredTextContext';
import {
  capabilityKey, fieldVisible, followIdFrom, newRow, structuredJson, renderSample, roleConditions, rowRoleFields, sampleContext, sequenceStates, stageVisible,
  summaryBadges, textDefinition, withVariableSets, type BuiltInStepState, type Capabilities, type CapabilityVariable, type DraftIssue, type Item, type Path,
  type SampleEvent, type VariableSetOffer
} from './model';
import { useRowKeys } from '../../components/rowKeys';
import { FieldGroup, GroupedRowFields, RowRoleSwitches, StructuredEditorContext, type FieldProps, type RemoveRowRequest } from './fields';
import { PreviewBlocks, StageIcon, type PreviewSource } from './previews';
import { RowPage, type RowSelection } from './rowPage';

export type TimelineSelection = RowSelection;

const asRows = (value: unknown): Item[] => Array.isArray(value) ? value.map((row) => row && typeof row === 'object' ? row as Item : {}) : [];

function useNarrow(): boolean {
  const query = '(max-width: 991px)';
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(query).matches === true);
  useEffect(() => {
    const list = window.matchMedia?.(query);
    if (!list) return;
    const update = () => setNarrow(list.matches);
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, []);
  return narrow;
}

/** Previews read the item (or a step's row) through this, with the sample event. */
export function previewSource(owner: Item, base: Path, capabilities: Capabilities, variables: readonly CapabilityVariable[], sample: SampleEvent,
  ownVariable?: string, variableSets: readonly VariableSetOffer[] = []): PreviewSource {
  const context = sampleContext(variables, sample, { markStandIns: true });
  return {
    text(path) {
      const value = structuredGet(owner, path);
      if (typeof value !== 'string') return undefined;
      const own = textDefinition(capabilities, { dataPath: [...base, ...path.split('.')] });
      const definition = own ? withVariableSets(own, variableSets) : undefined;
      // Another plugin's variables the console does not offer here: shown as written, not as a mistake.
      if (own && !definition) return { text: value };
      const shown = renderSample(value, variables, context, definition ? { variables: [...definition.variables, ...variables.filter((variable) =>
        !definition.variables.some((own) => own.token === variable.token))], mentions: definition.mentions, activation: definition.activation } : undefined);
      return shown === undefined ? { text: value, invalid: true } : { text: shown };
    },
    rows(path) {
      return asRows(structuredGet(owner, path)).map((row, index) => previewSource(row, [...base, ...path.split('.'), index], capabilities, variables, sample, undefined, variableSets));
    },
    flag(path) { return structuredGet(owner, path) === true; },
    answer(token) {
      const name = token ?? ownVariable;
      if (!name) return undefined;
      const variable = variables.find((candidate) => candidate.token === name);
      if (context.conditionValues[name] === undefined && sample[name] && !sample[name]!.available) return { label: '', unavailable: true };
      const label = context.displayValues[name] ?? variable?.sampleValue ?? `[${variable?.label ?? name}]`;
      return { label, ...(variable?.options?.length ? { choices: variable.options.map((option) => ({ label: option.label, chosen: option.value === context.conditionValues[name] })) } : {}) };
    },
    note(text) {
      return text.replace(/\{([A-Za-z][A-Za-z0-9_.]*)\}/gu, (_match, path: string) => {
        const value = structuredGet(owner, path);
        return typeof value === 'string' || typeof value === 'number' ? String(value) : '…';
      });
    }
  };
}

type TimelineLayout = StructuredListLayout & { view: { kind: 'timeline'; stages: StructuredStage[]; settings?: StructuredSection[] | undefined; timelines?: StructuredTimeline[] | undefined } };

/** A stage the plugin draws for orientation only (its own fixed step): nothing in it is edited. */
export const fixedStage = (stage: StructuredStage): boolean => stage.fields.length === 0 && !stage.steps && !stage.panel;

/** Core API 0.3.82: the stages a steps stage places among its rows (drawn there, not in their own place). */
export function placedStageIds(stages: readonly StructuredStage[]): Set<string> {
  return new Set(stages.flatMap((stage) => stage.steps?.builtIns?.entries.map((entry) => entry.stage) ?? []));
}

/**
 * A steps stage's sequence, made whole: its rows, and (Core API 0.3.82) the built-in steps among them. Without built-ins
 * the sequence is the rows in order.
 */
export function stepsSequence(stage: StructuredStage, item: Item): { builtIns: StructuredStepBuiltIns; order: string[]; entries: StructuredSequenceEntry[]; placed: boolean } {
  const rows = stage.steps ? asRows(structuredGet(item, stage.steps.list)) : [];
  const builtIns = stage.steps?.builtIns ?? { orderPath: '', entries: [] };
  const order = stage.steps?.builtIns ? structuredSequence(structuredGet(item, builtIns.orderPath), rows.length, builtIns) : rows.map(() => '*');
  return { builtIns, order, entries: structuredSequenceEntries(order, builtIns), placed: Boolean(stage.steps?.builtIns) };
}

/** Answers before an edited step keep their scoped previews while the plugin recomputes later steps. */
export function unchangedTimelineAnswers(layout: StructuredListLayout, before: Item, after: Item,
  beforeSamples: Record<string, string | null>, afterSamples: Record<string, string | null>): Set<string> {
  const tokens = new Set<string>();
  if (layout.view?.kind !== 'timeline') return tokens;
  for (const stage of layout.view.stages) {
    const list = stepItem(stage);
    if (!stage.steps || !list?.provides || !('variable' in list.provides)) continue;
    const path = stage.steps.list;
    const orderPath = stage.steps.builtIns?.orderPath;
    const outside = (item: Item) => {
      const root = structuredSet(item, path, null);
      return structuredJson(orderPath ? structuredSet(root, orderPath, null) : root);
    };
    if (outside(before) !== outside(after)) continue;
    const oldRows = asRows(structuredGet(before, path)), newRows = asRows(structuredGet(after, path));
    const previous = stepsSequence(stage, before).order;
    const current = stepsSequence(stage, after).order;
    let nextRow = 0;
    for (let position = 0; position < current.length; position++) {
      if (current[position] !== previous[position]) break;
      if (current[position] !== '*') continue;
      const row = newRows[nextRow];
      if (!row || structuredJson(row) !== structuredJson(oldRows[nextRow++])) break;
      const name = String(structuredGet(row, list.provides.variable) ?? '');
      if (name) tokens.add(name);
      // Changing an answer can change the next question's options, but not its own choices.
      if (beforeSamples[name] !== afterSamples[name]) break;
    }
  }
  return tokens;
}

/**
 * One entry of a steps stage moved one place (12-10, USER: "make these arrows exist on the left hand side list itself"):
 * a row crosses the next row (they swap) or a built-in step (Core API 0.3.82: the order list changes). Undefined where it
 * can't move: the ends, a fixed built-in step in the way.
 */
export function moveSequenceEntry(stage: StructuredStage, item: Item, position: number, delta: -1 | 1): { item: Item; rowIndex?: number } | undefined {
  if (!stage.steps) return undefined;
  const sequence = stepsSequence(stage, item);
  const planned = structuredSequenceMove(sequence.order, position, delta, sequence.builtIns);
  if (!planned) return undefined;
  if (!planned.swapRows) return { item: structuredSet(item, sequence.builtIns.orderPath, planned.order) };
  const rows = asRows(structuredGet(item, stage.steps.list));
  const [from, to] = planned.swapRows;
  const next = [...rows]; const [moved] = next.splice(from, 1); next.splice(to, 0, moved!);
  const withRows = structuredSet(item, stage.steps.list, next);
  return { item: sequence.placed ? structuredSet(withRows, sequence.builtIns.orderPath, planned.order) : withRows, rowIndex: to };
}

function insertTimelineRow(stage: StructuredStage, item: Item, slot: number, row: Item, sequence = stepsSequence(stage, item)) {
  const path = stage.steps!.list;
  const rows = asRows(structuredGet(item, path));
  const { order, rowIndex } = structuredSequenceInsertRow(sequence.order, slot);
  const next = structuredSet(item, path, [...rows.slice(0, rowIndex), row, ...rows.slice(rowIndex)]);
  return { item: sequence.placed ? structuredSet(next, sequence.builtIns.orderPath, order) : next, rowIndex };
}

/** Copy a row's settings while keeping its old identity and every existing reference with the source. */
export function duplicateTimelineRow(stage: StructuredStage, item: Item, position: number, reservedTokens: readonly string[], savedItem?: Item) {
  const list = stepItem(stage);
  const sequence = stepsSequence(stage, item);
  const entry = sequence.entries[position];
  if (!stage.steps || !list || entry?.kind !== 'row') return undefined;
  const rows = asRows(structuredGet(item, stage.steps.list));
  const row = rows[entry.index]!;
  const siblings = [...rows, ...asRows(structuredGet(savedItem, stage.steps.list))];
  const variable = list.provides && 'variable' in list.provides ? list.provides.variable : undefined;
  const tokens = variable ? [...reservedTokens, ...siblings.map(sibling => String(structuredGet(sibling, variable) ?? ''))] : [];
  const ids = siblings.map(sibling => String(structuredGet(sibling, list.idPath) ?? ''));
  const makeCopyKey = (path: string, taken: readonly string[]) => structuredSlug(`${structuredGet(row, path) || list.noun} copy`, taken);
  const id = makeCopyKey(list.idPath, variable === list.idPath ? [...ids, ...tokens] : ids);
  const copy = structuredSet(structuredClone(row), list.idPath, id);
  return insertTimelineRow(stage, item, position + 1,
    variable && variable !== list.idPath ? structuredSet(copy, variable, makeCopyKey(variable, tokens)) : copy, sequence);
}

/** The arrows on a card of the steps list. Their own clicks and keys never select the card under them. */
function MoveArrows(props: { label: string; up: (() => void) | undefined; down: (() => void) | undefined }): ReactElement {
  const stop = (event: { stopPropagation(): void }) => event.stopPropagation();
  return <span className="structured-move" onClick={stop} onKeyDown={stop}>
    <Button size="small" type="text" aria-label={`Move ${props.label} up`} title="Move up" icon={<ArrowUp size={16} />} disabled={!props.up} onClick={props.up} />
    <Button size="small" type="text" aria-label={`Move ${props.label} down`} title="Move down" icon={<ArrowDown size={16} />} disabled={!props.down} onClick={props.down} />
  </span>;
}

/** The stage selected for editing: the chosen one when it is drawn and editable, else the first that is. */
export function selectedStage(layout: TimelineLayout, item: Item, selection: TimelineSelection): StructuredStage | undefined {
  const editable = layout.view.stages.filter((stage) => !fixedStage(stage) && stageVisible(stage, item));
  return editable.find((stage) => stage.id === selection.stage) ?? editable[0];
}

interface TimelineProps {
  layout: TimelineLayout;
  item: Item; itemIndex: number; configPath: string; saved: boolean; savedItem?: Item | undefined;
  capabilities: Capabilities; variables: CapabilityVariable[]; sampleVariables?: CapabilityVariable[] | undefined; refreshingSample?: boolean | undefined; pendingSample?: string | undefined; sample: SampleEvent; onSample(next: SampleEvent): void;
  issues: readonly DraftIssue[]; selection: TimelineSelection; onSelect(next: TimelineSelection): void;
  openRow?(next: TimelineSelection, newRowId?: string): void;
  onChange(next: Item): void; onBeforeApply(): Promise<boolean>; removeRow(request: RemoveRowRequest): void;
  describeCondition(source: string, variables?: readonly CapabilityVariable[]): string | undefined;
  panel(definition: StructuredStage['panel'] | StructuredSection['panel']): ReactNode;
}

/**
 * v2 `timeline`: the item as members live it, stage by stage, with the selected stage or step edited beside it. Core API
 * 0.3.76: plain settings above, edited in place, and several titled timelines (the conversation, then what follows).
 */
export function TimelineView(props: TimelineProps): ReactElement {
  const narrow = useNarrow();
  const routed = useInRouterContext();
  const editor = useContext(StructuredEditorContext);
  const stages = props.layout.view.stages;
  if (!narrow || !routed || !stages.some(s => stepItem(s)?.fieldGroups?.length)) return <TimelineContent {...props} narrow={narrow} />;
  const rowsFor = (id: string) => {
    const stage = stages.find(s => s.id === id && stageVisible(s, props.item));
    const list = stage && stepItem(stage);
    if (!stage?.steps || !list?.fieldGroups?.length) return undefined;
    return { stage, list, rows: asRows(structuredGet(props.item, stage.steps.list)) };
  };
  const selectedList = rowsFor(props.selection.stage)?.stage.steps?.list;
  const focusInRow = Boolean(selectedList && props.selection.step !== undefined && editor?.focus?.key.startsWith(
    capabilityKey([props.configPath, props.itemIndex, ...selectedList.split('.'), props.selection.step]).slice(0, -1) + ','));
  return <RowPage owner={JSON.stringify([props.configPath, props.itemIndex, structuredGet(props.item, props.layout.item.idPath)])}
    selection={props.selection} focusNonce={editor?.focus?.nonce} focusInRow={focusInRow} onSelect={props.onSelect}
    rowId={({ stage, step }) => {
      const found = rowsFor(stage);
      const row = step !== undefined && found?.rows[step];
      return row && found ? String(structuredGet(row, found.list.idPath) ?? '') : undefined;
    }} resolve={entry => {
      const found = rowsFor(entry.stage);
      if (!found) return undefined;
      const index = found.rows.findIndex(row => String(structuredGet(row, found.list.idPath) ?? '') === entry.rowId);
      const step = index >= 0 ? index : entry.step;
      return found.rows[step] ? { stage: entry.stage, step } : undefined;
    }}
    list={(selection, onSelect, open) => <TimelineContent {...props} selection={selection} onSelect={onSelect} narrow openRow={open} />}
    detail={selection => <TemplateSampleContext.Provider value={props.sample}>
      <TimelineEditor {...props} selection={selection} stage={stages.find(s => s.id === selection.stage)!} />
    </TemplateSampleContext.Provider>} />;
}

function TimelineContent(props: TimelineProps & { narrow: boolean }): ReactElement {
  const { narrow } = props;
  const view = props.layout.view;
  const stages = view.stages;
  const timelines = view.timelines ?? [{ id: 'timeline', title: '', stages }];
  const base: Path = [props.configPath, props.itemIndex];
  const sampleVariables = props.sampleVariables ?? props.variables;
  const variableSets = useContext(ConfiguredTextContext)?.textVariableSets ?? [];
  const source = previewSource(props.item, base, props.capabilities, props.variables, props.sample, undefined, variableSets);
  const selected = selectedStage(props.layout, props.item, props.selection);
  const editor = selected ? <TimelineEditor {...props} stage={selected} /> : null;
  const placed = placedStageIds(stages);
  const fieldProps: Omit<FieldProps, 'field'> = { value: props.item, root: props.item, saved: props.saved, onChange: props.onChange,
    textPath: [props.configPath, props.itemIndex], parentIds: [String(structuredGet(props.item, props.layout.item.idPath) ?? '')],
    savedItem: props.savedItem, onBeforeApply: props.onBeforeApply };
  return <TemplateSampleContext.Provider value={props.sample}>
    <div className="structured-timeline">
      {view.settings?.length ? <section className="structured-settings" aria-label="Settings">
        {view.settings.map((section, index) => <div key={index} className="structured-settings-section">
          <Typography.Title level={5}>{section.title}</Typography.Title>
          {section.help ? <Typography.Text type="secondary">{section.help}</Typography.Text> : null}
          <FieldGroup {...fieldProps} fields={section.fields} />
          {props.panel(section.panel)}
        </div>)}
      </section> : null}
      <SampleEventBar key={JSON.stringify([props.itemIndex, structuredGet(props.item, props.layout.item.idPath)])}
        variables={sampleVariables} questions={() => sampleQuestions(stages, props.item, sampleVariables, props.sample)} sample={props.sample} onChange={props.onSample}
        refreshing={props.refreshingSample} pendingSample={props.pendingSample} />
      <div className={`structured-timeline-split${narrow ? ' is-narrow' : ''}`}>
        <div className="structured-timeline-column">
          {timelines.map((timeline) => <section key={timeline.id} className="structured-timeline-group" aria-label={timeline.title || undefined}>
            {timeline.title ? <header className="structured-timeline-group-head">
              <Typography.Title level={5}>{timeline.title}</Typography.Title>
              {timeline.help ? <Typography.Text type="secondary">{timeline.help}</Typography.Text> : null}
            </header> : null}
            <ol className="structured-timeline-list">
              {timeline.stages.filter((stage) => stageVisible(stage, props.item) && !placed.has(stage.id)).map((stage) => <li key={stage.id} className="structured-timeline-entry">
                {stage.when ? <div className="structured-stage-when"><Clock size={13} aria-hidden /><span>{source.note(stage.when)}</span></div> : null}
                <StageCard {...props} stage={stage} source={source} active={stage.id === selected?.id} selectedId={selected?.id} narrowEditor={narrow ? editor : null} />
                {/* Phones: a selected step's editor opens under that step (StageCard), the stage's own under the stage. */}
                {narrow && editor && stage.id === selected?.id && !(stage.steps && props.selection.stage === stage.id && props.selection.step !== undefined)
                  ? <div className="structured-timeline-inline-editor">{editor}</div> : null}
              </li>)}
            </ol>
          </section>)}
        </div>
        {narrow || !editor ? null : <section className="structured-timeline-editor" aria-label="Edit">{editor}</section>}
      </div>
    </div>
  </TemplateSampleContext.Provider>;
}

function stepItem(stage: StructuredStage): StructuredItem | undefined {
  return stage.steps ? stage.fields.find((field) => field.path === stage.steps!.list && field.kind === 'list')?.item : undefined;
}

export function sampleQuestions(stages: readonly StructuredStage[], item: Item, variables: readonly CapabilityVariable[], sample: SampleEvent) {
  const tokens = new Set<string>();
  for (const stage of stages) {
    const list = stepItem(stage);
    if (!stage.steps || !list?.provides || !('variable' in list.provides) || !stageVisible(stage, item)) continue;
    if (stage.enabledPath && structuredGet(item, stage.enabledPath) !== true) continue;
    const { states } = evaluatedSteps(stage, list, item, stages, variables, sample);
    for (const { row, skipped } of states?.rows ?? []) {
      const token = structuredGet(row, list.provides.variable);
      if (!skipped && typeof token === 'string') tokens.add(token);
    }
  }
  return tokens;
}

function evaluatedSteps(stage: StructuredStage, list: StructuredItem | undefined, item: Item, stages: readonly StructuredStage[],
  variables: readonly CapabilityVariable[], sample: SampleEvent) {
  const rows = stage.steps ? asRows(structuredGet(item, stage.steps.list)) : [];
  const sequence = stepsSequence(stage, item);
  const stageById = (id: string) => stages.find(candidate => candidate.id === id);
  const states = list && stage.steps ? sequenceStates(rows, list, variables, sample,
    row => roleConditions(stage.fields, stage.steps!.list, item, row),
    { entries: sequence.entries, provides: id => stageById(sequence.builtIns.entries.find(entry => entry.id === id)?.stage ?? '')?.provides ?? [] }) : undefined;
  return { rows, sequence, stageById, states };
}

/** A stage's previews: its shared fields (Core API 0.3.80) read the configuration root, the rest the item. */
export function withSharedTexts(source: PreviewSource, shared: PreviewSource | undefined, stage: Pick<StructuredStage, 'fields'>): PreviewSource {
  const paths = new Set(stage.fields.filter((field) => field.shared).map((field) => field.path));
  if (!shared || !paths.size) return source;
  return { ...source, text: (path) => paths.has(path) ? shared.text(path) : source.text(path), flag: (path) => paths.has(path) ? shared.flag(path) : source.flag(path) };
}

function StageCard(props: TimelineProps & { stage: StructuredStage; source: PreviewSource; active: boolean; selectedId?: string | undefined;
  narrowEditor?: ReactNode; placed?: { entry: StructuredStepBuiltIn; state?: BuiltInStepState | undefined;
    up?: (() => void) | undefined; down?: (() => void) | undefined } | undefined }): ReactElement {
  const { stage } = props;
  const variableSets = useContext(ConfiguredTextContext)?.textVariableSets ?? [];
  const sharedValues = useContext(StructuredEditorContext)?.shared?.values;
  const stageSource = withSharedTexts(props.source, sharedValues
    ? previewSource(sharedValues, [], props.capabilities, props.variables, props.sample, undefined, variableSets) : undefined, stage);
  const off = stage.enabledPath ? structuredGet(props.item, stage.enabledPath) !== true : false;
  const stageIssues = props.issues.filter((issue) => issue.site?.group === stage.id && issue.site.step === undefined).length;
  const list = stepItem(stage);
  const { rows, sequence, stageById, states: sequenced } = evaluatedSteps(stage, list, props.item, props.layout.view.stages, props.variables, props.sample);
  const states = sequenced?.rows ?? [];
  const conditionPath = list?.fields.find((field) => field.kind === 'condition')?.path;
  const ownVariable = list?.provides && 'variable' in list.provides ? list.provides.variable : undefined;
  const stepKeys = useRowKeys(states.map((state) => list ? String(structuredGet(state.row, list.idPath) ?? '') : ''));
  // Core API 0.3.82: a row added at a place of the sequence (built-in steps may sit between rows).
  const insert = (slot: number) => {
    const row = newRow(list!, rows);
    const inserted = insertTimelineRow(stage, props.item, slot, row, sequence);
    props.onChange(inserted.item);
    const selection = { stage: stage.id, step: inserted.rowIndex };
    if (props.openRow && list!.fieldGroups?.length) props.openRow(selection, String(structuredGet(row, list!.idPath) ?? ''));
    else props.onSelect(selection);
  };
  const copy = (position: number) => {
    const reservedTokens = [...props.variables.map(variable => variable.token), ...props.layout.view.stages.flatMap(stage => stage.provides ?? [])];
    for (const field of structuredLayoutFields(props.layout)) {
      const provides = field.item?.provides;
      if (!provides || !('variable' in provides)) continue;
      for (const item of [props.item, props.savedItem]) {
        for (const row of asRows(structuredGet(item, field.path))) reservedTokens.push(String(structuredGet(row, provides.variable) ?? ''));
      }
    }
    const duplicated = duplicateTimelineRow(stage, props.item, position, reservedTokens, props.savedItem);
    if (!duplicated) return;
    props.onChange(duplicated.item);
    props.onSelect({ stage: stage.id, step: duplicated.rowIndex });
  };
  const slots = structuredSequenceRowSlots(sequence.order, sequence.builtIns);
  const lastRow = sequence.entries.reduce((at, entry, position) => entry.kind === 'row' ? position : at, -1);
  // The "Add …" button sits after the last row (where a new row goes); "Add … here" in the other places a row may go.
  const lastSlot = lastRow >= 0 ? lastRow + 1 : slots.last;
  const fixed = fixedStage(stage);
  const select = () => { if (!fixed) props.onSelect({ stage: stage.id }); };
  // The arrows of an entry at `position`: undefined where it can't move that way. The moved entry is selected.
  const arrow = (position: number, delta: -1 | 1, selectMoved: (rowIndex: number | undefined) => void) => {
    if (!moveSequenceEntry(stage, props.item, position, delta)) return undefined;
    return () => {
      const moved = moveSequenceEntry(stage, props.item, position, delta);
      if (!moved) return;
      props.onChange(moved.item);
      selectMoved(moved.rowIndex);
    };
  };
  const head = <>
    <span className="structured-stage-icon">{stage.icon ? <StageIcon icon={stage.icon} /> : fixed ? <Lock size={14} aria-hidden /> : null}</span>
    <span className="structured-stage-title">{stage.title}</span>
    {fixed ? <Tag title="The plugin does this step itself; there is nothing to set here.">Built in</Tag>
      : props.placed ? <Tag title={props.placed.entry.fixed ? 'A step of the plugin\'s own: it stays where it is.'
        : 'A step of the plugin\'s own: move it among the others; it cannot be removed.'}>Built in</Tag> : null}
    {off ? <Tag>Off</Tag> : null}
    {stageIssues ? <Badge count={stageIssues} title={`${stageIssues} need attention`} /> : null}
  </>;
  const placedState = props.placed?.state;
  const placedArrows = props.placed && !props.placed.entry.fixed
    ? <MoveArrows label={stage.title} up={props.placed.up} down={props.placed.down} /> : null;
  return <article className={`structured-stage${props.active && props.selection.step === undefined ? ' is-selected' : ''}${off ? ' is-off' : ''}${fixed ? ' is-fixed' : ''}${props.placed ? ' is-placed' : ''}${placedState?.skipped ? ' is-skipped' : ''}`}>
    {fixed ? <div className="structured-stage-header">{head}</div> : placedArrows
      ? <div className="structured-stage-top">
        <button type="button" className="structured-stage-header" onClick={select} aria-pressed={props.active && props.selection.step === undefined}>{head}</button>
        {placedArrows}
      </div>
      : <button type="button" className="structured-stage-header" onClick={select} aria-pressed={props.active && props.selection.step === undefined}>{head}</button>}
    {/* A built-in step cannot be selected: its help is all it says, so it always shows. */}
    {stage.help && (props.active || fixed) ? <Typography.Text type="secondary" className="structured-stage-help">{stage.help}</Typography.Text> : null}
    {placedState?.condition ? <div className="structured-branch is-built-in" title="A rule of the plugin's own"><Lock size={14} />
      <span>{placedState.invalid ? 'Only when … (the plugin\'s rule cannot be read)' : `Only when ${props.describeCondition(placedState.condition) ?? placedState.description ?? placedState.condition}`}</span></div> : null}
    {placedState?.skipped ? <div className="structured-branch is-skipped"><SkipForward size={14} /><span>Skipped for this sample event</span></div> : null}
    <div className="structured-stage-body" onClick={select}><PreviewBlocks blocks={stage.preview} source={stageSource} /></div>
    {/* Core API 0.3.80: what this step gives later texts (a built-in step's answer), by label with its {name}. */}
    {stage.provides?.length ? <div className="structured-provides"><Typography.Text type="secondary">Gives</Typography.Text>
      {stage.provides.map((name) => {
        const variable = props.variables.find((candidate) => candidate.token === name);
        return <Tag key={name} className="structured-variable-chip" title={variable ? `${variable.label}: {${name}}` : `{${name}}`}>
          {variable?.label ?? name} <small>{`{${name}}`}</small></Tag>;
      })}</div> : null}
    {stage.steps && list ? <ol className="structured-steps">
      {sequence.entries.map((entry, position) => {
        const insertHere = position === lastSlot ? <InsertHere onClick={() => insert(position)} noun={list.noun} last />
          : stage.steps!.insertable && position >= slots.first && position <= slots.last ? <InsertHere onClick={() => insert(position)} noun={list.noun} /> : null;
        if (entry.kind === 'builtIn') {
          const target = stageById(entry.builtIn.stage);
          if (!target || !stageVisible(target, props.item)) return insertHere ? <li key={entry.builtIn.stage} className="structured-step-entry">{insertHere}</li> : null;
          return <li key={entry.builtIn.stage} className="structured-step-entry is-built-in">
            {insertHere}
            <StageCard {...props} stage={target} active={target.id === props.selectedId} placed={{ entry: entry.builtIn, state: sequenced?.builtIns.get(entry.id),
              up: arrow(position, -1, () => props.onSelect({ stage: target.id })), down: arrow(position, 1, () => props.onSelect({ stage: target.id })) }} />
            {props.narrowEditor && target.id === props.selectedId ? <div className="structured-timeline-inline-editor">{props.narrowEditor}</div> : null}
          </li>;
        }
        const state = states[entry.index];
        if (!state) return null;
        const row = state.row;
        const token = ownVariable ? String(structuredGet(row, ownVariable) ?? '') : undefined;
        const rowBase: Path = [props.configPath, props.itemIndex, ...stage.steps!.list.split('.'), state.index];
        const stepIssues = props.issues.filter((issue) => issue.site?.group === stage.id && issue.site.step === state.index).length;
        const conditionVariables = conditionPath ? props.capabilities.get(capabilityKey([...rowBase, ...conditionPath.split('.')]))?.variables : undefined;
        const badges = summaryBadges(list, row, (source) => props.describeCondition(source, conditionVariables)).filter((badge) => !badge.startsWith('Only when'));
        const selected = props.active && props.selection.step === state.index;
        const label = `${list.noun.toLowerCase()} ${state.index + 1}`;
        const open = () => (props.openRow ?? props.onSelect)({ stage: stage.id, step: state.index });
        const listPath = stage.steps!.list;
        return <li key={stepKeys[state.index]} className="structured-step-entry">
          {insertHere}
          <div className={`structured-step${selected ? ' is-selected' : ''}${state.skipped ? ' is-skipped' : ''}`} onClick={open}>
            <button type="button" className="structured-step-open" aria-label={`Edit ${label}: ${String(structuredGet(row, list.labelPath) || token || label)}`} aria-pressed={selected}
              data-step-position={JSON.stringify([stage.id, state.index])} />
            <div className="structured-step-head">
              <span className="structured-step-number">{state.index + 1}</span>
              {badges.map((badge) => <Tag key={badge}>{badge}</Tag>)}
              {stepIssues ? <Badge count={stepIssues} /> : null}
              <span className="structured-step-actions" onClick={event => event.stopPropagation()}>
                {list.orderable ? <MoveArrows label={label}
                  up={arrow(position, -1, (rowIndex) => props.onSelect({ stage: stage.id, step: rowIndex ?? state.index }))}
                  down={arrow(position, 1, (rowIndex) => props.onSelect({ stage: stage.id, step: rowIndex ?? state.index }))} /> : null}
                <Button size="small" type="text" icon={<ContentCopyIcon fontSize="small" />} aria-label={`Copy ${label}`} title="Copy"
                  onClick={() => copy(position)} />
                <Button size="small" type="text" danger icon={<DeleteIcon fontSize="small" />} aria-label={`Delete ${label}`} title="Delete"
                  disabled={rows.length <= (list.minItems ?? 0)}
                  onClick={() => props.removeRow({ listPath: listPath.split('.'), listName: listPath, index: state.index, row, item: list, parentRow: props.item })} />
              </span>
            </div>
            {state.condition ? <div className="structured-branch"><GitBranch size={14} />
              <span>{state.invalid ? 'Only when … (the condition needs attention)' : `Only when ${props.describeCondition(state.condition, conditionVariables) ?? state.description ?? state.condition}`}</span></div> : null}
            {(state.builtIn ?? []).map((rule) => <div key={rule.label} className="structured-branch is-built-in" title={`${rule.label}: a rule of the plugin's own`}><Lock size={14} />
              <span>{`Only when ${props.describeCondition(rule.condition, conditionVariables) ?? rule.condition}`}</span></div>)}
            {state.skipped ? <div className="structured-branch is-skipped"><SkipForward size={14} /><span>Skipped for this sample event</span></div> : null}
            <PreviewBlocks blocks={stage.steps!.preview} source={previewSource(row, rowBase, props.capabilities, props.variables, props.sample, token, variableSets)} />
            {/* 12-10 (USER): the answer's variable, as a built-in step shows what it gives. */}
            {token ? <div className="structured-provides"><Typography.Text type="secondary">Gives</Typography.Text>
              <Tag className="structured-variable-chip" title={`Later conditions and texts use the answer as {${token}}`}><small>{`{${token}}`}</small></Tag></div> : null}
          </div>
          {props.narrowEditor && selected && !(list.fieldGroups?.length && props.openRow) ? <div className="structured-timeline-inline-editor">{props.narrowEditor}</div> : null}
        </li>;
      })}
      {lastSlot === sequence.entries.length ? <li className="structured-step-entry"><InsertHere onClick={() => insert(lastSlot)} noun={list.noun} last /></li>
        : stage.steps!.insertable && slots.last === sequence.entries.length
          ? <li className="structured-step-entry"><InsertHere onClick={() => insert(sequence.entries.length)} noun={list.noun} /></li> : null}
    </ol> : null}
  </article>;
}

function InsertHere(props: { onClick(): void; noun: string; last?: boolean }): ReactElement {
  return <Button className={`structured-insert${props.last ? ' is-last' : ''}`} size="small" type={props.last ? 'dashed' : 'text'} icon={<Plus size={14} />}
    onClick={(event) => { event.stopPropagation(); props.onClick(); }}>{props.last ? `Add ${props.noun.toLowerCase()}` : `Add ${props.noun.toLowerCase()} here`}</Button>;
}

/** Show each declared field once, including fields added after the layout was grouped. */
export function inspectorGroups(list: StructuredItem, row: Item) {
  const configured = list.editorGroups ?? [];
  const visible = list.fields.filter(field => fieldVisible(field, row));
  const groups = configured.map((group, index) => ({ key: `group-${index}`, label: group.label,
    fields: group.fields.flatMap(path => visible.filter(field => field.path === path)) }));
  const remaining = visible.filter(field => !configured.some(group => group.fields.includes(field.path)));
  if (remaining.length) groups.push({ key: 'more-settings', label: 'More settings', fields: remaining });
  return groups.filter(group => group.fields.length);
}

function RowInspector(props: { list: StructuredItem; row: Item; index: number; path: Path; label: string;
  renderFields(fields: StructuredField[]): ReactElement; roles: ReactElement; remove: ReactElement; children?: ReactNode }): ReactElement {
  const editor = useContext(StructuredEditorContext);
  const groups = inspectorGroups(props.list, props.row);
  const [selected, setSelected] = useState(groups[0]?.key);
  const active = groups.some(group => group.key === selected) ? selected : groups[0]?.key;
  const variablePath = props.list.provides && 'variable' in props.list.provides ? props.list.provides.variable : undefined;
  const variable = variablePath ? String(structuredGet(props.row, variablePath) ?? '') : '';
  const variableGroup = groups.find(group => group.fields.some(field => field.path === variablePath));
  const focusKey = editor?.focus?.key;
  useEffect(() => {
    if (!focusKey) return;
    const target = groups.find(group => group.fields.some(field => {
      const fieldKey = capabilityKey([...props.path, ...field.path.split('.')]);
      return focusKey === fieldKey || focusKey.startsWith(fieldKey.slice(0, -1) + ',');
    }));
    if (target) setSelected(target.key);
  }, [focusKey, editor?.focus?.nonce]);
  return <section className="structured-row-inspector" aria-label={`${props.list.noun} editor`}>
    <header className="structured-inspector-head">
      <div>
        <div className="structured-question-kicker"><Typography.Text type="secondary">{props.list.noun} {props.index + 1}</Typography.Text>
          <span role="status">{editor?.loadingFields ? 'Loading choices…' : ''}</span></div>
        <Typography.Title level={5}>{props.label}</Typography.Title>
        {variable && (variableGroup || props.children) ? <Button type="link" size="small" className="structured-inspector-token"
          aria-label={`Edit answer variable ${variable}`} onClick={() => {
            if (variableGroup) setSelected(variableGroup.key);
            if (variablePath) editor?.revealField?.(capabilityKey([...props.path, ...variablePath.split('.')]));
          }}>{`{${variable}}`}</Button> : null}
      </div>
      {props.remove}
    </header>
    {editor?.retryFields ? <div role="status">Fields and choices could not be loaded. <Button type="link" onClick={editor.retryFields}>Retry</Button></div> : null}
    {props.children ?? <Tabs {...(active ? { activeKey: active } : {})} onChange={setSelected} size="small" className="structured-inspector-tabs"
      items={groups.map(group => ({ key: group.key, label: group.label, children:
        <div className="structured-inspector-fields">
          {props.renderFields(group.fields.map(field => ({ ...field, advanced: false })))}
          {group === groups[0] ? props.roles : null}
        </div> }))} />}
  </section>;
}

function TimelineEditor(props: TimelineProps & { stage: StructuredStage }): ReactElement {
  const { stage } = props;
  const list = stepItem(stage);
  const rows = stage.steps ? asRows(structuredGet(props.item, stage.steps.list)) : [];
  const step = props.selection.stage === stage.id ? props.selection.step : undefined;
  const fieldProps: Omit<FieldProps, 'field'> = { value: props.item, root: props.item, saved: props.saved, onChange: props.onChange,
    textPath: [props.configPath, props.itemIndex], parentIds: [String(structuredGet(props.item, props.layout.item.idPath) ?? '')],
    savedItem: props.savedItem, onBeforeApply: props.onBeforeApply };
  if (list && step !== undefined && rows[step]) {
    const row = rows[step]!;
    const listPath = stage.steps!.list;
    const savedRows = asRows(props.savedItem ? structuredGet(props.savedItem, listPath) : []);
    const rowId = String(structuredGet(row, list.idPath) ?? '');
    const savedRow = savedRows.find((saved) => String(structuredGet(saved, list.idPath) ?? '') === rowId);
    const setRows = (next: Item[]) => props.onChange(structuredSet(props.item, listPath, next));
    // 12-10 (USER): the arrows that move a step are on its card in the list, not here.
    const label = String(structuredGet(row, list.labelPath) || rowId || `${list.noun} ${step + 1}`);
    // 12-10 (USER): a step's answer is a variable; its name sits at the top of the step's editor, not under Advanced.
    const variablePath = list.provides && 'variable' in list.provides ? list.provides.variable : undefined;
    const variableField = variablePath ? list.fields.find((field) => field.path === variablePath && field.kind === 'text') : undefined;
    const rowPath = [...fieldProps.textPath, ...listPath.split('.'), step];
    const declaredRoles = rowRoleFields(stage.fields, listPath);
    const rowProps: Omit<FieldProps, 'field'> = { ...fieldProps, value: row, saved: Boolean(savedRow), savedItem: savedRow, ownerItem:list, parentRow:props.item,
      roleBindings: { fields: declaredRoles, update: props.onChange }, textPath:rowPath, parentIds:[...fieldProps.parentIds, rowId],
      onChange(next) {
        const followed = followIdFrom(row, next, list, rows.filter((_row, index) => index !== step), Boolean(savedRow));
        setRows(rows.map((candidate, index) => index === step ? followed : candidate));
      } };
    const rowFields = (fields: StructuredField[]) => <FieldGroup {...rowProps} fields={fields} />;
    const remove = <Button size="small" danger icon={<Trash2 size={14} />} aria-label={`Remove ${list.noun.toLowerCase()}`}
      disabled={rows.length <= (list.minItems ?? 0)}
      onClick={() => props.removeRow({ listPath: listPath.split('.'), index: step, row, item: list, parentRow: props.item, listName: listPath })}>Remove</Button>;
    const condition = list.fields.find(field => field.kind === 'condition');
    const roles = <RowRoleSwitches fields={declaredRoles.filter(f => !f.rowRole?.flagPath && fieldVisible(f, props.item))} item={props.item} row={row}
      onChange={props.onChange} variables={condition ? props.capabilities.get(capabilityKey([...rowPath, ...condition.path.split('.')]))?.variables : undefined} />;
    if (list.fieldGroups?.length || list.editorGroups?.length) return <RowInspector key={capabilityKey(rowPath)} list={list} row={row} index={step}
      path={rowPath} label={label} roles={roles} remove={remove} renderFields={rowFields}>
      {list.fieldGroups?.length ? <GroupedRowFields {...rowProps} item={list} firstGroupExtra={roles} /> : undefined}
    </RowInspector>;
    return <Space direction="vertical" size="middle" className="full-width">
      <div className="structured-editor-head">
        <Typography.Title level={5}>{list.noun} {step + 1}: {label}</Typography.Title>{remove}
      </div>
      {variableField ? <div className="structured-row-variable">{rowFields([{ ...variableField, advanced: false, label: 'Answer variable' }])}</div> : null}
      {roles}
      {rowFields(variableField ? list.fields.filter((field) => field !== variableField) : list.fields)}
    </Space>;
  }
  const enabledField = stage.enabledPath ? stage.fields.find((field) => field.path === stage.enabledPath) : undefined;
  const fields: StructuredField[] = stage.fields.filter((field) => !field.rowRole?.flagPath && field !== enabledField && !(stage.steps && field.path === stage.steps.list));
  return <Space direction="vertical" size="middle" className="full-width">
    <div className="structured-editor-head">
      <Typography.Title level={5}>{stage.title}</Typography.Title>
      {stage.enabledPath ? <Space><Switch aria-label={enabledField?.label ?? `${stage.title} on`} checked={structuredGet(props.item, stage.enabledPath) === true}
        onChange={(next) => props.onChange(structuredSet(props.item, stage.enabledPath!, next))} />
        <Typography.Text>{enabledField?.label ?? 'On'}</Typography.Text></Space> : null}
    </div>
    {stage.help ? <Typography.Text type="secondary">{stage.help}</Typography.Text> : null}
    {list ? <Typography.Text type="secondary">Select a step in the timeline to edit it, or add one where it belongs.</Typography.Text> : null}
    <FieldGroup {...fieldProps} fields={fields} />
    {props.panel(stage.panel)}
  </Space>;
}
