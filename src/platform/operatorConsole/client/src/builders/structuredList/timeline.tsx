import { WorkspaceTabs } from '../../components/WorkspaceTabs';
import { PictureContext,WalkContext } from './FlowTools';
import { asRecord, stringValue } from '../../components/value';
import {
  useFeedback, Alert, Button, Checkbox, DialogPanel, ConfirmAction, Segmented, ComboBox, Space, Switch, Tag,
  BodyText, Heading,
} from "#ui";
import { RequiresGate } from '../../components/PluginRequirements';
import { useContext, useEffect, useState, type ReactElement, type ReactNode } from 'react';

import { ArrowDown, ArrowUp, Clock, CornerDownRight, GitBranch, ListChecks, Lock, SkipForward } from "../../components/ActionSymbols";
import { Copy, Plus, Trash2, X } from "#ui/icons";
import { describeTemplatePredicate, evaluateTemplatePredicate, parseTemplatePredicate } from '../../../../../../../packages/plugin-sdk/src/template-predicates';
import { useInRouterContext } from 'react-router-dom';
import {
  structuredGet, structuredLayoutFields, structuredSequence, structuredSequenceEntries, structuredSequenceInsertRow, structuredSequenceMove, structuredSequenceRowSlots, structuredSet, structuredSlug,
  structuredBranches, structuredBranchArmIds, structuredBranchArmSlot, structuredBranchPath, structuredBranchStep, structuredBranchTree, structuredDelete,
  structuredRowBranchCondition, structuredBranchArmCondition, structuredSequenceRemoveRow,
  type StructuredBranch, type StructuredBranchNode, type StructuredField, type StructuredItem, type StructuredListLayout, type StructuredSection, type StructuredSequenceEntry, type StructuredStage,
  type StructuredStepBuiltIn, type StructuredStepBuiltIns, type StructuredTimeline
} from '../../../../../../../packages/plugin-sdk/src/structured-list';
import { SampleEventBar } from './sampleEvent';
import { ConversationPreview } from './conversationPreview';
import { endpointUrl } from './endpoints';
import { TemplateSampleContext } from '../../components/ValueTemplateBuilder';
import { ConfiguredTextContext } from '../../components/ConfiguredTextContext';
import {
  capabilityKey, fieldSites, settingsGroupId, fieldVisible, followIdFrom, newRow, removeItemRow, siteLabel, structuredJson, renderSample, roleConditions, rowRoleFields, sampleContext, sequenceStates, stageVisible,
  summaryBadges, textDefinition, withVariableSets, type BuiltInStepState, type Capabilities, type CapabilityVariable, type DraftIssue, type Item, type Path,
  type SampleEvent, type VariableSetOffer
} from './model';
import { useRowKeys } from '../../components/rowKeys';
import { FieldGroup, GroupedRowFields, RowRoleSwitches, StructuredEditorContext, type FieldProps, type RemoveRowRequest } from './fields';
import { PreviewBlocks, StageIcon, type PreviewSource } from './previews';
import { RowPage, type RowSelection } from './rowPage';
import { BranchInspector, RowPathSelect } from './branches';
import { planRemoval } from './safeDelete';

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
      if (own?.caps.dialect === 'token-substitution-v1') {
        return { text: value.replace(/\{(\w+)\}/gu, (_match, token: string) =>
          own.variables.some(variable => variable.token === token) ? context.displayValues[token] ?? '' : '') };
      }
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
function moveFlatEntry(stage: StructuredStage, item: Item, position: number, delta: -1 | 1): { item: Item; rowIndex?: number } | undefined {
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

/**
 * The same move among branches (Core API 0.3.87): a row at the edge of its path crosses into the next path or out of
 * the branch, a row next to a branch enters it, a built-in step jumps over a whole branch.
 */
export function moveSequenceEntry(stage: StructuredStage, item: Item, position: number, delta: -1 | 1): { item: Item; rowIndex?: number } | undefined {
  const info = branchInfo(stage, item);
  if (!info) return moveFlatEntry(stage, item, position, delta);
  const sequence = stepsSequence(stage, item);
  const step = structuredBranchStep(sequence.entries, info.rowArm, info.branches, position, delta);
  if (!step) return undefined;
  if (step.kind === 'swap') return moveFlatEntry(stage, item, position, delta);
  if (step.kind === 'arm') {
    const entry = sequence.entries[position];
    if (entry?.kind !== 'row') return undefined;
    return { item: structuredSet(item, stage.steps!.list, info.rows.map((row, index) => index === entry.index ? withArm(row, info.spec.rowPath, step.arm) : row)),
      rowIndex: entry.index };
  }
  let current = item;
  for (let moved = 0; moved < step.steps; moved++) {
    const next = moveFlatEntry(stage, current, position + delta * moved, delta);
    if (!next) return undefined;
    current = next.item;
  }
  return { item: current };
}

/** Core API 0.3.87: a steps stage's branches, and the path each row is in. Undefined when the stage has none. */
export function branchInfo(stage: StructuredStage, item: Item) {
  const spec = stage.steps?.branches;
  if (!spec || !stage.steps) return undefined;
  const branches = structuredBranches(structuredGet(item, spec.path));
  const rows = asRows(structuredGet(item, stage.steps.list));
  const armOf = (row: Item | undefined) => { const value = row ? structuredGet(row, spec.rowPath) : undefined; return typeof value === 'string' && value ? value : undefined; };
  return { spec, branches, rows, armOf, rowArm: (index: number) => armOf(rows[index]) };
}

const withArm = (row: Item, rowPath: string, arm: string | undefined): Item => arm ? structuredSet(row, rowPath, arm) : structuredDelete(row, rowPath);

/** A row moved to the end of a path (undefined: out of every branch, just after the branch it was in). */
export function placeRowInArm(stage: StructuredStage, item: Item, rowIndex: number, arm: string | undefined): { item: Item; rowIndex: number } | undefined {
  const info = branchInfo(stage, item);
  if (!info || !info.rows[rowIndex]) return undefined;
  const sequence = stepsSequence(stage, item);
  const position = sequence.entries.findIndex((entry) => entry.kind === 'row' && entry.index === rowIndex);
  const slot = arm ? structuredBranchArmSlot(sequence.entries, (index) => index === rowIndex ? undefined : info.rowArm(index), info.branches, arm)
    : structuredBranchArmSlot(sequence.entries, info.rowArm, info.branches, undefined, position);
  const rows = info.rows.filter((_row, index) => index !== rowIndex);
  let without = structuredSet(item, stage.steps!.list, rows);
  if (sequence.placed) without = structuredSet(without, sequence.builtIns.orderPath, structuredSequenceRemoveRow(sequence.order, rowIndex));
  const inserted = insertTimelineRow(stage, without, slot > position ? slot - 1 : slot, withArm(info.rows[rowIndex]!, info.spec.rowPath, arm));
  return inserted;
}

/** A new branch whose first path holds this row (Core API 0.3.87); its subject is what the row's own rule reads. */
export function startBranchAt(stage: StructuredStage, item: Item, rowIndex: number, moveRule = true): { item: Item; branchId: string } | undefined {
  const info = branchInfo(stage, item);
  const row = info?.rows[rowIndex];
  if (!info || !row) return undefined;
  const taken = info.branches.flatMap((branch) => [branch.id, ...structuredBranchArmIds(branch)]);
  const id = structuredSlug('branch', taken, 'branch');
  const first = structuredSlug(`${id} path`, taken), second = structuredSlug(`${id} path`, [...taken, first]);
  const conditionField = stepItem(stage)?.fields.find((field) => field.kind === 'condition');
  const condition = moveRule && conditionField ? String(structuredGet(row, conditionField.path) ?? '') : '';
  const parent = info.armOf(row);
  const branch: StructuredBranch = { id, on: '', ...(parent ? { in: parent } : {}), arms: [{ id: first, values: [], when: condition }], otherwise: { id: second } };
  const rows = info.rows.map((candidate, index) => index === rowIndex
    ? withArm(conditionField && condition ? structuredSet(candidate, conditionField.path, '') : candidate, info.spec.rowPath, first)
    : candidate);
  return { item: structuredSet(structuredSet(item, stage.steps!.list, rows), info.spec.path, [...info.branches, branch]), branchId: id };
}

/** Wrap adjacent questions at the same nesting level without changing their order or references. */
export function wrapRowsInBranch(stage: StructuredStage, item: Item, ids: ReadonlySet<string>) {
  const info = branchInfo(stage, item);
  if (!info || !ids.size) return undefined;
  const order = orderedRowIds(stage, item, ids);
  const indices = order.map(id => rowIndexById(stage, item, id));
  const first = indices[0];
  if (first === undefined || indices.length !== ids.size) return undefined;
  const parent = info.rowArm(first);
  const positions = indices.map(index => positionOfRow(stage, item, index));
  if (indices.some((index, i) => info.rowArm(index) !== parent || positions[i] !== positions[0]! + i)) return undefined;
  const started = startBranchAt(stage, item, first, ids.size === 1);
  if (!started) return undefined;
  const updated = branchInfo(stage, started.item)!;
  const arm = updated.rowArm(first);
  const selected = new Set(indices);
  const rows = updated.rows.map((row, i) => selected.has(i) ? withArm(row, updated.spec.rowPath, arm) : row);
  return { ...started, item: structuredSet(started.item, stage.steps!.list, rows) };
}

/** A branch replaced (same id) in the stage's list of branches. */
export function updateBranch(stage: StructuredStage, item: Item, branch: StructuredBranch): Item {
  const info = branchInfo(stage, item);
  if (!info) return item;
  return structuredSet(item, info.spec.path, info.branches.map((candidate) => candidate.id === branch.id ? branch : candidate));
}

export function moveBranchBlock(stage: StructuredStage, item: Item, branchId: string, delta: -1 | 1): Item | undefined {
  const info = branchInfo(stage, item);
  if (!info || !stage.steps) return undefined;
  const sequence = stepsSequence(stage, item);
  const tree = structuredBranchTree(sequence.entries, info.rowArm, info.branches);
  const positions = (node: StructuredBranchNode): number[] => node.kind === 'entry' ? [node.position]
    : node.arms.flatMap(arm => arm.nodes.flatMap(positions));
  const findPair = (nodes: StructuredBranchNode[]): [StructuredBranchNode, StructuredBranchNode] | undefined => {
    const index = nodes.findIndex(node => node.kind === 'branch' && node.branch.id === branchId);
    if (index >= 0) {
      const peer = nodes[index + delta];
      return peer ? [nodes[index]!, peer] : undefined;
    }
    for (const node of nodes) if (node.kind === 'branch') {
      for (const arm of node.arms) {
        const found = findPair(arm.nodes);
        if (found) return found;
      }
    }
    return undefined;
  };
  const pair = findPair(tree.nodes);
  if (!pair || tree.issues.length) return undefined;
  const peer = pair[1].kind === 'entry' ? pair[1].entry : undefined;
  if (peer?.kind === 'builtIn' && sequence.builtIns.entries.some(entry => entry.id === peer.id && entry.fixed)) return undefined;
  const [left, right] = (delta < 0 ? [pair[1], pair[0]] : pair).map(positions);
  if (!left?.length || !right?.length || left.at(-1)! + 1 !== right[0]) return undefined;
  const entries = [...sequence.entries.slice(0, left[0]), ...right.map(pos => sequence.entries[pos]!),
    ...left.map(pos => sequence.entries[pos]!), ...sequence.entries.slice(right.at(-1)! + 1)];
  const moved = structuredSet(item, stage.steps.list, entries.flatMap(entry => entry.kind === 'row' ? [info.rows[entry.index]!] : []));
  return sequence.placed ? structuredSet(moved, sequence.builtIns.orderPath, entries.map(entry => entry.kind === 'row' ? '*' : entry.id)) : moved;
}

/** A branch removed. Its questions stay where they are, asked for everyone the branch's own path allowed. */
export function removeBranch(stage: StructuredStage, item: Item, branchId: string): Item {
  const info = branchInfo(stage, item);
  const branch = info?.branches.find((candidate) => candidate.id === branchId);
  if (!info || !branch) return item;
  const arms = new Set(structuredBranchArmIds(branch));
  const rows = info.rows.map((row) => arms.has(info.armOf(row) ?? '') ? withArm(row, info.spec.rowPath, branch.in) : row);
  const branches = info.branches.filter((candidate) => candidate.id !== branchId)
    .map((candidate) => candidate.in && arms.has(candidate.in) ? (branch.in ? { ...candidate, in: branch.in } : (({ in: _in, ...rest }) => rest)(candidate)) : candidate);
  return structuredSet(structuredSet(item, stage.steps!.list, rows), info.spec.path, branches);
}

/** A row added at the end of a path (Core API 0.3.87), or at `slot` in it. */
export function insertRowInArm(stage: StructuredStage, item: Item, row: Item, arm: string | undefined, slot?: number | undefined) {
  const info = branchInfo(stage, item);
  const sequence = stepsSequence(stage, item);
  if (!info) return insertTimelineRow(stage, item, slot ?? sequence.entries.length, row, sequence);
  const at = slot ?? structuredBranchArmSlot(sequence.entries, info.rowArm, info.branches, arm);
  return insertTimelineRow(stage, item, at, withArm(row, info.spec.rowPath, arm), sequence);
}

function insertTimelineRow(stage: StructuredStage, item: Item, slot: number, row: Item, sequence = stepsSequence(stage, item)) {
  const path = stage.steps!.list;
  const rows = asRows(structuredGet(item, path));
  const { order, rowIndex } = structuredSequenceInsertRow(sequence.order, slot);
  const next = structuredSet(item, path, [...rows.slice(0, rowIndex), row, ...rows.slice(rowIndex)]);
  return { item: sequence.placed ? structuredSet(next, sequence.builtIns.orderPath, order) : next, rowIndex };
}

/** A copy of a row: new id (and answer variable), none of the `taken` ones; references stay with the source. */
function copiedRow(list: StructuredItem, row: Item, taken: { ids: string[]; tokens: string[] }): Item {
  const variable = list.provides && 'variable' in list.provides ? list.provides.variable : undefined;
  const makeCopyKey = (path: string, used: readonly string[]) => structuredSlug(`${structuredGet(row, path) || list.noun} copy`, used);
  const id = makeCopyKey(list.idPath, variable === list.idPath ? [...taken.ids, ...taken.tokens] : taken.ids);
  taken.ids.push(id);
  let copy = structuredSet(structuredClone(row), list.idPath, id);
  if (variable && variable !== list.idPath) {
    const token = makeCopyKey(variable, taken.tokens);
    taken.tokens.push(token);
    copy = structuredSet(copy, variable, token);
  } else if (variable) taken.tokens.push(id);
  return copy;
}

function takenKeys(list: StructuredItem, rows: readonly Item[], reservedTokens: readonly string[], savedItem: Item | undefined, listPath: string) {
  const siblings = [...rows, ...asRows(structuredGet(savedItem, listPath))];
  const variable = list.provides && 'variable' in list.provides ? list.provides.variable : undefined;
  return { ids: siblings.map(sibling => String(structuredGet(sibling, list.idPath) ?? '')),
    tokens: variable ? [...reservedTokens, ...siblings.map(sibling => String(structuredGet(sibling, variable) ?? ''))] : [] };
}

/** Copy a row's settings while keeping its old identity and every existing reference with the source. */
export function duplicateTimelineRow(stage: StructuredStage, item: Item, position: number, reservedTokens: readonly string[], savedItem?: Item) {
  const list = stepItem(stage);
  const sequence = stepsSequence(stage, item);
  const entry = sequence.entries[position];
  if (!stage.steps || !list || entry?.kind !== 'row') return undefined;
  const rows = asRows(structuredGet(item, stage.steps.list));
  return insertTimelineRow(stage, item, position + 1, copiedRow(list, rows[entry.index]!, takenKeys(list, rows, reservedTokens, savedItem, stage.steps.list)), sequence);
}

// 12-11 (USER: move, copy and delete several questions at once). Rows are named by id: positions shift as they move.
const rowIndexById = (stage: StructuredStage, item: Item, id: string) => {
  const list = stepItem(stage);
  return list && stage.steps ? asRows(structuredGet(item, stage.steps.list)).findIndex((row) => String(structuredGet(row, list.idPath) ?? '') === id) : -1;
};
const positionOfRow = (stage: StructuredStage, item: Item, rowIndex: number) =>
  stepsSequence(stage, item).entries.findIndex((entry) => entry.kind === 'row' && entry.index === rowIndex);

/** The chosen rows in the order they are asked. */
export function orderedRowIds(stage: StructuredStage, item: Item, ids: ReadonlySet<string>): string[] {
  const list = stepItem(stage);
  if (!list || !stage.steps) return [];
  const rows = asRows(structuredGet(item, stage.steps.list));
  return stepsSequence(stage, item).entries.flatMap((entry) => {
    if (entry.kind !== 'row') return [];
    const id = String(structuredGet(rows[entry.index], list.idPath) ?? '');
    return ids.has(id) ? [id] : [];
  });
}

/** Every chosen row one step up (or down), as one change; undefined when any of them can't move that way. */
export function moveRowsTogether(stage: StructuredStage, item: Item, ids: ReadonlySet<string>, delta: -1 | 1): Item | undefined {
  const order = orderedRowIds(stage, item, ids);
  if (!order.length) return undefined;
  let current = item;
  for (const id of delta < 0 ? order : [...order].reverse()) {
    const position = positionOfRow(stage, current, rowIndexById(stage, current, id));
    const moved = position >= 0 ? moveSequenceEntry(stage, current, position, delta) : undefined;
    if (!moved) return undefined;
    current = moved.item;
  }
  return current;
}

/** Every chosen row moved to the end of a path (undefined: out of the branches), in the order they were asked. */
export function placeRowsInArm(stage: StructuredStage, item: Item, ids: ReadonlySet<string>, arm: string | undefined): Item | undefined {
  let current = item;
  for (const id of orderedRowIds(stage, item, ids)) {
    const placed = placeRowInArm(stage, current, rowIndexById(stage, current, id), arm);
    if (!placed) return undefined;
    current = placed.item;
  }
  return current;
}

/**
 * Copies of the chosen rows. All in one path (or no branches): right after the last of them, in order. Rows of several
 * paths: each copy at the end of its own path, so no path is split.
 */
export function copyRows(stage: StructuredStage, item: Item, ids: ReadonlySet<string>, reservedTokens: readonly string[], savedItem?: Item): { item: Item; ids: string[] } | undefined {
  const list = stepItem(stage);
  const order = orderedRowIds(stage, item, ids);
  if (!list || !stage.steps || !order.length) return undefined;
  const rows = asRows(structuredGet(item, stage.steps.list));
  const taken = takenKeys(list, rows, reservedTokens, savedItem, stage.steps.list);
  const info = branchInfo(stage, item);
  const arms = new Set(order.map((id) => info?.armOf(rows[rowIndexById(stage, item, id)])));
  let current = item;
  let slot = positionOfRow(stage, item, rowIndexById(stage, item, order.at(-1)!)) + 1;
  const copies: string[] = [];
  for (const id of order) {
    const copy = copiedRow(list, rows[rowIndexById(stage, item, id)]!, taken);
    copies.push(String(structuredGet(copy, list.idPath)));
    if (info && arms.size > 1) current = insertRowInArm(stage, current, copy, info.armOf(copy)).item;
    else current = insertTimelineRow(stage, current, slot++, copy).item;
  }
  return { item: current, ids: copies };
}

/**
 * Deleting several rows at once (12-11). What outside them uses them (a text, a rule, a select of another row): those
 * deletions go one at a time, through the dialog that rewrites each use. Otherwise the item without them.
 */
export function removeRowsPlan(layout: StructuredListLayout, stage: StructuredStage, item: Item, itemIndex: number, configPath: string,
  ids: ReadonlySet<string>, savedItem?: Item): { item: Item; blocked: Array<{ row: string; uses: string[] }> } | undefined {
  const list = stepItem(stage);
  if (!list || !stage.steps) return undefined;
  const listPath = stage.steps.list;
  const rows = asRows(structuredGet(item, listPath));
  const indices = orderedRowIds(stage, item, ids).map((id) => rowIndexById(stage, item, id)).filter((index) => index >= 0);
  if (!indices.length || rows.length - indices.length < (list.minItems ?? 0)) return undefined;
  const chosen = new Set(indices);
  const inChosen = (path: readonly (string | number)[]) => path[0] === listPath.split('.')[0] && chosen.has(Number(path[listPath.split('.').length]));
  const blocked = indices.flatMap((index) => {
    const row = rows[index]!;
    const plan = planRemoval({ listPath: listPath.split('.'), listName: listPath, index, row, item: list, parentRow: item }, layout, item, itemIndex, configPath, 'en', savedItem);
    const uses = plan.uses.filter((use) => !inChosen(use.site.dataPath.slice(2))).map((use) => siteLabel(use.site, layout));
    return uses.length ? [{ row: String(structuredGet(row, list.labelPath) || structuredGet(row, list.idPath) || `${list.noun} ${index + 1}`), uses: [...new Set(uses)] }] : [];
  });
  let next = item;
  for (const index of [...indices].sort((a, b) => b - a)) next = removeItemRow(next, layout, listPath.split('.'), index);
  return { item: next, blocked };
}

function MoveArrows(props: { label: string; up: (() => void) | undefined; down: (() => void) | undefined }): ReactElement {
  const stop = (event: { stopPropagation(): void }) => event.stopPropagation();
  return <span className="structured-move" onClick={stop} onKeyDown={stop}>
    <Button size="small" variant="text" aria-label={`Move ${props.label} up`} title="Move up" icon={<ArrowUp size={16} />} disabled={!props.up} onClick={props.up} />
    <Button size="small" variant="text" aria-label={`Move ${props.label} down`} title="Move down" icon={<ArrowDown size={16} />} disabled={!props.down} onClick={props.down} />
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
  capabilities: Capabilities;
  /** 12-11: what the cards draw while field data refreshes (the last confirmed data held for unchanged fields); choices use `capabilities` only. */
  displayCapabilities?: Capabilities | undefined;
  variables: CapabilityVariable[]; sampleVariables?: CapabilityVariable[] | undefined; refreshingSample?: boolean | undefined; pendingSample?: string | undefined; sample: SampleEvent; onSample(next: SampleEvent): void;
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
  const editorContext = useContext(StructuredEditorContext);
  const pages = view.pages;
  const [activePageId, setActivePageId] = useState(pages?.[0]?.id);
  const activePage = pages?.find(page => page.id === activePageId) ?? pages?.[0];
  const [previewOpen, setPreviewOpen] = useState(false);
  const previewEndpoint = activePage?.preview && editorContext
    ? endpointUrl(editorContext.endpoints[activePage.preview], editorContext.builder.context)
    : null;
  const showPreview = Boolean(previewEndpoint && previewOpen);
  const focus = editorContext?.focus;
  useEffect(() => {
    if (!pages) return;
    const site = focus && fieldSites(props.layout, props.item, props.itemIndex, props.configPath)
      .find(candidate => capabilityKey(candidate.dataPath) === focus.key);
    const page = site
      ? pages.find(candidate => candidate.stages.includes(site.group) || candidate.settings.some(index => settingsGroupId(index) === site.group))
      : pages.find(candidate => candidate.stages.includes(props.selection.stage));
    if (page) setActivePageId(page.id);
  }, [focus?.nonce, props.selection.stage, props.selection.step]);
  const timelines = (view.timelines ?? [{ id: 'timeline', title: '', stages }])
    .map(timeline => ({ ...timeline, stages: activePage ? timeline.stages.filter(stage => activePage.stages.includes(stage.id)) : timeline.stages }))
    .filter(timeline => timeline.stages.length);
  const settings = (view.settings ?? []).filter((_, index) => !activePage || activePage.settings.includes(index));
  const formStages = activePage?.presentation === 'form' ? timelines.flatMap(timeline => timeline.stages).filter(stage => stageVisible(stage, props.item)) : [];
  const base: Path = [props.configPath, props.itemIndex];
  const sampleVariables = props.sampleVariables ?? props.variables;
  const variableSets = useContext(ConfiguredTextContext)?.textVariableSets ?? [];
  const source = previewSource(props.item, base, props.displayCapabilities ?? props.capabilities, props.variables, props.sample, undefined, variableSets);
  const selected = !activePage || activePage.stages.includes(props.selection.stage)
    ? selectedStage(props.layout, props.item, props.selection)
    : timelines.flatMap(timeline => timeline.stages).find(stage => !fixedStage(stage) && stageVisible(stage, props.item));
  const editor = selected ? <TimelineEditor {...props} stage={selected} /> : null;
  const placed = placedStageIds(stages);
  const fieldProps: Omit<FieldProps, 'field'> = { value: props.item, root: props.item, saved: props.saved, onChange: props.onChange,
    textPath: [props.configPath, props.itemIndex], parentIds: [String(structuredGet(props.item, props.layout.item.idPath) ?? '')],
    savedItem: props.savedItem, onBeforeApply: props.onBeforeApply };
  const preview = previewEndpoint ? <ConversationPreview
    key={JSON.stringify([previewEndpoint, activePage?.id])}
    endpoint={previewEndpoint} mode={activePage!.id} item={props.item} active={showPreview}
    onSelect={target => {
      if (narrow) {
        setPreviewOpen(false);
        if (target.step !== undefined && props.openRow) { props.openRow(target); return; }
      }
      props.onSelect(target);
    }} /> : null;
  return <TemplateSampleContext.Provider value={props.sample}>
    <div className="structured-timeline">
      {pages && activePage ? <WorkspaceTabs label="Timeline page" value={activePage.id} onValueChange={setActivePageId}
        views={pages.map(page => ({ key: page.id, label: page.title }))} /> : null}
      {settings.length || formStages.length ? <section className="structured-settings" aria-label="Settings">
        {settings.map((section, index) => <div key={`${activePage?.id ?? 'settings'}-${index}`} className="structured-settings-section">
          <Heading level={5}>{section.title}</Heading>
          <RequiresGate requires={section.requires}>
            {section.help ? <BodyText type="secondary">{section.help}</BodyText> : null}
            <FieldGroup {...fieldProps} fields={section.fields} />
            {props.panel(section.panel)}
          </RequiresGate>
        </div>)}
        {formStages.map(stage => <div key={stage.id} className="structured-settings-section">
          <Heading level={5}>{stage.title}</Heading>
          <RequiresGate requires={stage.requires}>
            {stage.help ? <BodyText type="secondary">{stage.help}</BodyText> : null}
            <FieldGroup {...fieldProps} fields={stage.fields} />
            <StagePicture stage={stage.id}/>
            {props.panel(stage.panel)}
          </RequiresGate>
        </div>)}
      </section> : null}
      {activePage?.presentation === 'form' ? null : <>
      {!showPreview ? <SampleEventBar
        variables={sampleVariables} questions={() => sampleQuestions(stages, props.item, sampleVariables, props.sample)} sample={props.sample} onChange={props.onSample}
        refreshing={props.refreshingSample} pendingSample={props.pendingSample} /> : null}
      <div className={`structured-timeline-split${narrow ? ' is-narrow' : ''}`}>
        <div className="structured-timeline-column">
          {previewEndpoint ? <Segmented aria-label="Conversation view" options={['Timeline', 'Preview']}
            value={showPreview ? 'Preview' : 'Timeline'} onChange={value => setPreviewOpen(value === 'Preview')} /> : null}
          {preview && narrow ? <DialogPanel title="Preview conversation" open={showPreview}
            rootClassName="conversation-preview-modal" onDismiss={() => setPreviewOpen(false)}>{preview}</DialogPanel> : null}
          {preview && !narrow ? <div hidden={!showPreview}>{preview}</div> : null}
          <div hidden={showPreview && !narrow}>
          {timelines.map((timeline) => <section key={timeline.id} className="structured-timeline-group" aria-label={timeline.title || undefined}>
            {timeline.title ? <header className="structured-timeline-group-head">
              <Heading level={5}>{timeline.title}</Heading>
              {timeline.help ? <BodyText type="secondary">{timeline.help}</BodyText> : null}
            </header> : null}
            <ol className="structured-timeline-list">
              {timeline.stages.filter((stage) => stageVisible(stage, props.item) && !placed.has(stage.id)).map((stage) => <li key={stage.id} className="structured-timeline-entry">
                {stage.when ? <div className="structured-stage-when"><Clock size={13} aria-hidden /><span>{source.note(stage.when)}</span></div> : null}
                <StageCard {...props} stage={stage} source={source} active={stage.id === selected?.id} selectedId={selected?.id} narrowEditor={narrow ? editor : null} />
                {/* Phones: a selected step's editor opens under that step (StageCard), the stage's own under the stage. */}
                {narrow && editor && stage.id === selected?.id && !(stage.steps && props.selection.stage === stage.id && (props.selection.step !== undefined || props.selection.branch))
                  ? <div className="structured-timeline-inline-editor">{editor}</div> : null}
              </li>)}
            </ol>
          </section>)}
          </div>
        </div>
        {narrow || !editor ? null : <section className="structured-timeline-editor" aria-label="Edit">{editor}</section>}
      </div></>}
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
  const info = branchInfo(stage, item);
  const states = list && stage.steps ? sequenceStates(rows, list, variables, sample,
    row => roleConditions(stage.fields, stage.steps!.list, item, row),
    { entries: sequence.entries, provides: id => stageById(sequence.builtIns.entries.find(entry => entry.id === id)?.stage ?? '')?.provides ?? [],
      ...(info ? { gate: (row: Item) => structuredRowBranchCondition(info.branches, info.armOf(row)) } : {}) }) : undefined;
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
    ? previewSource(sharedValues, [], props.displayCapabilities ?? props.capabilities, props.variables, props.sample, undefined, variableSets) : undefined, stage);
  const off = stage.enabledPath ? structuredGet(props.item, stage.enabledPath) !== true : false;
  const stageIssues = props.issues.filter((issue) => issue.site?.group === stage.id && issue.site.step === undefined).length;
  const list = stepItem(stage);
  const { rows, sequence, stageById, states: sequenced } = evaluatedSteps(stage, list, props.item, props.layout.view.stages, props.variables, props.sample);
  const states = sequenced?.rows ?? [];
  const conditionPath = list?.fields.find((field) => field.kind === 'condition')?.path;
  const ownVariable = list?.provides && 'variable' in list.provides ? list.provides.variable : undefined;
  const stepKeys = useRowKeys(states.map((state) => list ? String(structuredGet(state.row, list.idPath) ?? '') : ''));
  // Core API 0.3.82: a row added at a place of the sequence (built-in steps may sit between rows).
  const branching = branchInfo(stage, props.item);
  const insert = (slot: number | undefined, arm?: string | undefined) => {
    const row = newRow(list!, rows);
    const inserted = branching ? insertRowInArm(stage, props.item, row, arm, slot) : insertTimelineRow(stage, props.item, slot ?? sequence.entries.length, row, sequence);
    props.onChange(inserted.item);
    const selection = { stage: stage.id, step: inserted.rowIndex };
    if (props.openRow && list!.fieldGroups?.length) props.openRow(selection, String(structuredGet(row, list!.idPath) ?? ''));
    else props.onSelect(selection);
  };
  const copy = (position: number) => {
    const duplicated = duplicateTimelineRow(stage, props.item, position, reservedTokens(), props.savedItem);
    if (!duplicated) return;
    props.onChange(duplicated.item);
    props.onSelect({ stage: stage.id, step: duplicated.rowIndex });
  };
  // 12-11 (USER): several rows chosen at once, by id; moved, copied, put in a path or deleted together.
  const { dialogs } = useFeedback();
  const testing=useContext(WalkContext);
  const tools=asRecord(props.item.flowTools);
  const [folded, setFolded] = useState(new Set<string>());
  useEffect(()=>{
    if(testing===undefined || !stage.steps?.branches)return;
    setFolded(current=>current.size?new Set():current);
  },[testing,stage.steps]);
  const [choosing, setChoosing] = useState(false);
  const [chosenIds, setChosenIds] = useState<ReadonlySet<string>>(() => new Set());
  const rowIds = list ? rows.map((row) => String(structuredGet(row, list.idPath) ?? '')) : [];
  const chosen = new Set(rowIds.filter((id) => chosenIds.has(id)));
  useEffect(() => { setChoosing(false); setChosenIds(new Set()); }, [props.itemIndex, structuredGet(props.item, props.layout.item.idPath)]);
  const toggleChosen = (id: string) => setChosenIds((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const stopChoosing = () => { setChoosing(false); setChosenIds(new Set()); };
  const reservedTokens = () => {
    const tokens = [...props.variables.map(variable => variable.token), ...props.layout.view.stages.flatMap(stage => stage.provides ?? [])];
    for (const field of structuredLayoutFields(props.layout)) {
      const provides = field.item?.provides;
      if (!provides || !('variable' in provides)) continue;
      for (const item of [props.item, props.savedItem]) for (const row of asRows(structuredGet(item, field.path))) tokens.push(String(structuredGet(row, provides.variable) ?? ''));
    }
    return tokens;
  };
  const chosenUp = chosen.size ? moveRowsTogether(stage, props.item, chosen, -1) : undefined;
  const chosenDown = chosen.size ? moveRowsTogether(stage, props.item, chosen, 1) : undefined;
  const deleteChosen = () => {
    const plan = removeRowsPlan(props.layout, stage, props.item, props.itemIndex, props.configPath, chosen, props.savedItem);
    if (!plan) return;
    if (plan.blocked.length) {
      dialogs.show({ title: `Some ${list!.noun.toLowerCase()}s are used elsewhere`, confirm: { label: 'OK' },
        content: <Space direction="vertical" size={8}>
          <BodyText>{`Delete these one at a time, to choose what happens where they are used:`}</BodyText>
          {plan.blocked.map((entry, index) => <div key={index}><BodyText strong>{entry.row}</BodyText>
            <ul className="structured-selection-uses">{entry.uses.map((use) => <li key={use}>{use}</li>)}</ul></div>)}
        </Space> });
      return;
    }
    props.onChange(plan.item);
    props.onSelect({ stage: stage.id });
    stopChoosing();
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
  const tree = stage.steps && list && branching ? structuredBranchTree(sequence.entries, branching.rowArm, branching.branches) : undefined;
  const sampleValues = branching ? sampleContext(props.variables, props.sample).conditionValues : {};
  const variableFor = (token: string) => props.variables.find((variable) => variable.token === token);
  const entryLabel = (entry: StructuredSequenceEntry | undefined) => {
    if (!entry) return 'the end';
    if (entry.kind === 'builtIn') return stageById(entry.builtIn.stage)?.title ?? entry.id;
    const row = rows[entry.index];
    const text = row && list ? String(structuredGet(row, list.labelPath) ?? '').replace(/\s+/gu, ' ').trim() : '';
    return text ? `“${text.length > 48 ? `${text.slice(0, 47)}…` : text}”` : `${list?.noun ?? 'Step'} ${entry.index + 1}`;
  };
  // What every path of a branch goes on to: the first entry after it that is not in a path beside it.
  const nextAfter = (node: Extract<StructuredBranchNode, { kind: 'branch' }>) => {
    const positions: number[] = [];
    const walk = (nodes: readonly StructuredBranchNode[]) => nodes.forEach((child) => child.kind === 'entry' ? positions.push(child.position) : child.arms.forEach((arm) => walk(arm.nodes)));
    walk([node]);
    const outer = node.branch.in && branching ? structuredBranchPath(branching.branches, node.branch.in) : [];
    const end = positions.length ? Math.max(...positions) : -1;
    if (end < 0) return undefined;
    return sequence.entries.slice(end + 1).find((entry) => {
      if (entry.kind === 'builtIn') return true;
      const path = branching ? structuredBranchPath(branching.branches, branching.rowArm(entry.index)) : [];
      return path.length <= outer.length && path.every((arm, index) => outer[index] === arm);
    }) ?? null;
  };
  const renderEntry = (entry: StructuredSequenceEntry, position: number, arm: string | undefined): ReactNode => {
        if (!list || !stage.steps) return null;
        const insertHere = position === lastSlot && !arm ? <InsertHere onClick={() => insert(position, arm)} noun={list.noun} last />
          : stage.steps!.insertable && position >= slots.first && position <= slots.last ? <InsertHere onClick={() => insert(position, arm)} noun={list.noun} /> : null;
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
        const conditionVariables = conditionPath ? (props.displayCapabilities ?? props.capabilities).get(capabilityKey([...rowBase, ...conditionPath.split('.')]))?.variables : undefined;
        const badges = summaryBadges(list, row, (source) => props.describeCondition(source, conditionVariables)).filter((badge) => !badge.startsWith('Only when'));
        const selected = props.active && props.selection.step === state.index;
        const label = `${list.noun.toLowerCase()} ${state.index + 1}`;
        const rowId = rowIds[state.index] ?? '';
        const isChosen = chosen.has(rowId);
        const open = () => choosing ? toggleChosen(rowId) : (props.openRow ?? props.onSelect)({ stage: stage.id, step: state.index });
        const listPath = stage.steps!.list;
        const name = String(structuredGet(row, list.labelPath) || token || label);
        const routes=asRecord(row[stringValue(tools.routes)]);
        const jumps=[...Object.entries(routes),['',row[stringValue(tools.jump)]] as const];
        return <li key={stepKeys[state.index]} data-testing={state.index===testing} className="structured-step-entry">
          {choosing ? null : insertHere}
          <div className={`structured-step${selected && !choosing ? ' is-selected' : ''}${isChosen ? ' is-chosen' : ''}${state.skipped ? ' is-skipped' : ''}`} onClick={open}>
            <button type="button" className="structured-step-open" aria-label={choosing ? `${isChosen ? 'Unselect' : 'Select'} ${label}: ${name}` : `Edit ${label}: ${name}`}
              aria-pressed={choosing ? isChosen : selected} data-step-position={JSON.stringify([stage.id, state.index])} />
            <div className="structured-step-head">
              {choosing ? <Checkbox className="structured-step-check" checked={isChosen} aria-hidden tabIndex={-1} /> : null}
              <span className="structured-step-number">{state.index + 1}</span>
              {badges.map((badge) => <Tag key={badge}>{badge}</Tag>)}
              {stepIssues ? <span className="pref-error">{stepIssues} {stepIssues === 1 ? "issue" : "issues"}</span> : null}
              {choosing ? null : <span className="structured-step-actions" onClick={event => event.stopPropagation()}>
                {list.orderable ? <MoveArrows label={label}
                  up={arrow(position, -1, (rowIndex) => props.onSelect({ stage: stage.id, step: rowIndex ?? state.index }))}
                  down={arrow(position, 1, (rowIndex) => props.onSelect({ stage: stage.id, step: rowIndex ?? state.index }))} /> : null}
                {branching ? <Button size="small" variant="text" icon={<GitBranch size={16} />} aria-label={`Start a branch at ${label}`} title="Start a branch here"
                  onClick={() => { const started = startBranchAt(stage, props.item, state.index); if (started) { props.onChange(started.item); props.onSelect({ stage: stage.id, branch: started.branchId }); } }} /> : null}
                <Button size="small" variant="text" icon={<Copy size={16} />} aria-label={`Copy ${label}`} title="Copy"
                  onClick={() => copy(position)} />
                <Button size="small" variant="text" destructive icon={<Trash2 size={16} />} aria-label={`Delete ${label}`} title="Delete"
                  disabled={rows.length <= (list.minItems ?? 0)}
                  onClick={() => props.removeRow({ listPath: listPath.split('.'), listName: listPath, index: state.index, row, item: list, parentRow: props.item })} />
              </span>}
            </div>
            {state.condition ? <div className="structured-branch"><GitBranch size={14} />
              <span>{state.invalid ? 'Only when … (the condition needs attention)' : `Only when ${props.describeCondition(state.condition, conditionVariables) ?? state.description ?? state.condition}`}</span></div> : null}
            {(state.builtIn ?? []).map((rule) => <div key={rule.label} className="structured-branch is-built-in" title={`${rule.label}: a rule of the plugin's own`}><Lock size={14} />
              <span>{`Only when ${props.describeCondition(rule.condition, conditionVariables) ?? rule.condition}`}</span></div>)}
            {state.skipped ? <div className="structured-branch is-skipped"><SkipForward size={14} /><span>Skipped for this sample event</span></div> : null}
            <PreviewBlocks blocks={stage.steps!.preview} source={previewSource(row, rowBase, props.displayCapabilities ?? props.capabilities, props.variables, props.sample, token, variableSets)} />
            {/* 12-10 (USER): the answer's variable, as a built-in step shows what it gives. */}
            {token ? <div className="structured-provides"><BodyText type="secondary">Gives</BodyText>
              <Tag className="structured-variable-chip" title={`Later conditions and texts use the answer as {${token}}`}><small>{`{${token}}`}</small></Tag></div> : null}
          </div>
          {tools.jump ? jumps.map(([answer,dest])=>{
            if(!dest)return null;
            const index=rows.findIndex(candidate=>candidate[list.idPath]===dest);
            return <Button key={answer} size="small" variant="text" disabled={index<0}
              onClick={()=>{setFolded(new Set());props.onSelect({stage:stage.id,step:index});
                requestAnimationFrame(()=>document.querySelector<HTMLElement>(`[data-step-position='${JSON.stringify([stage.id,index])}']`)?.focus());}}>
              {answer?answer+' → ':''}Go to {dest===tools.review?'Review':String(rows[index]?.[list.labelPath]??dest)}
            </Button>;
          }):null}
          {props.narrowEditor && selected && !(list.fieldGroups?.length && props.openRow) ? <div className="structured-timeline-inline-editor">{props.narrowEditor}</div> : null}
        </li>;
  };
  const renderNodes = (nodes: readonly StructuredBranchNode[], arm: string | undefined): ReactNode[] => nodes.map((node) => node.kind === 'entry'
    ? renderEntry(node.entry, node.position, arm) : renderBranch(node));
  const renderBranch = (node: Extract<StructuredBranchNode, { kind: 'branch' }>): ReactNode => {
    const { branch } = node;
    const subject = variableFor(branch.on);
    const trigger=rows.find(row=>String(row[list!.idPath]).replaceAll('-','_')===branch.on);
    const rest=asRows(trigger?.[stringValue(tools.choices)]).map(c=>stringValue(c[stringValue(tools.choiceLabel)])).filter(value=>value&&!branch.arms.some(a=>a.values.includes(value)));
    const subjectLabel = (trigger?String(trigger[list!.labelPath]):undefined)??subject?.label ?? (branch.on ? `{${branch.on}}` : '');
    const selectedBranch = props.active && props.selection.branch === branch.id;
    const next = nextAfter(node);
    // Every path goes on to the same step, so it is said once, under the paths (12-11: a line per path was noise).
    const then = next === undefined ? undefined : next === null ? `After this branch, the ${list!.noun.toLowerCase()}s end` : `After this branch: ${entryLabel(next)}`;
    // Nested paths take the next colours, so a path inside "Um dia" never shares its colour.
    const depth = branch.in && branching ? structuredBranchPath(branching.branches, branch.in).length : 0;
    return <li key={`branch:${branch.id}`} className="structured-step-entry is-branch">
      <section className={`structured-branch-block${selectedBranch ? ' is-selected' : ''}`} aria-label={`Branch on ${subjectLabel || 'an answer'}`}>
        <div className="branch-local-head">
        <button type="button" className="structured-branch-head" aria-pressed={selectedBranch} onClick={() => props.onSelect({ stage: stage.id, branch: branch.id })}>
          <GitBranch size={16} aria-hidden />
          <span className="structured-branch-title">{subjectLabel ? <>Depends on <strong>{subjectLabel}</strong></> : 'Conditional branch'}</span>
        </button>
        <Button size="small" aria-expanded={!folded.has(branch.id)} onClick={() => {
          const next = new Set(folded);
          if (next.has(branch.id)) next.delete(branch.id);
          else next.add(branch.id);
          setFolded(next);
        }}>{folded.has(branch.id) ? 'Expand' : 'Collapse'}</Button>
        </div>
        {props.narrowEditor && selectedBranch ? <div className="structured-timeline-inline-editor">{props.narrowEditor}</div> : null}
        {!folded.has(branch.id) && node.arms.map((arm, index) => {
          const definition = branch.arms.find((candidate) => candidate.id === arm.id);
          const values = describeArmValues(definition?.values ?? [], subject);
          let rule: string | undefined;
          if (definition?.when !== undefined) {
            try { rule = definition.when ? describeTemplatePredicate(parseTemplatePredicate(definition.when), props.variables) : 'Set a rule'; }
            catch { rule = 'Check this rule'; }
          }
          const label = arm.otherwise ? tools.choices ? ['Otherwise',...rest].join(' · ') : 'Else' : rule ? `${index ? 'Else If' : 'If'} ${rule}` : index > 0 && values.startsWith('If ') ? `Else If ${values.slice(3)}` : values;
          const condition = branching ? structuredRowBranchCondition(branching.branches, arm.id) : undefined;
          let taken: boolean | undefined;
          if (testing!==undefined && branching) taken=structuredBranchPath(branching.branches,branching.rowArm(testing)).includes(arm.id);
          else if (condition) { try { taken = evaluateTemplatePredicate(parseTemplatePredicate(condition), sampleValues,
            Object.fromEntries(Object.entries(sampleValues).map(([key, value]) => [key, String(value)]))); } catch { taken = undefined; } }
          return <section key={arm.id} className={`structured-branch-arm${taken === false ? ' is-not-taken' : ''}`} data-tone={arm.otherwise ? 'otherwise' : String((index + depth * 2) % 4)}
            aria-label={label}>
            <div className="structured-branch-arm-head">
              <span className="structured-branch-arm-label">{label}</span>
              {taken === true ? <Tag className="structured-branch-taken" title={testing===undefined?'The sample event takes this path':'Current question'}>{testing===undefined?'Sample event':'Active path'}</Tag> : null}
            </div>
            <ol className="structured-branch-arm-steps">
              {renderNodes(arm.nodes, arm.id)}
              {choosing ? null : <li className="structured-step-entry"><InsertHere onClick={() => insert(undefined, arm.id)} noun={list!.noun} label={`Add ${list!.noun.toLowerCase()} to this path`} /></li>}
            </ol>
          </section>;
        })}
        {then ? <div className="structured-branch-end"><CornerDownRight size={14} aria-hidden /><span>End If · {then}</span></div> : <div className="structured-branch-end">End If</div>}
      </section>
    </li>;
  };
  const head = <>
    <span className="structured-stage-icon">{stage.icon ? <StageIcon icon={stage.icon} /> : fixed ? <Lock size={14} aria-hidden /> : null}</span>
    <span className="structured-stage-title">{stage.title}</span>
    {fixed ? <Tag title="The plugin does this step itself; there is nothing to set here.">Built in</Tag>
      : props.placed ? <Tag title={props.placed.entry.fixed ? 'A step of the plugin\'s own: it stays where it is.'
        : 'A step of the plugin\'s own: move it among the others; it cannot be removed.'}>Built in</Tag> : null}
    {off ? <Tag>Off</Tag> : null}
    {stageIssues ? <span className="pref-error">{stageIssues} {stageIssues === 1 ? "issue" : "issues"}</span> : null}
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
    {stage.help && (props.active || fixed) ? <BodyText type="secondary" className="structured-stage-help">{stage.help}</BodyText> : null}
    {placedState?.condition ? <div className="structured-branch is-built-in" title="A rule of the plugin's own"><Lock size={14} />
      <span>{placedState.invalid ? 'Only when … (the plugin\'s rule cannot be read)' : `Only when ${props.describeCondition(placedState.condition) ?? placedState.description ?? placedState.condition}`}</span></div> : null}
    {placedState?.skipped ? <div className="structured-branch is-skipped"><SkipForward size={14} /><span>Skipped for this sample event</span></div> : null}
    <div className="structured-stage-body" onClick={select}><PreviewBlocks blocks={stage.preview} source={stageSource} /></div>
    {/* Core API 0.3.80: what this step gives later texts (a built-in step's answer), by label with its {name}. */}
    {stage.provides?.length ? <div className="structured-provides"><BodyText type="secondary">Gives</BodyText>
      {stage.provides.map((name) => {
        const variable = props.variables.find((candidate) => candidate.token === name);
        return <Tag key={name} className="structured-variable-chip" title={variable ? `${variable.label}: {${name}}` : `{${name}}`}>
          {variable?.label ?? name} <small>{`{${name}}`}</small></Tag>;
      })}</div> : null}
    {stage.steps && list ? <ol className="structured-steps">
      {rows.length > 1 && !choosing ? <li className="structured-step-entry structured-selection-start">
        <Button size="small" variant="text" icon={<ListChecks size={14} />} onClick={() => { setChoosing(true); props.onSelect({ stage: stage.id }); }}>
          {`Select several ${list.noun.toLowerCase()}s`}</Button></li> : null}
      {tree?.issues.length ? <li className="structured-step-entry"><Alert tone="warning" withIcon title="The branches need attention" detail={tree.issues.join(' ')} /></li> : null}
      {tree ? renderNodes(tree.nodes, undefined) : sequence.entries.map((entry, position) => renderEntry(entry, position, undefined))}
      {choosing ? null : lastSlot === sequence.entries.length ? <li className="structured-step-entry"><InsertHere onClick={() => insert(lastSlot)} noun={list.noun} last /></li>
        : stage.steps!.insertable && slots.last === sequence.entries.length
          ? <li className="structured-step-entry"><InsertHere onClick={() => insert(sequence.entries.length)} noun={list.noun} /></li> : null}
      {choosing ? <li className="structured-selection-bar" role="toolbar" aria-label={`Selected ${list.noun.toLowerCase()}s`}>
        <BodyText strong className="structured-selection-count" aria-live="polite">{chosen.size ? `${chosen.size} selected` : `Tap ${list.noun.toLowerCase()}s to select them`}</BodyText>
        <span className="structured-selection-actions">
          {list.orderable ? <>
            <Button size="small" icon={<ArrowUp size={16} />} aria-label="Move the selected up" title="Move up" disabled={!chosenUp} onClick={() => chosenUp && props.onChange(chosenUp)} />
            <Button size="small" icon={<ArrowDown size={16} />} aria-label="Move the selected down" title="Move down" disabled={!chosenDown} onClick={() => chosenDown && props.onChange(chosenDown)} />
          </> : null}
          {branching && branching.branches.length ? <ComboBox size="small" className="structured-selection-path" placeholder="Move to path…" value={null} disabled={!chosen.size}
            aria-label="Move the selected to a path" menuWidth={false}
            options={[{ value: '', label: 'Not in a branch' }, ...branching.branches.flatMap((branch) => {
              const subject = variableFor(branch.on);
              const prefix = structuredBranchPath(branching.branches, branch.in).map(() => '· ').join('');
              const head = subject?.label ?? (branch.on ? `{${branch.on}}` : 'a new branch');
              return [...branch.arms.map((arm, index) => ({ value: arm.id, label: `${prefix}${head} → ${arm.values.length ? describeArmValues(arm.values, subject) : `Path ${index + 1}`}` })),
                ...(branch.otherwise ? [{ value: branch.otherwise.id, label: `${prefix}${head} → Otherwise` }] : [])];
            })]}
            onChange={(arm: string) => { const placed = placeRowsInArm(stage, props.item, chosen, arm || undefined); if (placed) props.onChange(placed); }} /> : null}
          {branching ? <Button size="small" icon={<GitBranch size={16} />}
            disabled={!wrapRowsInBranch(stage, props.item, chosen)}
            onClick={() => {
              const wrapped = wrapRowsInBranch(stage, props.item, chosen);
              if (!wrapped) return;
              props.onChange(wrapped.item);
              stopChoosing();
              props.onSelect({ stage: stage.id, branch: wrapped.branchId });
            }}>Wrap in If</Button> : null}
          <Button size="small" icon={<Copy size={16} />} disabled={!chosen.size}
            onClick={() => { const copied = copyRows(stage, props.item, chosen, reservedTokens(), props.savedItem); if (copied) { props.onChange(copied.item); setChosenIds(new Set(copied.ids)); } }}>Copy</Button>
          <ConfirmAction confirm={{ label: "Delete", onPress: deleteChosen, destructive: true }} title={`Delete ${chosen.size} ${chosen.size === 1 ? list.noun.toLowerCase() : `${list.noun.toLowerCase()}s`}?`}
            disabled={!chosen.size || rows.length - chosen.size < (list.minItems ?? 0)}>
            <Button size="small" destructive icon={<Trash2 size={16} />} disabled={!chosen.size || rows.length - chosen.size < (list.minItems ?? 0)}>Delete</Button>
          </ConfirmAction>
          <Button size="small" variant="text" icon={<X size={16} />} onClick={stopChoosing}>Done</Button>
        </span>
      </li> : null}
    </ol> : null}
  </article>;
}

/** A path's answers, as members see them: "If Yes", "If Rocha or Plástico". */
export function describeArmValues(values: readonly (string | number | boolean)[], subject: CapabilityVariable | undefined): string {
  if (!values.length) return 'Choose the answers for this path';
  const shown = values.map((value) => typeof value === 'boolean' ? (value ? 'Yes' : 'No')
    : subject?.options?.find((option) => option.value === String(value))?.label ?? String(value));
  return `If ${shown.length > 1 ? `${shown.slice(0, -1).join(', ')} or ${shown.at(-1)}` : shown[0]}`;
}

function InsertHere(props: { onClick(): void; noun: string; last?: boolean; label?: string | undefined }): ReactElement {
  return <Button className={`structured-insert${props.last ? ' is-last' : ''}`} size="small" variant={props.last ? 'dashed' : 'text'} icon={<Plus size={14} />}
    onClick={(event) => { event.stopPropagation(); props.onClick(); }}>{props.label ?? (props.last ? `Add ${props.noun.toLowerCase()}` : `Add ${props.noun.toLowerCase()} here`)}</Button>;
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
        <div className="structured-question-kicker"><BodyText type="secondary">{props.list.noun} {props.index + 1}</BodyText>
          <span role="status">{editor?.loadingFields ? 'Loading choices…' : ''}</span></div>
        <Heading level={5}>{props.label}</Heading>
        {variable && (variableGroup || props.children) ? <Button variant="link" size="small" className="structured-inspector-token"
          aria-label={`Edit answer variable ${variable}`} onClick={() => {
            if (variableGroup) setSelected(variableGroup.key);
            if (variablePath) editor?.revealField?.(capabilityKey([...props.path, ...variablePath.split('.')]));
          }}>{`{${variable}}`}</Button> : null}
      </div>
      {props.remove}
    </header>
    {editor?.retryFields ? <div role="status">Fields and choices could not be loaded. <Button variant="link" onClick={editor.retryFields}>Retry</Button></div> : null}
    {props.children ?? <WorkspaceTabs label="Inspector section" {...(active ? { value: active } : {})} onValueChange={setSelected} size="small" className="structured-inspector-tabs"
      views={groups.map(group => ({ key: group.key, label: group.label, children:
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
  const branching = branchInfo(stage, props.item);
  const conditionField = list?.fields.find(field => field.kind === 'condition');
  const conditionVariablesAt = (rowIndex: number | undefined) => rowIndex !== undefined && conditionField && stage.steps
    ? props.capabilities.get(capabilityKey([...fieldProps.textPath, ...stage.steps.list.split('.'), rowIndex, ...conditionField.path.split('.')]))?.variables : undefined;
  const selectedBranch = branching && props.selection.stage === stage.id && props.selection.branch
    ? branching.branches.find(branch => branch.id === props.selection.branch) : undefined;
  if (list && branching && selectedBranch) {
    const armIds = new Set(structuredBranchArmIds(selectedBranch));
    const inArm = (index: number, arm?: string) => structuredBranchPath(branching.branches, branching.rowArm(index)).some(id => arm ? id === arm : armIds.has(id));
    const first = stepsSequence(stage, props.item).entries.find(entry => entry.kind === 'row' && inArm(entry.index));
    const above = moveBranchBlock(stage, props.item, selectedBranch.id, -1);
    const below = moveBranchBlock(stage, props.item, selectedBranch.id, 1);
    const condition = list.fields.find(field => field.kind === 'condition');
    const indices = branching.rows.flatMap((_, index) => inArm(index) ? [index] : []);
    const rowIndex = indices[0];
    const arm = rowIndex !== undefined ? branching.rowArm(rowIndex) : undefined;
    const when = arm && structuredBranchArmIds(selectedBranch).includes(arm)
      ? structuredBranchArmCondition(selectedBranch, arm) : undefined;
    const convert = condition && when && rowIndex !== undefined && indices.length === 1 &&
      !branching.branches.some(child => child.in && armIds.has(child.in)) ? () => {
        const next = removeBranch(stage, props.item, selectedBranch.id);
        const updated = asRows(structuredGet(next, stage.steps!.list));
        const current = String(structuredGet(updated[rowIndex]!, condition.path) ?? '');
        updated[rowIndex] = structuredSet(updated[rowIndex]!, condition.path,
          current && current !== when ? `(${when}) && (${current})` : when);
        props.onChange(structuredSet(next, stage.steps!.list, updated));
        props.onSelect({ stage: stage.id, step: rowIndex });
      } : undefined;
    return <BranchInspector maxArms={props.item.flowTools?10:undefined} onInline={convert} key={selectedBranch.id} branch={selectedBranch} branches={branching.branches} noun={list.noun}
      variables={(first?.kind === 'row' ? conditionVariablesAt(first.index) : undefined) ?? props.variables}
      rowCount={arm => branching.rows.filter((_row, index) => inArm(index, arm)).length}
      onMoveUp={above ? () => props.onChange(above) : undefined}
      onMoveDown={below ? () => props.onChange(below) : undefined}
      onChange={next => props.onChange(updateBranch(stage, props.item, next))}
      onRemove={() => { props.onChange(removeBranch(stage, props.item, selectedBranch.id)); props.onSelect({ stage: stage.id }); }} />;
  }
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
    const remove = <Button size="small" destructive icon={<Trash2 size={14} />} aria-label={`Remove ${list.noun.toLowerCase()}`}
      disabled={rows.length <= (list.minItems ?? 0)}
      onClick={() => props.removeRow({ listPath: listPath.split('.'), index: step, row, item: list, parentRow: props.item, listName: listPath })}>Remove</Button>;
    const condition = list.fields.find(field => field.kind === 'condition');
    const tools=asRecord(props.item.flowTools);
    const choices=asRows(row[stringValue(tools.choices)]).map(c=>stringValue(c[stringValue(tools.choiceLabel)]).trim()).filter(Boolean);
    const on=rowId.replaceAll('-','_');
    const source=branching?.branches.find(b=>b.on===on && b.in===branching.rowArm(step));
    const follow=(value:string)=>{
      if(!branching)return;
      const used=branching.branches.flatMap(b=>[b.id,...structuredBranchArmIds(b)]);
      const id=source?.id??structuredSlug('branch',used);
      const arm=structuredSlug(id+' path',used);
      const branch:StructuredBranch=source??{id,on,in:branching.rowArm(step),arms:[],otherwise:{id:structuredSlug(id+' otherwise',used)}};
      const next={...branch,arms:[...branch.arms,{id:arm,values:[value]}]};
      const updated=source?updateBranch(stage,props.item,next):structuredSet(props.item,branching.spec.path,[...branching.branches,next]);
      const added=insertRowInArm(stage,updated,newRow(list,rows),arm,source?undefined:step+1);
      props.onChange(added.item);
      props.onSelect({stage:stage.id,step:added.rowIndex});
    };
    const jump=stringValue(tools.jump);
    const roles = <>
      {branching && tools.choices && row[stringValue(tools.type)]===tools.choiceType ? choices.map(value=>{
        const linked=source?.arms.some(a=>a.values.includes(value));
        return <Button key={value} size="small" disabled={!!asRecord(row[stringValue(tools.routes)])[value]}
          onClick={()=>linked && source?props.onSelect({stage:stage.id,branch:source.id}):follow(value)}>
          {value} · {linked?'Edit path':'+ Follow-up'}
        </Button>;
      }):null}
      {jump?<label>After this step<ComboBox value={stringValue(row[jump])}
        options={[{value:'',label:'Continue normally'},...rows.slice(step+1).filter(r=>!branching?.armOf(r)||branching.armOf(r)===branching.armOf(row))
          .map(r=>({value:String(r[list.idPath]),label:'Go to '+String(r[list.labelPath])})),{value:stringValue(tools.review),label:'Go to review'}]}
        onChange={(v:string)=>setRows(rows.map((r,i)=>i===step?{...row,[jump]:v}:r))}/></label>:null}
      {branching ? <RowPathSelect branches={branching.branches} arm={branching.armOf(row)} variables={conditionVariablesAt(step) ?? props.variables}
        describe={describeArmValues} onChange={arm => {
          const placed = placeRowInArm(stage, props.item, step, arm);
          if (!placed) return;
          props.onChange(placed.item);
          props.onSelect({ stage: stage.id, step: placed.rowIndex });
        }} /> : null}
      <RowRoleSwitches fields={declaredRoles.filter(f => !f.rowRole?.flagPath && fieldVisible(f, props.item))} item={props.item} row={row}
        onChange={props.onChange} variables={condition ? props.capabilities.get(capabilityKey([...rowPath, ...condition.path.split('.')]))?.variables : undefined} />
    </>;
    if (list.fieldGroups?.length || list.editorGroups?.length) return <RowInspector key={capabilityKey(rowPath)} list={list} row={row} index={step}
      path={rowPath} label={label} roles={roles} remove={remove} renderFields={rowFields}>
      {list.fieldGroups?.length ? <GroupedRowFields {...rowProps} item={list} firstGroupExtra={roles} /> : undefined}
    </RowInspector>;
    return <Space direction="vertical" size="middle" className="full-width">
      <div className="structured-editor-head">
        <Heading level={5}>{list.noun} {step + 1}: {label}</Heading>{remove}
      </div>
      {variableField ? <div className="structured-row-variable">{rowFields([{ ...variableField, advanced: false, label: 'Answer variable' }])}</div> : null}
      {roles}
      {rowFields(variableField ? list.fields.filter((field) => field !== variableField) : list.fields)}
    </Space>;
  }
  const enabledField = stage.enabledPath ? stage.fields.find((field) => field.path === stage.enabledPath) : undefined;
  const fields: StructuredField[] = stage.fields.filter((field) => !field.rowRole?.flagPath && field !== enabledField && !(stage.steps && field.path === stage.steps.list));
  return <RequiresGate requires={stage.requires}><Space direction="vertical" size="middle" className="full-width">
    <div className="structured-editor-head">
      <Heading level={5}>{stage.title}</Heading>
      {stage.enabledPath ? <Space><Switch aria-label={enabledField?.label ?? `${stage.title} on`} checked={structuredGet(props.item, stage.enabledPath) === true}
        onChange={(next) => props.onChange(structuredSet(props.item, stage.enabledPath!, next))} />
        <BodyText>{enabledField?.label ?? 'On'}</BodyText></Space> : null}
    </div>
    {stage.help ? <BodyText type="secondary">{stage.help}</BodyText> : null}
    {list ? <BodyText type="secondary">Select a step in the timeline to edit it, or add one where it belongs.</BodyText> : null}
    <FieldGroup {...fieldProps} fields={fields} />
    <StagePicture stage={stage.id}/>
    {props.panel(stage.panel)}
  </Space></RequiresGate>;
}

function StagePicture({stage}:{stage:string}) {
  const picture=useContext(PictureContext);
  return picture?.stage===stage?<>{picture.picker}</>:null;
}
