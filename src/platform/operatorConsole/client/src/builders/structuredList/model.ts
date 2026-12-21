/**
 * The pure part of generic.structured-list.v1: drafts, where each field of a draft sits, readable issues, the sample
 * event that drives previews, step branches, row roles, ids made from labels, and the uses of a row its texts make.
 * No React here, so all of it is tested in node.
 */
import {
  structuredGet, structuredLayoutFields, structuredPrune, structuredSequence, structuredSequenceRemoveRow, structuredSet, structuredSlug, structuredTemplate,
  type StructuredField, type StructuredItem, type StructuredListLayout, type StructuredOption, type StructuredSequenceEntry, type StructuredStage
} from '../../../../../../../packages/plugin-sdk/src/structured-list';
import {
  describeTemplatePredicate, evaluateTemplatePredicate, parseTemplatePredicate, previewTemplateFragment, renderValueTemplate,
  simplifyTemplatePredicateSource, simplifyValueTemplateForRemoval, templatePredicateTokens, templatePredicateUsesValue, validateTemplatePredicateIssues,
  validateValueTemplate, valueTemplateUsesRemoval,
  type TemplateConditionVariable, type TemplateScalar, type ValueTemplateDefinition, type ValueTemplateRemoval
} from '../../../../../../../packages/plugin-sdk/src/templates';
import { isLocalizedText } from '../../../../../../../packages/plugin-sdk/src/configured-text';
import type { DateField } from '../../components/templateDates';
import { markStandIn, standsIn } from '../../components/standIn';
import type { TextEditorCapabilities } from '../ConfiguredMessagesBuilder';

export type Item = Record<string, unknown>;
export type Path = Array<string | number>;
export type Capabilities = Map<string, TextEditorCapabilities & { path: Path }>;
/** Capability variables may name the palette group they belong to (Answers, Event, Group, ...). */
export type CapabilityVariable = TemplateConditionVariable & { group?: string | undefined };

const asRows = (value: unknown): Item[] => Array.isArray(value) ? value.map((row) => row && typeof row === 'object' && !Array.isArray(row) ? row as Item : {}) : [];
const idOf = (row: Item, idPath: string) => String(structuredGet(row, idPath) ?? '');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The capabilities answer keys texts by their configuration path; as GenericConfiguredMessagesBuilder's textPathKey. */
export const capabilityKey = (path: ReadonlyArray<string | number>) => JSON.stringify(path.map((part) => String(part)));

// ---------------------------------------------------------------------------------------------------------------
// Drafts (12-09 #345): unsaved edits survive saves made elsewhere and leaving the page.

/** Keep unsaved edits when the saved list changes elsewhere: untouched fields take the new value. */
export function rebaseItems(draft: Item[], before: Item[], after: Item[], idPath: string): Item[] {
  const id = (item: Item) => idOf(item, idPath);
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

/** An edit saves the whole control. Carry unopened entries through with their original stored fields and translations. */
export function prepareListForSave(draft: readonly Item[], source: readonly Item[], stored: readonly Item[], idPath: string, fields: readonly StructuredField[]): Item[] {
  const savedIndices = new Map(source.map((row, index) => [idOf(row, idPath), index]));
  return draft.map(row => {
    const index = savedIndices.get(idOf(row, idPath));
    if (index !== undefined && same(row, source[index])) return stored[index] ?? row;
    return structuredPrune(row, fields);
  });
}

/** Drafts that have not saved yet outlive the editor, so leaving the page and coming back keeps them. */
const keptDrafts = new Map<string, { draft: Item[]; saved: Item[] }>();

export function keptListDraft(key: string, saved: Item[], idPath: string): Item[] {
  const kept = keptDrafts.get(key);
  return kept ? rebaseItems(kept.draft, kept.saved, saved, idPath) : saved;
}

export function keepListDraft(key: string, draft: Item[], saved: Item[]): void {
  if (same(draft, saved)) keptDrafts.delete(key);
  else keptDrafts.set(key, { draft, saved });
}

/** New entries in the draft: a new item, or a new row in one of its lists. Their IDs are fixed once saved, so they wait for Save. */
export function unsavedEntries(draft: Item[], saved: Item[], item: Pick<StructuredItem, 'idPath' | 'fields'>): number {
  return draft.reduce((count, row) => {
    const before = saved.find((old) => idOf(old, item.idPath) === idOf(row, item.idPath));
    if (!before) return count + 1;
    return count + item.fields.reduce((nested, field) => field.kind === 'list' && field.item
      ? nested + unsavedEntries(asRows(structuredGet(row, field.path)), asRows(structuredGet(before, field.path)), field.item)
      : nested, 0);
  }, 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Fields

export interface ListPermission { action: string; title: string; description: string; members: Array<{ id: string; label: string; path: string; allowed: boolean }>; }

/** One entry per permission: items that share an action share its entry. */
export function listPermissions(layout: StructuredListLayout, items: Item[]): ListPermission[] {
  const rows = new Map<string, ListPermission & { names: string[]; field: string }>();
  for (const field of structuredLayoutFields(layout)) {
    if (field.kind !== 'permission' || !field.action) continue;
    for (const item of items) {
      const action = structuredTemplate(field.action, item);
      if (!action) continue;
      const id = idOf(item, layout.item.idPath);
      const label = String(structuredGet(item, layout.item.labelPath) || id);
      const row = rows.get(action) ?? { action, title: '', description: field.help ?? '', members: [], names: [], field: field.label };
      row.names.push(label);
      if (field.memberAccessPath) row.members.push({ id, label, path: field.memberAccessPath, allowed: structuredGet(item, field.memberAccessPath) === true });
      rows.set(action, row);
    }
  }
  return [...rows.values()].map(({ names, field, ...row }) => ({ ...row, title: `${names.join(', ')} · ${field}` }));
}

export function fieldVisible(field: StructuredField, item: Item): boolean {
  if (!field.visibleWhen) return true;
  const current = structuredGet(item, field.visibleWhen.path);
  return field.visibleWhen.values.some((value) => value === current || String(value) === String(current ?? ''));
}

/** Everyday fields first; the ones marked `advanced` (and visible now) wait in one closed group. */
export function splitAdvanced(fields: readonly StructuredField[], item: Item): { everyday: StructuredField[]; advanced: StructuredField[] } {
  return { everyday: fields.filter((field) => !field.advanced), advanced: fields.filter((field) => field.advanced && fieldVisible(field, item)) };
}

const matches = (where: { path: string; values: ReadonlyArray<string | number | boolean> } | undefined, row: Item) =>
  !where || where.values.some((value) => value === structuredGet(row, where.path) || String(value) === String(structuredGet(row, where.path) ?? ''));

/** A select's options: fixed, or the rows of one of the item's lists (v2: only rows matching `where`). */
export function optionsFor(field: StructuredField, item: Item): StructuredOption[] {
  if (field.options) return field.options;
  if (!field.optionsFrom) return [];
  const from = field.optionsFrom;
  return asRows(structuredGet(item, from.list)).filter((row) => matches(from.where, row)).map((row) => {
    const value = String(structuredGet(row, from.value) ?? '');
    return { value, label: String(structuredGet(row, from.label ?? from.value) || value) };
  }).filter((option) => option.value);
}

/**
 * v2 rowRole: the selects drawn as a one-of-a-kind switch on the rows of `list`. With `item`, only those its visibleWhen
 * shows (Core API 0.3.82: "Gives the event's place" only while the place comes from an answer).
 */
export function rowRoleFields(fields: readonly StructuredField[], list: string, item?: Item): StructuredField[] {
  return fields.filter((field) => field.rowRole && field.kind === 'select' && field.optionsFrom?.list === list && (!item || fieldVisible(field, item)));
}

export function rowRoleEligible(field: StructuredField, row: Item): boolean {
  return matches(field.optionsFrom?.where, row) && Boolean(structuredGet(row, field.optionsFrom!.value));
}

export function rowRoleHeld(item: Item, field: StructuredField, row: Item): boolean {
  const from = field.optionsFrom!;
  const flag = field.rowRole?.flagPath;
  if (flag && asRows(structuredGet(item, from.list)).some(r => typeof structuredGet(r, flag) === 'boolean')) {
    return structuredGet(row, flag) === true;
  }
  return String(structuredGet(item, field.path) ?? '') === String(structuredGet(row, from.value) ?? '');
}

export function setRowRole(item: Item, field: StructuredField, row: Item, on: boolean): Item {
  const from = field.optionsFrom!;
  const value = String(structuredGet(row, from.value) ?? '');
  const flag = field.rowRole?.flagPath;
  if (flag) {
    const rows = asRows(structuredGet(item, from.list));
    const index = rows.indexOf(row);
    if (index < 0 || !rowRoleEligible(field, row) || !fieldVisible(field, item)) return item;
    const legacy = !rows.some(r => typeof structuredGet(r, flag) === 'boolean');
    const previous = structuredGet(item, field.path);
    return structuredSet(item, from.list, rows.map((r, i) => {
      if (i === index) return structuredSet(r, flag, on);
      if (legacy && previous && structuredGet(r, from.value) === previous) return structuredSet(r, flag, true);
      return r;
    }));
  }
  if (on) return structuredSet(item, field.path, value);
  return String(structuredGet(item, field.path) ?? '') === value ? structuredSet(item, field.path, '') : item;
}

// ---------------------------------------------------------------------------------------------------------------
// Ids (v2 idFrom): a new row's id is made from its label and follows it until saved.

function legacyId(rows: Item[], idPath: string, base: string): string {
  const taken = new Set(rows.map((row) => idOf(row, idPath)));
  let n = rows.length + 1;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

const nounSlug = (noun: string) => structuredSlug(noun, []);

/** A new row for `item` among `siblings`, with a unique id. */
export function newRow(item: Pick<StructuredItem, 'idPath' | 'idFrom' | 'newItem' | 'noun'>, siblings: Item[], legacyBase?: string): Item {
  const row = structuredClone(item.newItem) as Item;
  const taken = siblings.map((sibling) => idOf(sibling, item.idPath));
  const id = item.idFrom
    ? structuredSlug(String(structuredGet(row, item.idFrom) ?? ''), taken, nounSlug(item.noun))
    : legacyId(siblings, item.idPath, legacyBase ?? nounSlug(item.noun));
  return structuredSet(row, item.idPath, id);
}

/** After an edit of an unsaved row: while its id is still the one made from its label, it follows the label. */
export function followIdFrom(before: Item, after: Item, item: Pick<StructuredItem, 'idPath' | 'idFrom' | 'noun'>, siblings: Item[], saved: boolean): Item {
  if (!item.idFrom || saved) return after;
  const label = (row: Item) => String(structuredGet(row, item.idFrom!) ?? '');
  if (label(before) === label(after)) return after;
  const taken = siblings.map((sibling) => idOf(sibling, item.idPath)).filter((id) => id !== idOf(before, item.idPath));
  const current = idOf(after, item.idPath);
  if (current && current !== structuredSlug(label(before), taken, nounSlug(item.noun))) return after;
  return structuredSet(after, item.idPath, structuredSlug(label(after), taken, nounSlug(item.noun)));
}

// ---------------------------------------------------------------------------------------------------------------
// Where each field of a draft item sits: its path from the configuration root and the stage or step drawing it.

export interface RowRef { list: string; index: number; item: StructuredItem; row: Item }
export interface FieldSite {
  field: StructuredField;
  /** [configPath, itemIndex, ...]: the path of the value in the configuration (texts end before '$text'). */
  dataPath: Path;
  /** The object the field's path is read from: the item, or a row of one of its lists. */
  owner: Item;
  /** Rows from the item inwards. */
  rows: RowRef[];
  /** Timeline stage id, or `section-<n>` in a form. */
  group: string;
  /** The timeline step (row index of the stage's steps list) drawing it, if any. */
  step?: number | undefined;
  branch?: string | undefined;
  visible: boolean;
  /** Core API 0.3.80: a `shared` field (the same for every item): `dataPath` is from the configuration root, `owner` the root. */
  shared?: boolean | undefined;
}

/**
 * Core API 0.3.80 `option-values`: each answer's text is a row { option, template }; its text is checked, located and
 * offered variables like any template, as this item's one field.
 */
export const OPTION_VALUE_TEMPLATE: StructuredField = { path: 'template', label: 'Text', kind: 'template' };
export const OPTION_VALUE_ITEM: StructuredItem = { idPath: 'option', labelPath: 'option', noun: 'Answer', newItem: { option: '', template: '' }, fields: [OPTION_VALUE_TEMPLATE] };

/** A timeline's settings section, as a site group: `settings-<n>` (drawn above the timelines, always open). */
export const settingsGroupId = (index: number): string => `settings-${index}`;
export const isSettingsGroup = (group: string): boolean => /^settings-\d+$/u.test(group);

/** Whether a stage is drawn for this item (Core API 0.3.76 visibleWhen). */
export function stageVisible(stage: StructuredStage, item: Item): boolean {
  return !stage.visibleWhen || stage.visibleWhen.values.some((value) => value === structuredGet(item, stage.visibleWhen!.path));
}

export function viewGroups(layout: StructuredListLayout): Array<{ id: string; title: string; fields: StructuredField[]; stage?: StructuredStage }> {
  const view = layout.view as StructuredListLayout['view'] | undefined;
  return view?.kind === 'timeline'
    ? [...(view.settings ?? []).map((section, index) => ({ id: settingsGroupId(index), title: section.title, fields: section.fields })),
      ...view.stages.map((stage) => ({ id: stage.id, title: stage.title, fields: stage.fields, stage }))]
    : (view?.sections ?? layout.sections).map((section, index) => ({ id: `section-${index}`, title: section.title, fields: section.fields }));
}

/** `shared`: the configuration root as edited (source wording), where `shared` fields are read. */
export function fieldSites(layout: StructuredListLayout, item: Item, itemIndex: number, configPath: string, shared: Item = {}): FieldSite[] {
  const sites: FieldSite[] = [];
  const visit = (field: StructuredField, owner: Item, base: Path, rows: RowRef[], group: string, step: number | undefined, visible: boolean, stepsList?: string) => {
    const shown = visible && fieldVisible(field, owner);
    const dataPath = [...base, ...field.path.split('.')];
    sites.push({ field, dataPath, owner, rows, group, step, visible: shown, ...(field.shared ? { shared: true } : {}) });
    if (field.kind === 'option-values') {
      asRows(structuredGet(owner, field.path)).forEach((row, index) => visit(OPTION_VALUE_TEMPLATE, row, [...dataPath, index],
        [...rows, { list: field.path, index, item: OPTION_VALUE_ITEM, row }], group, step, shown));
      return;
    }
    if (field.kind !== 'list' || !field.item) return;
    asRows(structuredGet(owner, field.path)).forEach((row, index) => {
      const nextStep = step ?? (rows.length === 0 && stepsList === field.path ? index : undefined);
      for (const child of field.item!.fields) visit(child, row, [...dataPath, index], [...rows, { list: field.path, index, item: field.item!, row }], group, nextStep, shown);
    });
  };
  for (const group of viewGroups(layout)) {
    const shown = !group.stage || stageVisible(group.stage, item);
    for (const field of group.fields) {
      if (field.shared) visit(field, shared, [], [], group.id, undefined, shown);
      else visit(field, item, [configPath, itemIndex], [], group.id, undefined, shown, group.stage?.steps?.list);
    }
    // Core API 0.3.82: the order of built-in steps among the rows belongs to the steps stage (an issue about it lands there).
    const builtIns = group.stage?.steps?.builtIns;
    if (builtIns) {
      sites.push({ field: { path: builtIns.orderPath, label: `${group.title}: order`, kind: 'string-list' }, dataPath: [configPath, itemIndex, ...builtIns.orderPath.split('.')],
        owner: item, rows: [], group: group.id, step: undefined, visible: shown });
    }
  }
  return sites;
}

// ---------------------------------------------------------------------------------------------------------------
// Issues: refused saves and the editor's own check, each placed on its field.

export interface ServerIssue { path: Path; message: string }
export interface DraftIssue {
  message: string;
  itemIndex?: number | undefined;
  /** The field's data path; absent for an issue about the whole item or list. */
  site?: FieldSite | undefined;
  locale?: string | undefined;
  origin: 'server' | 'editor';
}

/** The server's issues (paths from the configuration root) on the draft's fields; '$text'/locale endings name a language. */
/** The longest site whose data path starts `path`. */
function bestSite(sites: readonly FieldSite[], path: Path): FieldSite | undefined {
  const key = path.map(String);
  let best: FieldSite | undefined;
  for (const site of sites) {
    const candidate = site.dataPath.map(String);
    if (candidate.length > key.length || candidate.some((part, index) => part !== key[index])) continue;
    if (!best || candidate.length > best.dataPath.length) best = site;
  }
  return best;
}

export function locateIssues(issues: readonly ServerIssue[], layout: StructuredListLayout, items: Item[], configPath: string, shared: Item = {}): DraftIssue[] {
  const sitesByItem = new Map<number, FieldSite[]>();
  return issues.map((issue) => {
    let path = [...issue.path];
    let locale: string | undefined;
    const textAt = path.indexOf('$text');
    if (textAt >= 0) { locale = typeof path[textAt + 1] === 'string' ? String(path[textAt + 1]) : undefined; path = path.slice(0, textAt); }
    if (String(path[0]) !== configPath) {
      // A shared field's issue (Core API 0.3.80) belongs to no one item: it is placed on that field, whichever item is open.
      const site = items[0] ? bestSite(fieldSites(layout, items[0], 0, configPath, shared).filter((candidate) => candidate.shared), path) : undefined;
      return { message: issue.message, origin: 'server' as const, ...(site ? { site } : {}), ...(locale ? { locale } : {}) };
    }
    const itemIndex = typeof path[1] === 'number' ? path[1] : Number.parseInt(String(path[1] ?? ''), 10);
    if (!Number.isInteger(itemIndex) || !items[itemIndex]) return { message: issue.message, origin: 'server' as const };
    const sites = sitesByItem.get(itemIndex) ?? fieldSites(layout, items[itemIndex]!, itemIndex, configPath, shared);
    sitesByItem.set(itemIndex, sites);
    const best = bestSite(sites.filter((site) => !site.shared), path);
    return { message: issue.message, itemIndex, origin: 'server' as const, ...(best ? { site: best } : {}), ...(locale ? { locale } : {}) };
  });
}

/** A text field's definition from the capabilities answer; undefined when the plugin said nothing about it. */
export function textDefinition(capabilities: Capabilities, site: Pick<FieldSite, 'dataPath'>): (ValueTemplateDefinition & { caps: TextEditorCapabilities }) | undefined {
  const caps = capabilities.get(capabilityKey([...site.dataPath, '$text']));
  if (!caps) return undefined;
  return { variables: caps.variables, mentions: caps.mentions, activation: caps.activation, caps };
}

/** A condition field's variables from the capabilities answer (keyed by its path, without '$text'). */
export function conditionVariables(capabilities: Capabilities, site: Pick<FieldSite, 'dataPath'>): CapabilityVariable[] | undefined {
  return capabilities.get(capabilityKey(site.dataPath))?.variables;
}

/** What is wrong with a condition, in words; '' is always fine. */
export function conditionIssues(source: string, variables: readonly TemplateConditionVariable[] | undefined): string[] {
  if (!source.trim()) return [];
  try {
    const predicate = parseTemplatePredicate(source);
    return variables ? validateTemplatePredicateIssues(predicate, variables).map((issue) => issue.message) : [];
  } catch (error) { return [error instanceof Error ? error.message : String(error)]; }
}

/** The editor's own check of every visible text and condition of one item, before it saves. */
/** Other plugins' variables a text may use (its capabilities' `integrationSets`), as the console offers them. */
export interface VariableSetOffer { id: string; variables: ReadonlyArray<{ token: string; label: string }> }

/**
 * A text's definition with the variables of the other plugins' sets it may use. Undefined when a set it names is not
 * offered here: the editor cannot tell those variables apart from mistakes, so the plugin's own check decides.
 */
export function withVariableSets<T extends ValueTemplateDefinition & { caps: TextEditorCapabilities }>(definition: T, sets: readonly VariableSetOffer[]): T | undefined {
  const ids = definition.caps.integrationSets ?? [];
  if (!ids.length) return definition;
  const offered = ids.map((id) => sets.find((set) => set.id === id));
  if (offered.some((set) => !set)) return undefined;
  const own = new Set(definition.variables.map((variable) => variable.token));
  const extra = offered.flatMap((set) => set!.variables.filter((variable) => !own.has(variable.token))) as unknown as TemplateConditionVariable[];
  return { ...definition, variables: [...definition.variables, ...extra], conditionVariables: [...(definition.conditionVariables ?? definition.variables), ...extra] };
}

export function draftIssues(sites: readonly FieldSite[], capabilities: Capabilities, itemIndex: number, variableSets: readonly VariableSetOffer[] = []): DraftIssue[] {
  const out: DraftIssue[] = [];
  for (const site of sites) {
    if (!site.visible) continue;
    const value = structuredGet(site.owner, site.field.path);
    if (site.field.kind === 'template') {
      const own = textDefinition(capabilities, site);
      const definition = own ? withVariableSets(own, variableSets) : undefined;
      if (!definition || (definition.caps.dialect && definition.caps.dialect !== 'conditional-values-v2')) continue;
      const text = typeof value === 'string' ? value : '';
      for (const issue of validateValueTemplate(text, definition).slice(0, 1)) out.push({ message: issue.message, itemIndex, site, origin: 'editor' });
      if (definition.caps.maxLength !== undefined && text.length > definition.caps.maxLength) {
        out.push({ message: `Template must be ${definition.caps.maxLength} characters or fewer.`, itemIndex, site, origin: 'editor' });
      }
    } else if (site.field.kind === 'condition') {
      for (const message of conditionIssues(typeof value === 'string' ? value : '', conditionVariables(capabilities, site)).slice(0, 1)) {
        out.push({ message, itemIndex, site, origin: 'editor' });
      }
    } else if (site.field.kind === 'variable' && typeof value === 'string' && value) {
      const offered = conditionVariables(capabilities, site);
      if (offered && !variableChoices(site.field, offered).some((variable) => variable.token === value)) {
        out.push({ message: `{${value}} is not a variable this can use.`, itemIndex, site, origin: 'editor' });
      }
    }
  }
  return out;
}

/** Core API 0.3.80 `variable`: the variables it may pick (its `variableTypes`; a variable without a type is text). */
export function variableChoices(field: Pick<StructuredField, 'variableTypes'>, variables: readonly CapabilityVariable[]): CapabilityVariable[] {
  return field.variableTypes ? variables.filter((variable) => field.variableTypes!.includes(variable.valueType ?? 'text')) : [...variables];
}

/** Core API 0.3.80 `option-values`: the answers of a variable, as option rows ({ value, label }); booleans are yes and no. */
export function variableAnswers(variable: CapabilityVariable | undefined): Array<{ value: string; label: string }> {
  if (!variable) return [];
  if (variable.valueType === 'boolean') return [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }];
  return (variable.options ?? []).map((option) => ({ value: String(option.value), label: option.label }));
}

/** "Question 2 · Prompt" style place names for an issue, from the item inwards. */
export function siteLabel(site: FieldSite, layout: StructuredListLayout): string {
  const group = viewGroups(layout).find((candidate) => candidate.id === site.group);
  const rows = site.rows.map((row) => String(structuredGet(row.row, row.item.labelPath) || `${row.item.noun} ${row.index + 1}`));
  return [group?.title, ...rows, site.field.label].filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------------------------------------------------------
// The sample event: one value per variable the item's texts offer, shared by every preview and branch.

export interface SampleValue { value: TemplateScalar; available: boolean; selectedOption?: boolean; literal?: boolean }
export type SampleEvent = Record<string, SampleValue>;

/** Every variable offered to any text or condition of the item, first description wins. */
export function itemVariables(sites: readonly FieldSite[], capabilities: Capabilities): CapabilityVariable[] {
  const seen = new Map<string, CapabilityVariable>();
  for (const site of sites) {
    const variables = site.field.kind === 'template' ? textDefinition(capabilities, site)?.variables
      : site.field.kind === 'condition' ? conditionVariables(capabilities, site) : undefined;
    for (const variable of variables ?? []) if (!seen.has(variable.token)) seen.set(variable.token, variable as CapabilityVariable);
  }
  return [...seen.values()];
}

export function defaultSampleValue(variable: TemplateConditionVariable): TemplateScalar {
  return variable.conditionSampleValue ?? (variable.valueType === 'boolean' ? true : variable.valueType === 'number' ? 1
    : variable.options?.[0]?.value ?? variable.sampleValue ?? variable.label);
}

/** Display and condition values for the sample: chosen values first, then each variable's own sample. */
export function sampleContext(variables: readonly TemplateConditionVariable[], sample: SampleEvent, options: { markStandIns?: boolean } = {}): {
  displayValues: Record<string, string | undefined>; conditionValues: Record<string, TemplateScalar | undefined>;
} {
  const displayValues: Record<string, string | undefined> = {};
  const conditionValues: Record<string, TemplateScalar | undefined> = {};
  for (const variable of variables) {
    const chosen = sample[variable.token];
    if (chosen && !chosen.available) { displayValues[variable.token] = undefined; conditionValues[variable.token] = undefined; continue; }
    const raw = chosen?.value ?? defaultSampleValue(variable);
    conditionValues[variable.token] = raw;
    displayValues[variable.token] = typeof raw === 'boolean' ? raw ? 'true' : undefined
      : variable.options?.find((option) => option.value === raw)?.label
        ?? (chosen ? String(raw) : options.markStandIns && standsIn(variable) ? markStandIn(variable.label) : variable.sampleValue ?? String(raw));
  }
  for (const field of variables as readonly DateField[]) {
    if (field.formatOf && !displayValues[field.formatOf]) displayValues[field.token] = undefined;
  }
  return { displayValues, conditionValues };
}

/** A text as members would get it with the sample event; undefined when it cannot be shown (it has an issue). */
export function renderSample(source: string, variables: readonly TemplateConditionVariable[], context: ReturnType<typeof sampleContext>,
  definition?: ValueTemplateDefinition): string | undefined {
  try {
    return previewTemplateFragment(renderValueTemplate(source, definition ?? { variables, activation: 'always' }, context));
  } catch { return undefined; }
}

/** A capability can use an authored question as its label. Show the sampled wording in pickers and chips. */
export function sampleVariableLabeler(variables: readonly CapabilityVariable[], sample: SampleEvent) {
  const context = sampleContext(variables, sample);
  const hasTemplate = (text: string) => /\{(?:\{|[A-Za-z][A-Za-z0-9_-]*\})/u.test(text);
  const labels = new Map<string, string | undefined>();
  const display = (source: string): string | undefined => {
    if (!hasTemplate(source)) return source;
    if (!labels.has(source)) {
      const rendered = renderSample(source, variables, context)?.replace(/\s+/gu, ' ').trim();
      labels.set(source, rendered && !hasTemplate(rendered) ? rendered : undefined);
    }
    return labels.get(source);
  };
  return (variable: CapabilityVariable): CapabilityVariable => {
    const label = display(variable.label) ?? variable.token;
    const group = variable.group ? display(variable.group) : variable.group;
    if (label === variable.label && group === variable.group) return variable;
    return { ...variable, label, group, ...(variable.sampleValue === variable.label ? { sampleValue: label } : {}) };
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Steps and branches: a row whose item has a condition field is asked only when the condition holds.

export interface StepState {
  index: number;
  row: Item;
  /** The row's condition source ('' = always). */
  condition: string;
  /** The condition in words, e.g. "What type of event? is Hike". */
  description?: string | undefined;
  skipped: boolean;
  /** The condition cannot be read; the step is shown as asked. */
  invalid?: boolean | undefined;
  /** Core API 0.3.76: the plugin's own rules for this row, from the roles it holds (rowRole.condition). */
  builtIn?: Array<{ label: string; condition: string; holds: boolean }> | undefined;
}

/** The plugin's own conditions on a row, from the roles of the item the row holds (rowRole.condition). */
export function roleConditions(fields: readonly StructuredField[], list: string, item: Item, row: Item): Array<{ label: string; condition: string }> {
  return rowRoleFields(fields, list, item).filter((field) => field.rowRole!.condition
    && rowRoleHeld(item, field, row) && rowRoleEligible(field, row))
    .map((field) => ({ label: field.rowRole!.label, condition: field.rowRole!.condition! }));
}

/**
 * Which steps the sample event skips. A skipped row that provides a variable leaves it absent for later steps, as the
 * plugin's flow does (a skipped question has no answer).
 */
export function stepStates(rows: Item[], item: StructuredItem | undefined, variables: readonly TemplateConditionVariable[], sample: SampleEvent,
  rules: (row: Item) => Array<{ label: string; condition: string }> = () => []): StepState[] {
  return sequenceStates(rows, item, variables, sample, rules).rows;
}

/** Core API 0.3.82: a built-in step placed among the rows, as the sample event meets it. */
export interface BuiltInStepState {
  id: string;
  /** The plugin's rule for when the step is asked ('' = always). */
  condition: string;
  description?: string | undefined;
  skipped: boolean;
  invalid?: boolean | undefined;
}

/**
 * stepStates over a steps list with built-in steps among its rows (`entries`, in order): a skipped built-in no longer
 * gives the variables its stage `provides(id)` names to the steps after it.
 */
export function sequenceStates(rows: Item[], item: StructuredItem | undefined, variables: readonly TemplateConditionVariable[], sample: SampleEvent,
  rules: (row: Item) => Array<{ label: string; condition: string }> = () => [],
  sequence?: { entries: readonly StructuredSequenceEntry[]; provides(id: string): readonly string[];
    /** Core API 0.3.87: the condition of the branch paths around a row ('' or undefined: none). */
    gate?(row: Item): string | undefined }): { rows: StepState[]; builtIns: Map<string, BuiltInStepState> } {
  const conditionField = item?.fields.find((field) => field.kind === 'condition');
  const providedToken = item?.provides && 'variable' in item.provides ? item.provides.variable : undefined;
  const { conditionValues } = sampleContext(variables, sample);
  const values: Record<string, TemplateScalar | undefined> = { ...conditionValues };
  const builtIns = new Map<string, BuiltInStepState>();
  const rowStates = new Map<number, StepState>();
  const builtInState = (id: string, source: string): BuiltInStepState => {
    const condition = source.trim();
    let skipped = false; let invalid = false; let description: string | undefined;
    if (condition) {
      try {
        const predicate = parseTemplatePredicate(condition);
        description = describeTemplatePredicate(predicate, variables).replace(/^\((.*)\)$/su, '$1');
        skipped = !evaluateTemplatePredicate(predicate, values);
      } catch { invalid = true; }
    }
    if (skipped) for (const token of sequence?.provides(id) ?? []) values[token] = undefined;
    return { id, condition, skipped, ...(description ? { description } : {}), ...(invalid ? { invalid } : {}) };
  };
  const rowState = (row: Item, index: number): StepState => {
    const condition = conditionField ? String(structuredGet(row, conditionField.path) ?? '').trim() : '';
    let skipped = false; let invalid = false; let description: string | undefined;
    if (condition) {
      try {
        const predicate = parseTemplatePredicate(condition);
        description = describeTemplatePredicate(predicate, variables);
        skipped = !evaluateTemplatePredicate(predicate, values);
      } catch { invalid = true; }
    }
    const builtIn = rules(row).map((rule) => {
      try { return { ...rule, holds: evaluateTemplatePredicate(parseTemplatePredicate(rule.condition), values) }; } catch { return { ...rule, holds: true }; }
    });
    if (builtIn.some((rule) => !rule.holds)) skipped = true;
    const gate = sequence?.gate?.(row);
    if (gate) { try { if (!evaluateTemplatePredicate(parseTemplatePredicate(gate), values)) skipped = true; } catch { /* drawn as an issue of the branch */ } }
    if (skipped && providedToken) {
      const token = String(structuredGet(row, providedToken) ?? '');
      if (token) values[token] = undefined;
    }
    return { index, row, condition, skipped, ...(description ? { description: description.replace(/^\((.*)\)$/su, '$1') } : {}), ...(invalid ? { invalid } : {}),
      ...(builtIn.length ? { builtIn } : {}) };
  };
  const order = sequence?.entries ?? rows.map((_row, index): StructuredSequenceEntry => ({ kind: 'row', index }));
  for (const entry of order) {
    if (entry.kind === 'builtIn') builtIns.set(entry.id, builtInState(entry.id, entry.builtIn.condition ?? ''));
    else if (rows[entry.index]) rowStates.set(entry.index, rowState(rows[entry.index]!, entry.index));
  }
  // Rows the order list does not reach (it is made whole before drawing, so none in practice) are read last.
  rows.forEach((row, index) => { if (!rowStates.has(index)) rowStates.set(index, rowState(row, index)); });
  return { rows: rows.map((_row, index) => rowStates.get(index)!), builtIns };
}

/** The variables a condition reads; none when it cannot be read. */
export function predicateTokens(source: string): string[] {
  if (!source.trim()) return [];
  try { return [...new Set(templatePredicateTokens(parseTemplatePredicate(source)))]; } catch { return []; }
}

/** Summary badges of a row (v2 `summary`). */
export function summaryBadges(item: StructuredItem, row: Item, describeCondition?: (source: string) => string | undefined): string[] {
  return (item.summary ?? []).flatMap((entry) => {
    const value = structuredGet(row, entry.path);
    if (entry.when) return entry.when.some((candidate) => candidate === value) ? [entry.label ?? String(value)] : [];
    if (value === undefined || value === null || value === '' || value === false) return [];
    const field = item.fields.find((candidate) => candidate.path === entry.path);
    if (field?.kind === 'condition') return [`Only when ${describeCondition?.(String(value)) ?? String(value)}`];
    if (entry.labels) return entry.labels[String(value)] ? [entry.labels[String(value)]!] : [];
    return [entry.label ?? String(value)];
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Uses of a row (safe delete): a question's variable or a choice's value, in every text, language and condition.

export type RemovalTarget = ValueTemplateRemoval & { kind: 'variable' | 'option'; label: string };

/** What removing `row` (in `list` of its parent) takes out of the item's texts, if it provides anything. */
export function removalFor(item: StructuredItem, row: Item, parentRow: Item | undefined, parentItem: StructuredItem | undefined): RemovalTarget | undefined {
  const provides = item.provides;
  if (!provides) return undefined;
  const label = String(structuredGet(row, item.labelPath) || structuredGet(row, item.idPath) || item.noun);
  if ('variable' in provides) {
    const token = String(structuredGet(row, provides.variable) ?? '');
    return token ? { kind: 'variable', token, label } : undefined;
  }
  const parentProvides = parentItem?.provides;
  if (!parentRow || !parentProvides || !('variable' in parentProvides)) return undefined;
  const token = String(structuredGet(parentRow, parentProvides.variable) ?? '');
  const value = String(structuredGet(row, provides.option) ?? '');
  return token && value ? { kind: 'option', token, value, label } : undefined;
}

export interface Use {
  site: FieldSite;
  kind: 'text' | 'condition' | 'select';
  /** Languages whose wording uses it (the source language first). */
  locales: string[];
  /** The condition can never hold once the value is gone (it is only ever true for that value). */
  alwaysFalse?: boolean | undefined;
}

function localizedValues(stored: unknown, site: FieldSite): { values: Record<string, string>; sourceLocale: string } | undefined {
  // dataPath: [configPath, itemIndex, ...rest]; the stored item has $text objects where the draft has source strings.
  let value: unknown = stored;
  for (const part of site.dataPath.slice(2)) value = value && typeof value === 'object' ? (value as Record<string | number, unknown>)[part as never] : undefined;
  if (!isLocalizedText(value)) return undefined;
  const text = value as { $text: Record<string, string>; defaultLocale: string };
  return { values: text.$text, sourceLocale: text.defaultLocale };
}

/** The source language of the first saved text in an item (the language the editor shows), if any. */
/**
 * Puts the editor's source wording back into the stored texts. The editor shows each text's original
 * (resolveSourceTextTree), so only that original decides "unchanged": typing a wording that happens to equal a
 * stored translation is still an edit (USER 12-11: "what i type isn't being honored. the text is deleted").
 * Stable ids and keys keep each row's texts through reorders.
 */
export function preserveSourceTextTree(next: unknown, previous: unknown): unknown {
  if (isLocalizedText(next)) return next;
  if (isLocalizedText(previous) && typeof next === 'string') {
    if (previous.$text[previous.defaultLocale] === next) return previous;
    return { ...previous, $text: { ...previous.$text, [previous.defaultLocale]: next } };
  }
  if (Array.isArray(next)) return next.map((item, index) => {
    const prior = Array.isArray(previous) ? previous : [];
    const identity = item && typeof item === 'object' ? (item.id ?? item.key) : undefined;
    return preserveSourceTextTree(item, identity === undefined ? prior[index]
      : prior.find(row => row && typeof row === 'object' && (row.id ?? row.key) === identity));
  });
  if (next && typeof next === 'object') {
    const prior = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous as Record<string, unknown> : {};
    return Object.fromEntries(Object.entries(next).map(([key, item]) => [key, preserveSourceTextTree(item, prior[key])]));
  }
  return next;
}

export function storedSourceLocale(stored: unknown): string | undefined {
  if (isLocalizedText(stored)) return (stored as { defaultLocale: string }).defaultLocale;
  if (Array.isArray(stored)) { for (const entry of stored) { const found = storedSourceLocale(entry); if (found) return found; } return undefined; }
  if (stored && typeof stored === 'object') { for (const entry of Object.values(stored)) { const found = storedSourceLocale(entry); if (found) return found; } }
  return undefined;
}

/**
 * Every use of `target` in the draft item: its source wording, and the stored other languages of each text (the editor
 * replaces those with the edited source on save). Selects that point at a removed variable's row count too.
 */
export function findUses(sites: readonly FieldSite[], target: RemovalTarget, options: {
  sourceLocale: string; storedItem?: Item | undefined;
  /** The removed row's list (dot path in the item) and the value a select of that list holds for it. */
  rowList?: string | undefined; rowValue?: string | undefined;
}): Use[] {
  const uses: Use[] = [];
  for (const site of sites) {
    const value = structuredGet(site.owner, site.field.path);
    if (site.field.kind === 'template') {
      const locales: string[] = [];
      const stored = options.storedItem ? localizedValues(options.storedItem, site) : undefined;
      const sourceLocale = stored?.sourceLocale ?? options.sourceLocale;
      if (typeof value === 'string' && valueTemplateUsesRemoval(value, target)) locales.push(sourceLocale);
      for (const [locale, text] of Object.entries(stored?.values ?? {})) {
        if (locale !== sourceLocale && valueTemplateUsesRemoval(text, target)) locales.push(locale);
      }
      if (locales.length) uses.push({ site, kind: 'text', locales });
    } else if (site.field.kind === 'condition' && typeof value === 'string' && value.trim()) {
      let used = false; let alwaysFalse = false;
      try {
        used = templatePredicateUsesValue(parseTemplatePredicate(value), target.token, target.value);
        if (used) alwaysFalse = simplifyTemplatePredicateSource(value, target).constant === false;
      } catch { /* An unreadable condition is reported by the check, not here. */ }
      if (used) uses.push({ site, kind: 'condition', locales: [], ...(alwaysFalse ? { alwaysFalse } : {}) });
    } else if (site.field.kind === 'select' && options.rowValue && site.field.optionsFrom?.list === options.rowList
      && String(value ?? '') === options.rowValue && site.rows.length === 0) {
      uses.push({ site, kind: 'select', locales: [] });
    }
  }
  return uses;
}

/**
 * The item with every use of `target` rewritten in its source wording: texts read the same for every answer still
 * possible, and conditions drop the value. A condition that can never hold any more is left for the operator
 * (`alwaysFalse` in findUses), and selects pointing at a removed row are left too.
 */
export function applyRemoval(item: Item, sites: readonly FieldSite[], target: RemovalTarget): Item {
  let next = item;
  for (const site of sites) {
    if (site.field.kind !== 'template' && site.field.kind !== 'condition') continue;
    const value = structuredGet(site.owner, site.field.path);
    if (typeof value !== 'string' || !value) continue;
    let rewritten: string | undefined;
    if (site.field.kind === 'template') {
      const result = simplifyValueTemplateForRemoval(value, target);
      if (result.changed) rewritten = result.source;
    } else {
      try {
        const result = simplifyTemplatePredicateSource(value, target);
        if (result.changed && result.constant !== false) rewritten = result.source;
      } catch { /* left as is */ }
    }
    if (rewritten === undefined) continue;
    next = setAtDataPath(next, site.dataPath.slice(2), rewritten);
  }
  return next;
}

/** Sets a value at a path of dot-path segments and list indexes inside an item, copying on the way. */
export function setAtDataPath(target: Item, path: Path, value: unknown): Item {
  if (!path.length) return target;
  const [head, ...rest] = path;
  if (Array.isArray(target)) {
    const copy = [...target] as unknown[];
    copy[head as number] = rest.length ? setAtDataPath((copy[head as number] ?? {}) as Item, rest, value) : value;
    return copy as unknown as Item;
  }
  const current = (target as Record<string | number, unknown>)[head!];
  return { ...target, [head!]: rest.length ? setAtDataPath((current ?? (typeof rest[0] === 'number' ? [] : {})) as Item, rest, value) : value };
}

/** The item without its own row `index` of the list at `listPath` (row path from the item: [...dot parts, index, ...]). */
/**
 * Core API 0.3.82: removes row `index` of an item's list (`listPath` from the item) and, when a steps stage places built-in
 * steps among that list's rows, that row's place in the order list too.
 */
export function removeItemRow(item: Item, layout: StructuredListLayout, listPath: Path, index: number): Item {
  const dotted = listPath.join('.');
  const view = layout.view as StructuredListLayout['view'] | undefined;
  const builtIns = view?.kind === 'timeline' ? view.stages.find((stage) => stage.steps?.list === dotted && stage.steps.builtIns)?.steps?.builtIns : undefined;
  if (!builtIns) return removeAtDataPath(item, listPath, index);
  const rows = asRows(structuredGet(item, dotted));
  const order = structuredSequenceRemoveRow(structuredSequence(structuredGet(item, builtIns.orderPath), rows.length, builtIns), index);
  return structuredSet(removeAtDataPath(item, listPath, index), builtIns.orderPath, order);
}

export function removeAtDataPath(target: Item, listPath: Path, index: number): Item {
  let list: unknown = target;
  for (const part of listPath) list = list && typeof list === 'object' ? (list as Record<string | number, unknown>)[part as never] : undefined;
  const rows = Array.isArray(list) ? list.filter((_row, candidate) => candidate !== index) : [];
  return setAtDataPath(target, listPath, rows);
}

/** Field order in a JSON object can change when a saved draft is read back. Array order is significant. */
export function structuredJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : entry);
}

/** Capability responses include labels from provider rows, even when those labels are editable templates. */
export function structureSignature(item: Item, sites: readonly FieldSite[], includeProviderLabels = true): string {
  let bare = item;
  for (const site of sites) {
    if (site.shared || (site.field.kind !== 'template' && site.field.kind !== 'condition')) continue;
    const row = site.rows.at(-1)?.item;
    if (includeProviderLabels && row?.provides && row.labelPath === site.field.path) continue;
    bare = setAtDataPath(bare, site.dataPath.slice(2), null);
  }
  return structuredJson(bare);
}

// ---------------------------------------------------------------------------------------------------------------
// Core API 0.3.80: shared fields (the same for every item) are kept apart from the list, as a root-shaped object.

/** The shared fields' values from the configuration root (source wording), and nothing else. */
export function sharedValues(root: Item, fields: readonly StructuredField[]): Item {
  let out: Item = {};
  for (const field of fields) if (field.shared) out = structuredSet(out, field.path, structuredGet(root, field.path) ?? null);
  return out;
}

/** After a save elsewhere: a shared value edited here and not yet saved stays, the others take the saved value. */
export function rebaseShared(draft: Item, before: Item, after: Item, fields: readonly StructuredField[]): Item {
  let out = after;
  for (const field of fields) {
    if (!field.shared) continue;
    const mine = structuredGet(draft, field.path);
    if (!same(mine, structuredGet(before, field.path))) out = structuredSet(out, field.path, mine);
  }
  return out;
}

