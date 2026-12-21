/**
 * structured-list.v1 (Core API 0.3.52): a plugin-described editor for a configuration value that is a list of
 * objects (event profiles, calendars, ...). The plugin's `layout` endpoint (a declared read operation) returns the
 * layout; waap's generic.structured-list.v1 builder edits the list with it and saves the whole value through the
 * ordinary configuration save, which validates it against the plugin's schema. Paths are dot paths inside an item.
 *
 * structured-list.v2 (Core API 0.3.75, 12-09): the same builder with a richer vocabulary, so a plugin can lay out its
 * editor as more than stacked sections without shipping code into the console. A v2 layout has a `view`: a `form`
 * (v1's sections) or a `timeline` of stages, each with the fields it edits and WhatsApp-surface previews of what members
 * get; a stage can expand a list into one step per row. Items and fields gain `provides` (rows that define template
 * variables or choice values, so the editor finds their uses), `idFrom`, `summary`, `display`, `condition` fields,
 * `keepWhenHidden`, typed `optionsFrom.where` and `rowRole`. A v1 layout parses exactly as before.
 *
 * Core API 0.3.76 (12-09): a timeline view may separate what is a sequence from what is plain configuration. `settings`
 * are form sections drawn above the timelines and edited in place; `timelines` are several titled timelines (for example
 * the private conversation, then what happens to an event over time) instead of one list of `stages`. A stage gains `when`
 * (what starts it, drawn on the line before it, with `{path}` values like a note) and `visibleWhen` (drawn only while an item
 * path holds one of the values). A stage without fields is the plugin's own fixed step: shown for orientation, not edited.
 * Up to 4 timelines and 40 stages in all (20 in one). A `rowRole` may carry a `condition`: the plugin's own rule for when the
 * row holding the role is used (a start time question only for a day trip), drawn on that row and read by the sample event.
 *
 * Core API 0.3.80 (12-10): a plugin's built-in steps can be configured and operators can make their own variables.
 * A field may be `shared` (its path is from the configuration root, the same value for every item, saved with the control
 * that owns it). Field kinds `variable` (one of the variables the field's texts may use) and `option-values` (a text for
 * each answer of the variable another field names). A stage may say which variables it `provides`, and the item may name
 * the list that defines its `variables`, so text fields offer "New variable".
 *
 * Core API 0.3.82 (12-10): a stage's `steps` may place the plugin's built-in steps among the rows (`steps.builtIns`): each
 * names another stage of the same timeline, drawn inside the sequence where an order list on the item puts it, and moved
 * among the rows like one of them. The order list holds the built-in ids and `'*'` for each row ("the next row"), so rows
 * keep their own order and ids; `structuredSequence*` read and change it. A `fixed` built-in stays where it is and rows
 * never cross it; a `passesFixed` one may.
 *
 * Core API 0.3.87 (12-11, USER: "can't we get real branches?"): a steps list may group its rows into branches
 * (`steps.branches`). The item holds the branches at `branches.path` (`StructuredBranch[]`); each row names the path it
 * belongs to at `branches.rowPath` (an arm id; none for a row every member gets). A branch follows one variable (`on`):
 * each arm takes some of its values, and an optional `otherwise` arm takes the rest. A branch sits inside an arm of
 * another one with `in`. The rows of a branch stay together in the sequence, arm by arm in the branch's order, and the
 * plugin's built-in steps never sit inside one; `structuredBranch*` read and check this. A row of an arm is asked only
 * when its arm (and every arm around it) holds: `structuredRowBranchCondition` gives that as one condition.
 */
import { parsePluginRequires } from './plugin-requires';
import { parseTemplatePredicate, type TemplateScalar } from './template-predicates';

export const STRUCTURED_LIST_KIND = 'structured-list.v1' as const;
export const STRUCTURED_LIST_V2_KIND = 'structured-list.v2' as const;
export const STRUCTURED_LIST_LIMITS = { sections: 30, fields: 60, options: 300, depth: 3, text: 4000, stages: 20, previews: 6, summary: 6, timelines: 4, allStages: 40 } as const;

export type StructuredValue = string | number | boolean;
export interface StructuredOption { value: string; label: string }

export type StructuredFieldKind = 'text' | 'textarea' | 'number' | 'switch' | 'select' | 'multiselect' | 'time' | 'string-list' | 'template' | 'list'
  | 'permission' | 'condition' | 'variable' | 'option-values';

/** Core API 0.3.80: the kinds of variable a `variable` field may pick. */
export type StructuredVariableType = 'enum' | 'boolean' | 'text' | 'number';
export const STRUCTURED_VARIABLE_TYPES: readonly StructuredVariableType[] = ['enum', 'boolean', 'text', 'number'];
/** Core API 0.3.80: field kinds a `shared` field may have. */
export const STRUCTURED_SHARED_KINDS: readonly StructuredFieldKind[] = ['text', 'textarea', 'template', 'switch', 'select', 'number'];

export interface StructuredField {
  path: string;
  label: string;
  /** `condition` (v2): a condition over the item's variables in the `{{#if …}}` language; '' means always. */
  kind: StructuredFieldKind;
  help?: string | undefined;
  /** Show the impact and require an explicit save when an existing item's switch changes. */
  /** Shared conditional actions at one lifecycle trigger. */
  actionOptions?: StructuredOption[];
  reviewSwitch?: { on: string; off: string } | undefined;
  placeholder?: string | undefined;
  min?: number | undefined;
  max?: number | undefined;
  unit?: string | undefined;
  /** Core API 0.3.98: separators for pasted string-list values. The default splits on commas and newlines. */
  tokenSeparators?: string[] | undefined;
  /** select/multiselect: fixed options. */
  options?: StructuredOption[] | undefined;
  /**
   * select/multiselect: options from a list of the top-level item, e.g. { list: 'questions', value: 'key', label: 'prompt' }.
   * v2: `where` keeps only rows whose `path` holds one of `values` (e.g. only date questions).
   */
  optionsFrom?: { list: string; value: string; label?: string | undefined; where?: { path: string; values: StructuredValue[] } | undefined } | undefined;
  /** Shown only while another path of the same item holds one of these values; a hidden field's value is left out when saving. */
  visibleWhen?: { path: string; values: StructuredValue[] } | undefined;
  /** Editable only on items not yet saved (stable ids). With `rename`, a saved value changes through that endpoint. */
  fixedOnceSaved?: boolean | undefined;
  /** An endpoint key that renames a saved value: POST { ids, from, to, runtimeBindingId }. */
  rename?: string | undefined;
  /** list: the nested items. */
  item?: StructuredItem | undefined;
  /** permission: the permission action, with {path} references to fields of the item, e.g. "events.create.{permissionSuffix}". */
  action?: string | undefined;
  /** Core API 0.3.55: kept in the section's closed "Advanced" part. */
  advanced?: boolean | undefined;
  /** permission: a boolean path of the item meaning "every unit member may do it" (shown with the permission editor). */
  memberAccessPath?: string | undefined;
  /** v2: the value is kept while the field is hidden by visibleWhen (custom wording survives turning its switch off). */
  keepWhenHidden?: boolean | undefined;
  /** v2, a select with optionsFrom: also drawn as a one-of-a-kind switch with this label on each eligible row of that list. */
  /**
   * Core API 0.3.76: `condition` is a rule of the plugin's own: the row holding the role is used only while it holds (a
   * condition in the `{{#if …}}` language, as the steps' sample event reads it). Drawn on that row as "only when …".
   */
  rowRole?: { label: string; condition?: string | undefined; /** An existing switch on each eligible row. */ flagPath?: string } | undefined;
  /**
   * Core API 0.3.80: the same value for every item. The path is a dot path from the plugin's configuration root (not the
   * item); its first part is the configuration path of another configurable control of the plugin, which saves it.
   * Drawn with "Shared by all <noun>s". Only in a section or stage (not in a list's rows); kinds STRUCTURED_SHARED_KINDS.
   */
  shared?: boolean | undefined;
  /** Core API 0.3.80, `variable`: only variables of these types are offered (all when absent). */
  variableTypes?: StructuredVariableType[] | undefined;
  /**
   * Core API 0.3.80, `option-values`: the sibling path holding a variable's name. The value is a list of
   * `{ option, template }`: one text for each answer of that variable (enum options, or true and false), each edited as a
   * template with the capabilities of its own path ([...field, index, 'template']).
   */
  variablePath?: string | undefined;
  /** Core API 0.3.103: other plugins this setting works with (plugin-requires.ts); drawn "Needs …", greyed out without them. */
  requires?: string[] | undefined;
}

/** v2: a badge on a row or step. `labels` maps the value; `label` is shown when the value is in `when` (or truthy). */
export interface StructuredSummary {
  path: string;
  label?: string | undefined;
  labels?: Record<string, string> | undefined;
  when?: StructuredValue[] | undefined;
}

export interface StructuredEditorGroup { label: string; fields: string[] }
export interface StructuredFieldGroup { id: string; title: string; fieldPaths: string[]; collapsed?: boolean }

export interface StructuredItem {
  /** Ordered groups of existing row fields. IDs are independent of their displayed titles. */
  fieldGroups?: StructuredFieldGroup[];
  /** The tab declaration used by previously published layouts. */
  editorGroups?: StructuredEditorGroup[];
  idPath: string;
  labelPath: string;
  noun: string;
  newItem: Record<string, unknown>;
  fields: StructuredField[];
  orderable?: boolean | undefined;
  minItems?: number | undefined;
  /**
   * v2: what each row stands for in the item's texts. `variable`: the row defines the template variable named by that
   * path (a question's key). `option`: the row is a value, at that path, of its parent row's variable (a choice's id).
   */
  provides?: { variable: string } | { option: string } | undefined;
  /** v2: a new row's id is made from this path (slugged, unique), and follows it until the row is saved. */
  idFrom?: string | undefined;
  /** v2: badges shown on each row. */
  summary?: StructuredSummary[] | undefined;
  /** v2: `inline` draws one compact row per item (for small items such as answer choices). */
  display?: 'cards' | 'inline' | undefined;
  /**
   * Core API 0.3.80, the top-level item only: the item's list field (`list`) whose rows define template variables (its item
   * `provides: { variable: name }`). Text fields then offer "New variable": a row with `name` and, when given, `template`
   * (the value's text) and `description` set.
   */
  variables?: { list: string; name: string; template?: string | undefined; description?: string | undefined } | undefined;
}

export interface StructuredSection {
  title: string;
  help?: string | undefined;
  /** Core API 0.3.55: the section starts closed. */
  collapsed?: boolean | undefined;
  fields: StructuredField[];
  /** A console-view panel for the saved item from an endpoint key; params may reference item paths as {path}. */
  panel?: { endpoint: string; params?: Record<string, string> | undefined } | undefined;
  /** Core API 0.3.103: other plugins every setting of the section works with (plugin-requires.ts). */
  requires?: string[] | undefined;
}

/**
 * v2: what a stage or step shows members would get, rendered from the item's texts with the editor's sample event.
 * Paths are dot paths in the item (in a step: in the row). `reply` without a variable is the row's own variable.
 */
export type StructuredPreviewBlock =
  | { kind: 'message'; text: string; from?: 'bot' | 'member' | undefined }
  | { kind: 'reply'; variable?: string | undefined }
  | { kind: 'poll'; question: string; options: { list: string; label: string }; multiple?: string | undefined }
  | { kind: 'group'; name: string; description?: string | undefined }
  | { kind: 'card'; title: string; body?: string | undefined; reply?: string | undefined }
  | { kind: 'calendar-entry'; title: string; description?: string | undefined }
  | { kind: 'note'; text: string };

export const STRUCTURED_ICONS = ['people', 'question', 'place', 'time', 'poll', 'group', 'invite', 'card', 'edit', 'calendar', 'weather', 'settings'] as const;
export type StructuredIcon = typeof STRUCTURED_ICONS[number];

/** v2: one stage of a timeline. `steps` draws the stage's list field `list` as one step per row. */
export interface StructuredStage {
  id: string;
  title: string;
  help?: string | undefined;
  icon?: StructuredIcon | undefined;
  /** A boolean path: the stage's on/off switch. Off stages are drawn dimmed; their values are kept. */
  enabledPath?: string | undefined;
  fields: StructuredField[];
  preview?: StructuredPreviewBlock[] | undefined;
  steps?: {
    list: string; title?: string | undefined; preview?: StructuredPreviewBlock[] | undefined; insertable?: boolean | undefined;
    /** Core API 0.3.82: the plugin's built-in steps placed among the rows. */
    builtIns?: StructuredStepBuiltIns | undefined;
    /** Core API 0.3.87: the rows may be grouped into branches (see the header). */
    branches?: StructuredStepBranches | undefined;
  } | undefined;
  panel?: { endpoint: string; params?: Record<string, string> | undefined } | undefined;
  /** Core API 0.3.76: what starts this stage ("When the poll closes"), drawn on the line before it; `{path}` shows an item value. */
  when?: string | undefined;
  /** Core API 0.3.76: drawn only while another path of the item holds one of these values. */
  visibleWhen?: { path: string; values: StructuredValue[] } | undefined;
  /** Core API 0.3.80: the variables this stage gives later texts (a built-in step's answer), drawn as chips. */
  provides?: string[] | undefined;
  /** Core API 0.3.103: other plugins the stage works with (plugin-requires.ts); drawn "Needs …", greyed out without them. */
  requires?: string[] | undefined;
}

/** Core API 0.3.82: one built-in step placed among a steps list's rows; `stage` is drawn there, not in its own place. */
export interface StructuredStepBuiltIn {
  id: string;
  stage: string;
  /** Stays where it is (no Move buttons); rows never cross it. */
  fixed?: boolean | undefined;
  /** May cross a fixed built-in (a question asked before or after the summary). */
  passesFixed?: boolean | undefined;
  /** The plugin's own rule for when the step is asked, in the `{{#if …}}` language: drawn on it and read by the sample event. */
  condition?: string | undefined;
}

/** Core API 0.3.82: where `entries` sit among the rows is the item's string list at `orderPath`: built-in ids and `'*'` per row. */
export interface StructuredStepBuiltIns { orderPath: string; entries: StructuredStepBuiltIn[] }

/** In a built-in order list: the next row of the list. */
export const STRUCTURED_SEQUENCE_ROW = '*' as const;
export const STRUCTURED_STEP_BUILT_INS_MAX = 8;

/** Core API 0.3.76: one titled timeline of a timeline view. */
export interface StructuredTimeline {
  id: string;
  title: string;
  help?: string | undefined;
  stages: StructuredStage[];
}

/**
 * How one item is drawn. A parsed timeline always has `settings` (possibly empty), `timelines` (one untitled timeline when
 * the plugin sent `stages`) and `stages` (every stage of every timeline, in order).
 */
export interface StructuredTimelinePage {
  id: string;
  title: string;
  settings: number[];
  stages: string[];
  presentation: 'timeline' | 'form';
  preview?: string | undefined;
}

export type StructuredView = { kind: 'form'; sections: StructuredSection[] }
  | { kind: 'timeline'; stages: StructuredStage[]; settings?: StructuredSection[] | undefined; timelines?: StructuredTimeline[] | undefined; pages?: StructuredTimelinePage[] | undefined };

export interface StructuredListLayout {
  /** Allow the draft endpoint to unit provider previews to sampled row answers. */
  draftSamples?: true;
  kind: typeof STRUCTURED_LIST_KIND | typeof STRUCTURED_LIST_V2_KIND;
  item: Omit<StructuredItem, 'fields'>;
  /** The form view's sections ([] for a timeline). */
  sections: StructuredSection[];
  /** How one item is drawn; a v1 layout is a form. */
  view: StructuredView;
}

export type StructuredListParseResult = { ok: true; layout: StructuredListLayout } | { ok: false; reason: string };

class LayoutError extends Error {}
const requiresOf = (value: Record<string, unknown>, where: string): { requires?: string[] } => {
  try {
    const requires = parsePluginRequires(value.requires, where);
    return requires ? { requires } : {};
  } catch (error) {
    throw new LayoutError(error instanceof Error ? error.message : String(error));
  }
};
const KINDS = new Set(['text', 'textarea', 'number', 'switch', 'select', 'multiselect', 'time', 'string-list', 'template', 'list', 'permission']);
const V2_KINDS = new Set([...KINDS, 'condition', 'variable', 'option-values']);
const PATH = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*){0,5}$/;
const KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const TOKEN = /^[A-Za-z][A-Za-z0-9_-]*$/;

const record = (value: unknown, where: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LayoutError(`${where} must be an object`);
  return value as Record<string, unknown>;
};
const text = (value: unknown, where: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > STRUCTURED_LIST_LIMITS.text) throw new LayoutError(`${where} must be text`);
  return value;
};
const optText = (value: unknown, where: string) => value === undefined ? undefined : text(value, where);
const path = (value: unknown, where: string): string => {
  if (typeof value !== 'string' || !PATH.test(value)) throw new LayoutError(`${where} must be a dot path`);
  return value;
};
const optPath = (value: unknown, where: string) => value === undefined ? undefined : path(value, where);
const list = (value: unknown, where: string, max: number): unknown[] => {
  if (!Array.isArray(value) || value.length > max) throw new LayoutError(`${where} must be a list of at most ${max}`);
  return value;
};
const num = (value: unknown, where: string) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new LayoutError(`${where} must be a number`);
  return value;
};
const endpointKey = (value: unknown, where: string, endpoints: ReadonlySet<string>) => {
  if (typeof value !== 'string' || !KEY.test(value) || !endpoints.has(value)) throw new LayoutError(`${where} must be one of the control's endpoints`);
  return value;
};
const scalars = (value: unknown, where: string): StructuredValue[] => list(value, where, 50).map((entry, index) => {
  if (typeof entry !== 'string' && typeof entry !== 'number' && typeof entry !== 'boolean') throw new LayoutError(`${where}[${index}] must be a scalar`);
  return entry;
});
/** v2-only keys in a v1 layout are refused, so a v1 layout means exactly what it did. */
const v2Only = (v2: boolean, raw: Record<string, unknown>, keys: string[], where: string) => {
  if (v2) return;
  const used = keys.find((key) => raw[key] !== undefined);
  if (used) throw new LayoutError(`${where}.${used} needs a ${STRUCTURED_LIST_V2_KIND} layout`);
};

function options(value: unknown, where: string): StructuredOption[] {
  return list(value, where, STRUCTURED_LIST_LIMITS.options).map((entry, index) => {
    const row = record(entry, `${where}[${index}]`);
    return { value: typeof row.value === 'string' ? row.value : text(row.value, `${where}[${index}].value`), label: text(row.label, `${where}[${index}].label`) };
  });
}

function field(raw: unknown, where: string, endpoints: ReadonlySet<string>, depth: number, v2 = false): StructuredField {
  const f = record(raw, where);
  const kind = f.kind;
  if (typeof kind !== 'string' || !(v2 ? V2_KINDS : KINDS).has(kind)) throw new LayoutError(`${where}.kind is not a known field`);
  v2Only(v2, f, ['keepWhenHidden', 'rowRole', 'shared', 'variableTypes', 'variablePath', 'reviewSwitch', 'actionOptions'], where);
  const out: StructuredField = { path: path(f.path, `${where}.path`), label: text(f.label, `${where}.label`), kind: kind as StructuredFieldKind };
  const help = optText(f.help, `${where}.help`); if (help) out.help = help;
  if (f.actionOptions !== undefined) {
    if (kind !== 'condition') throw new LayoutError(`${where}.actionOptions needs a condition`);
    out.actionOptions = options(f.actionOptions, `${where}.actionOptions`);
  }
  if (f.reviewSwitch !== undefined) {
    if (kind !== 'switch' || depth > 1 || f.shared === true) throw new LayoutError(`${where}.reviewSwitch needs a switch on the item`);
    const review = record(f.reviewSwitch, `${where}.reviewSwitch`);
    out.reviewSwitch = { on: text(review.on, `${where}.reviewSwitch.on`), off: text(review.off, `${where}.reviewSwitch.off`) };
  }
  const placeholder = optText(f.placeholder, `${where}.placeholder`); if (placeholder) out.placeholder = placeholder;
  const min = num(f.min, `${where}.min`); if (min !== undefined) out.min = min;
  const max = num(f.max, `${where}.max`); if (max !== undefined) out.max = max;
  const unit = optText(f.unit, `${where}.unit`); if (unit) out.unit = unit;
  if (f.tokenSeparators !== undefined) {
    if (kind !== 'string-list') throw new LayoutError(`${where}.tokenSeparators is only for a string list`);
    out.tokenSeparators = list(f.tokenSeparators, `${where}.tokenSeparators`, 10).map((token) => {
      if (typeof token !== 'string' || token.length !== 1) throw new LayoutError(`${where}.tokenSeparators needs single characters`);
      return token;
    });
  }
  if (f.options !== undefined) out.options = options(f.options, `${where}.options`);
  if (f.optionsFrom !== undefined) {
    const from = record(f.optionsFrom, `${where}.optionsFrom`);
    v2Only(v2, from, ['where'], `${where}.optionsFrom`);
    const filter = from.where === undefined ? undefined : record(from.where, `${where}.optionsFrom.where`);
    out.optionsFrom = { list: path(from.list, `${where}.optionsFrom.list`), value: path(from.value, `${where}.optionsFrom.value`),
      ...(from.label !== undefined ? { label: path(from.label, `${where}.optionsFrom.label`) } : {}),
      ...(filter ? { where: { path: path(filter.path, `${where}.optionsFrom.where.path`), values: scalars(filter.values, `${where}.optionsFrom.where.values`) } } : {}) };
  }
  if ((kind === 'select' || kind === 'multiselect') && !out.options && !out.optionsFrom) throw new LayoutError(`${where} needs options or optionsFrom`);
  if (f.visibleWhen !== undefined) {
    const w = record(f.visibleWhen, `${where}.visibleWhen`);
    out.visibleWhen = { path: path(w.path, `${where}.visibleWhen.path`), values: scalars(w.values, `${where}.visibleWhen.values`) };
  }
  if (f.advanced === true) out.advanced = true;
  if (f.fixedOnceSaved === true) out.fixedOnceSaved = true;
  if (f.rename !== undefined) out.rename = endpointKey(f.rename, `${where}.rename`, endpoints);
  if (f.keepWhenHidden === true) out.keepWhenHidden = true;
  if (f.rowRole !== undefined) {
    if (kind !== 'select' || !out.optionsFrom) throw new LayoutError(`${where}.rowRole needs a select with optionsFrom`);
    const role = record(f.rowRole, `${where}.rowRole`);
    out.rowRole = { label: text(role.label, `${where}.rowRole.label`) };
    if (role.flagPath !== undefined) out.rowRole.flagPath = path(role.flagPath, `${where}.rowRole.flagPath`);
    if (role.condition !== undefined) {
      const condition = text(role.condition, `${where}.rowRole.condition`);
      try { parseTemplatePredicate(condition); } catch (error) {
        throw new LayoutError(`${where}.rowRole.condition: ${error instanceof Error ? error.message : String(error)}`);
      }
      out.rowRole.condition = condition;
    }
  }
  if (kind === 'list') {
    if (depth >= STRUCTURED_LIST_LIMITS.depth) throw new LayoutError(`${where} nests lists too deeply`);
    out.item = item(f.item, `${where}.item`, endpoints, depth + 1, true, v2) as StructuredItem;
  }
  if (kind === 'permission') {
    out.action = text(f.action, `${where}.action`);
    if (f.memberAccessPath !== undefined) out.memberAccessPath = path(f.memberAccessPath, `${where}.memberAccessPath`);
  }
  if (f.shared === true) {
    // Shared values sit outside the item: never in a list's rows, where each row is its own value.
    if (depth > 1) throw new LayoutError(`${where}.shared is only for a field of a section or stage`);
    if (!STRUCTURED_SHARED_KINDS.includes(kind as StructuredFieldKind)) throw new LayoutError(`${where}.shared is not for a ${kind} field`);
    if (f.visibleWhen !== undefined || f.fixedOnceSaved === true || f.rename !== undefined) throw new LayoutError(`${where}.shared cannot be combined with visibleWhen, fixedOnceSaved or rename`);
    out.shared = true;
  } else if (f.shared !== undefined && f.shared !== false) throw new LayoutError(`${where}.shared must be true or false`);
  if (f.variableTypes !== undefined) {
    if (kind !== 'variable') throw new LayoutError(`${where}.variableTypes is only for a variable field`);
    out.variableTypes = list(f.variableTypes, `${where}.variableTypes`, STRUCTURED_VARIABLE_TYPES.length).map((type, index) => {
      if (!STRUCTURED_VARIABLE_TYPES.includes(type as StructuredVariableType)) throw new LayoutError(`${where}.variableTypes[${index}] is not a variable type`);
      return type as StructuredVariableType;
    });
  }
  if (kind === 'option-values') out.variablePath = path(f.variablePath, `${where}.variablePath`);
  else if (f.variablePath !== undefined) throw new LayoutError(`${where}.variablePath is only for an option-values field`);
  Object.assign(out, requiresOf(f, where));
  return out;
}

function summaries(value: unknown, where: string): StructuredSummary[] {
  return list(value, where, STRUCTURED_LIST_LIMITS.summary).map((entry, index) => {
    const s = record(entry, `${where}[${index}]`);
    const labels = s.labels === undefined ? undefined : Object.fromEntries(Object.entries(record(s.labels, `${where}[${index}].labels`))
      .map(([key, label]) => [key, text(label, `${where}[${index}].labels.${key}`)]));
    return { path: path(s.path, `${where}[${index}].path`), ...(s.label !== undefined ? { label: text(s.label, `${where}[${index}].label`) } : {}),
      ...(labels ? { labels } : {}), ...(s.when !== undefined ? { when: scalars(s.when, `${where}[${index}].when`) } : {}) };
  });
}

function item(raw: unknown, where: string, endpoints: ReadonlySet<string>, depth: number, withFields: boolean, v2 = false): StructuredItem | Omit<StructuredItem, 'fields'> {
  const i = record(raw, where);
  v2Only(v2, i, ['provides', 'idFrom', 'summary', 'display', 'variables'], where);
  if (i.variables !== undefined && depth > 0) throw new LayoutError(`${where}.variables is only for the layout's item`);
  const provides = i.provides === undefined ? undefined : (() => {
    const p = record(i.provides, `${where}.provides`);
    if ((p.variable === undefined) === (p.option === undefined)) throw new LayoutError(`${where}.provides needs exactly one of variable or option`);
    return p.variable !== undefined ? { variable: path(p.variable, `${where}.provides.variable`) } : { option: path(p.option, `${where}.provides.option`) };
  })();
  if (i.display !== undefined && i.display !== 'cards' && i.display !== 'inline') throw new LayoutError(`${where}.display must be cards or inline`);
  const base = { idPath: path(i.idPath, `${where}.idPath`), labelPath: path(i.labelPath, `${where}.labelPath`), noun: text(i.noun, `${where}.noun`),
    newItem: record(i.newItem, `${where}.newItem`), ...(i.orderable === true ? { orderable: true } : {}),
    ...(i.minItems !== undefined ? { minItems: num(i.minItems, `${where}.minItems`)! } : {}),
    ...(provides ? { provides } : {}), ...(i.idFrom !== undefined ? { idFrom: path(i.idFrom, `${where}.idFrom`) } : {}),
    ...(i.summary !== undefined ? { summary: summaries(i.summary, `${where}.summary`) } : {}),
    ...(i.display !== undefined ? { display: i.display as 'cards' | 'inline' } : {}),
    ...(i.variables !== undefined ? { variables: (() => {
      const v = record(i.variables, `${where}.variables`);
      return { list: path(v.list, `${where}.variables.list`), name: path(v.name, `${where}.variables.name`),
        ...(v.template !== undefined ? { template: path(v.template, `${where}.variables.template`) } : {}),
        ...(v.description !== undefined ? { description: path(v.description, `${where}.variables.description`) } : {}) };
    })() } : {}) };
  if (!withFields) {
    if (i.fieldGroups !== undefined) throw new LayoutError(`${where}.fieldGroups needs a row with fields`);
    return base;
  }
  const fields = list(i.fields, `${where}.fields`, STRUCTURED_LIST_LIMITS.fields).map((f, index) => field(f, `${where}.fields[${index}]`, endpoints, depth, v2));
  if (i.fieldGroups !== undefined) {
    if (!v2 || i.editorGroups !== undefined) throw new LayoutError(`${where}.fieldGroups needs a v2 row with one group declaration`);
    const ids = new Set<string>();
    const assigned = new Set<string>();
    const fieldGroups = list(i.fieldGroups, `${where}.fieldGroups`, STRUCTURED_LIST_LIMITS.sections).map((value, index) => {
      const at = `${where}.fieldGroups[${index}]`;
      const group = record(value, at);
      if (typeof group.id !== 'string' || !KEY.test(group.id) || ids.has(group.id)) throw new LayoutError(`${at}.id must be a unique key`);
      ids.add(group.id);
      const title = text(group.title, `${at}.title`);
      if (group.collapsed !== undefined && typeof group.collapsed !== 'boolean') throw new LayoutError(`${at}.collapsed must be a boolean`);
      const fieldPaths = groupPaths(group.fieldPaths, `${at}.fieldPaths`, fields, assigned);
      return { id: group.id, title, fieldPaths, ...(group.collapsed !== undefined ? { collapsed: group.collapsed } : {}) };
    });
    return { ...base, fields, fieldGroups };
  }
  if (!v2 || i.editorGroups === undefined) return { ...base, fields };
  const names = new Set<string>();
  const assigned = new Set<string>();
  const editorGroups = list(i.editorGroups, `${where}.editorGroups`, STRUCTURED_LIST_LIMITS.sections).map((rawGroup, index) => {
    const at = `${where}.editorGroups[${index}]`;
    const group = record(rawGroup, at);
    const label = text(group.label, `${at}.label`);
    if (names.has(label)) throw new LayoutError(`${at}: duplicate group ${label}`);
    names.add(label);
    return { label, fields: groupPaths(group.fields, `${at}.fields`, fields, assigned) };
  });
  return { ...base, fields, editorGroups };
}

function groupPaths(raw: unknown, where: string, fields: StructuredField[], assigned: Set<string>): string[] {
  return list(raw, where, STRUCTURED_LIST_LIMITS.fields).map(value => {
    const key = path(value, where);
    if (assigned.has(key) || !fields.some(field => field.path === key)) throw new LayoutError(`${where}: unknown or repeated field ${key}`);
    assigned.add(key);
    return key;
  });
}

function panel(raw: unknown, where: string, endpoints: ReadonlySet<string>): StructuredSection['panel'] {
  if (raw === undefined) return undefined;
  const p = record(raw, where);
  const params = p.params === undefined ? undefined : Object.fromEntries(Object.entries(record(p.params, `${where}.params`))
    .map(([key, param]) => [key, text(param, `${where}.params.${key}`)]));
  return { endpoint: endpointKey(p.endpoint, `${where}.endpoint`, endpoints), ...(params ? { params } : {}) };
}

function section(raw: unknown, where: string, endpoints: ReadonlySet<string>, v2: boolean): StructuredSection {
  const s = record(raw, where);
  const sectionPanel = panel(s.panel, `${where}.panel`, endpoints);
  return { title: text(s.title, `${where}.title`), ...(s.help !== undefined ? { help: text(s.help, `${where}.help`) } : {}),
    fields: list(s.fields ?? [], `${where}.fields`, STRUCTURED_LIST_LIMITS.fields).map((f, fieldIndex) => field(f, `${where}.fields[${fieldIndex}]`, endpoints, 1, v2)),
    ...(s.collapsed === true ? { collapsed: true } : {}), ...(sectionPanel ? { panel: sectionPanel } : {}), ...requiresOf(s, where) };
}

function preview(raw: unknown, where: string): StructuredPreviewBlock {
  const b = record(raw, where);
  switch (b.kind) {
    case 'message':
      if (b.from !== undefined && b.from !== 'bot' && b.from !== 'member') throw new LayoutError(`${where}.from must be bot or member`);
      return { kind: 'message', text: path(b.text, `${where}.text`), ...(b.from !== undefined ? { from: b.from as 'bot' | 'member' } : {}) };
    case 'reply':
      if (b.variable !== undefined && (typeof b.variable !== 'string' || !TOKEN.test(b.variable))) throw new LayoutError(`${where}.variable must be a variable name`);
      return { kind: 'reply', ...(b.variable !== undefined ? { variable: b.variable as string } : {}) };
    case 'poll': {
      const from = record(b.options, `${where}.options`);
      return { kind: 'poll', question: path(b.question, `${where}.question`),
        options: { list: path(from.list, `${where}.options.list`), label: path(from.label, `${where}.options.label`) },
        ...(b.multiple !== undefined ? { multiple: path(b.multiple, `${where}.multiple`) } : {}) };
    }
    case 'group': return { kind: 'group', name: path(b.name, `${where}.name`), ...(b.description !== undefined ? { description: path(b.description, `${where}.description`) } : {}) };
    case 'card': return { kind: 'card', title: path(b.title, `${where}.title`), ...(b.body !== undefined ? { body: path(b.body, `${where}.body`) } : {}),
      ...(b.reply !== undefined ? { reply: path(b.reply, `${where}.reply`) } : {}) };
    case 'calendar-entry': return { kind: 'calendar-entry', title: path(b.title, `${where}.title`),
      ...(b.description !== undefined ? { description: path(b.description, `${where}.description`) } : {}) };
    case 'note': return { kind: 'note', text: text(b.text, `${where}.text`) };
    default: throw new LayoutError(`${where}.kind is not a known preview`);
  }
}

const previews = (raw: unknown, where: string) => raw === undefined ? undefined
  : list(raw, where, STRUCTURED_LIST_LIMITS.previews).map((block, index) => preview(block, `${where}[${index}]`));

function stage(raw: unknown, where: string, endpoints: ReadonlySet<string>): StructuredStage {
  const s = record(raw, where);
  if (typeof s.id !== 'string' || !KEY.test(s.id)) throw new LayoutError(`${where}.id must be a key`);
  if (s.icon !== undefined && !(STRUCTURED_ICONS as readonly unknown[]).includes(s.icon)) throw new LayoutError(`${where}.icon is not a known icon`);
  const fields = list(s.fields ?? [], `${where}.fields`, STRUCTURED_LIST_LIMITS.fields).map((f, index) => field(f, `${where}.fields[${index}]`, endpoints, 1, true));
  const stagePreview = previews(s.preview, `${where}.preview`);
  const steps = s.steps === undefined ? undefined : (() => {
    const st = record(s.steps, `${where}.steps`);
    const listPath = path(st.list, `${where}.steps.list`);
    if (!fields.some((candidate) => candidate.kind === 'list' && candidate.path === listPath)) throw new LayoutError(`${where}.steps.list must name a list field of the stage`);
    const stepPreview = previews(st.preview, `${where}.steps.preview`);
    const builtIns = st.builtIns === undefined ? undefined : stepBuiltIns(st.builtIns, `${where}.steps.builtIns`);
    const branches = st.branches === undefined ? undefined : (() => {
      const b = record(st.branches, `${where}.steps.branches`);
      return { path: path(b.path, `${where}.steps.branches.path`), rowPath: path(b.rowPath, `${where}.steps.branches.rowPath`) };
    })();
    return { list: listPath, ...(st.title !== undefined ? { title: path(st.title, `${where}.steps.title`) } : {}),
      ...(stepPreview ? { preview: stepPreview } : {}), ...(st.insertable === true ? { insertable: true } : {}), ...(builtIns ? { builtIns } : {}),
      ...(branches ? { branches } : {}) };
  })();
  const flagPaths = new Set<string>();
  for (const role of fields) {
    const flag = role.rowRole?.flagPath;
    if (!flag) continue;
    const owner = fields.find(f => f.path === steps?.list && f.path === role.optionsFrom?.list)?.item;
    if (!owner?.fields.some(f => f.path === flag && f.kind === 'switch') || flagPaths.has(flag))
      throw new LayoutError(`${where}: rowRole.flagPath must name a distinct switch on the steps list`);
    flagPaths.add(flag);
  }
  const stagePanel = panel(s.panel, `${where}.panel`, endpoints);
  const enabledPath = optPath(s.enabledPath, `${where}.enabledPath`);
  const visibleWhen = s.visibleWhen === undefined ? undefined : (() => {
    const w = record(s.visibleWhen, `${where}.visibleWhen`);
    return { path: path(w.path, `${where}.visibleWhen.path`), values: scalars(w.values, `${where}.visibleWhen.values`) };
  })();
  const provides = s.provides === undefined ? undefined : list(s.provides, `${where}.provides`, 10).map((token, index) => {
    if (typeof token !== 'string' || !TOKEN.test(token)) throw new LayoutError(`${where}.provides[${index}] must be a variable name`);
    return token;
  });
  return { id: s.id, title: text(s.title, `${where}.title`), ...(s.help !== undefined ? { help: text(s.help, `${where}.help`) } : {}),
    ...(s.icon !== undefined ? { icon: s.icon as StructuredIcon } : {}), ...(enabledPath ? { enabledPath } : {}), fields,
    ...(provides?.length ? { provides } : {}),
    ...(stagePreview ? { preview: stagePreview } : {}), ...(steps ? { steps } : {}), ...(stagePanel ? { panel: stagePanel } : {}),
    ...(s.when !== undefined ? { when: text(s.when, `${where}.when`) } : {}), ...(visibleWhen ? { visibleWhen } : {}),
    ...requiresOf(s, where) };
}

function stepBuiltIns(raw: unknown, where: string): StructuredStepBuiltIns {
  const b = record(raw, where);
  const ids = new Set<string>();
  const entries = list(b.entries, `${where}.entries`, STRUCTURED_STEP_BUILT_INS_MAX).map((rawEntry, index): StructuredStepBuiltIn => {
    const at = `${where}.entries[${index}]`;
    const e = record(rawEntry, at);
    if (typeof e.id !== 'string' || !TOKEN.test(e.id)) throw new LayoutError(`${at}.id must be a name`);
    if (ids.has(e.id)) throw new LayoutError(`${at}.id ${e.id} is used twice`);
    ids.add(e.id);
    if (typeof e.stage !== 'string' || !KEY.test(e.stage)) throw new LayoutError(`${at}.stage must be a stage id`);
    for (const flag of ['fixed', 'passesFixed'] as const) {
      if (e[flag] !== undefined && typeof e[flag] !== 'boolean') throw new LayoutError(`${at}.${flag} must be true or false`);
    }
    if (e.fixed === true && e.passesFixed === true) throw new LayoutError(`${at}: a fixed built-in does not move, so it cannot pass others`);
    const condition = e.condition === undefined ? undefined : text(e.condition, `${at}.condition`);
    if (condition) {
      try { parseTemplatePredicate(condition); } catch (error) {
        throw new LayoutError(`${at}.condition cannot be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { id: e.id, stage: e.stage, ...(e.fixed === true ? { fixed: true } : {}), ...(e.passesFixed === true ? { passesFixed: true } : {}),
      ...(condition ? { condition } : {}) };
  });
  return { orderPath: path(b.orderPath, `${where}.orderPath`), entries };
}

/** A built-in names another stage of its timeline that has no steps of its own; no stage is placed twice. */
function checkStepBuiltIns(timelines: readonly StructuredTimeline[]): void {
  const placed = new Set<string>();
  for (const entry of timelines) {
    for (const owner of entry.stages) {
      for (const builtIn of owner.steps?.builtIns?.entries ?? []) {
        const target = entry.stages.find((candidate) => candidate.id === builtIn.stage);
        const where = `layout.view: ${owner.id}.steps.builtIns ${builtIn.id}`;
        if (!target || target === owner) throw new LayoutError(`${where} must name another stage of the same timeline`);
        if (target.steps) throw new LayoutError(`${where}: the stage ${target.id} has steps of its own`);
        if (placed.has(target.id)) throw new LayoutError(`${where}: the stage ${target.id} is placed twice`);
        placed.add(target.id);
      }
    }
  }
}

function timeline(raw: unknown, where: string, endpoints: ReadonlySet<string>): StructuredTimeline {
  const t = record(raw, where);
  if (typeof t.id !== 'string' || !KEY.test(t.id)) throw new LayoutError(`${where}.id must be a key`);
  return { id: t.id, title: text(t.title, `${where}.title`), ...(t.help !== undefined ? { help: text(t.help, `${where}.help`) } : {}),
    stages: list(t.stages, `${where}.stages`, STRUCTURED_LIST_LIMITS.stages).map((s, index) => stage(s, `${where}.stages[${index}]`, endpoints)) };
}

/** `item.variables` names one of the item's list fields whose rows provide that variable. */
function checkVariablesList(layout: StructuredListLayout): void {
  const variables = layout.item.variables;
  if (!variables) return;
  const owner = structuredLayoutFields(layout).find((candidate) => candidate.kind === 'list' && candidate.path === variables.list && !candidate.shared);
  const provides = owner?.item?.provides;
  if (!owner || !provides || !('variable' in provides) || provides.variable !== variables.name) {
    throw new LayoutError(`layout.item.variables.list must name a list field whose rows provide the variable at ${variables.name}`);
  }
}

function timelinePages(raw: unknown, settings: StructuredSection[], stages: StructuredStage[], endpoints: ReadonlySet<string>): StructuredTimelinePage[] {
  const usedSections = new Set<number>();
  const usedStages = new Set<string>();
  const usedIds = new Set<string>();
  const stagesById = new Map(stages.map(candidate => [candidate.id, candidate]));
  const pages = list(raw, 'layout.view.pages', STRUCTURED_LIST_LIMITS.sections).map((entry, index): StructuredTimelinePage => {
    const where = `layout.view.pages[${index}]`;
    const page = record(entry, where);
    if (typeof page.id !== 'string' || !KEY.test(page.id) || usedIds.has(page.id)) throw new LayoutError(`${where}.id must be a unique key`);
    usedIds.add(page.id);
    const presentation = page.presentation;
    if (presentation !== 'timeline' && presentation !== 'form') throw new LayoutError(`${where}.presentation must be timeline or form`);
    const pageSettings = list(page.settings ?? [], `${where}.settings`, settings.length).map(sectionIndex => {
      if (typeof sectionIndex !== 'number' || !Number.isInteger(sectionIndex) || !settings[sectionIndex] || usedSections.has(sectionIndex)) {
        throw new LayoutError(`${where}.settings must reference unique settings sections`);
      }
      usedSections.add(sectionIndex);
      return sectionIndex;
    });
    const pageStages = list(page.stages ?? [], `${where}.stages`, stages.length).map(stageId => {
      const match = typeof stageId === 'string' ? stagesById.get(stageId) : undefined;
      if (!match || usedStages.has(match.id)) throw new LayoutError(`${where}.stages must reference unique stages`);
      if (presentation === 'form' && match.steps) throw new LayoutError(`${where}.stages cannot include a sequence on a form page`);
      usedStages.add(match.id);
      return match.id;
    });
    if (!pageSettings.length && !pageStages.length) throw new LayoutError(`${where} must contain settings or stages`);
    const preview = page.preview === undefined ? undefined : endpointKey(page.preview, `${where}.preview`, endpoints);
    if (preview && presentation !== 'timeline') throw new LayoutError(`${where}.preview requires a timeline`);
    return { id: page.id, title: text(page.title, `${where}.title`), settings: pageSettings, stages: pageStages, presentation, ...(preview ? { preview } : {}) };
  });
  if (usedSections.size !== settings.length || usedStages.size !== stages.length) throw new LayoutError('Every setting and stage must belong to a page');
  return pages;
}

/** Checks a layout against the control's endpoint keys; anything unknown or oversized is refused whole. */
export function parseStructuredListLayout(raw: unknown, endpointKeys: Iterable<string>): StructuredListParseResult {
  try {
    const endpoints = new Set(endpointKeys);
    const value = record(raw, 'layout');
    if (value.kind === STRUCTURED_LIST_KIND) {
      v2Only(false, value, ['view'], 'layout');
      const sections = list(value.sections, 'layout.sections', STRUCTURED_LIST_LIMITS.sections).map((s, index) => section(s, `layout.sections[${index}]`, endpoints, false));
      return { ok: true, layout: { kind: STRUCTURED_LIST_KIND, item: item(value.item, 'layout.item', endpoints, 0, false), sections, view: { kind: 'form', sections } } };
    }
    if (value.kind !== STRUCTURED_LIST_V2_KIND) throw new LayoutError(`layout.kind must be ${STRUCTURED_LIST_KIND} or ${STRUCTURED_LIST_V2_KIND}`);
    const view = record(value.view, 'layout.view');
    const layoutItem = item(value.item, 'layout.item', endpoints, 0, false, true);
    if (view.kind === 'form') {
      const sections = list(view.sections, 'layout.view.sections', STRUCTURED_LIST_LIMITS.sections).map((s, index) => section(s, `layout.view.sections[${index}]`, endpoints, true));
      const layout: StructuredListLayout = { kind: STRUCTURED_LIST_V2_KIND, ...(value.draftSamples === true ? { draftSamples: true } : {}), item: layoutItem, sections, view: { kind: 'form', sections } };
      checkVariablesList(layout);
      return { ok: true, layout };
    }
    if (view.kind !== 'timeline') throw new LayoutError('layout.view.kind must be form or timeline');
    if ((view.stages === undefined) === (view.timelines === undefined)) throw new LayoutError('layout.view needs stages or timelines, not both');
    const timelines: StructuredTimeline[] = view.timelines === undefined
      ? [{ id: 'timeline', title: '', stages: list(view.stages, 'layout.view.stages', STRUCTURED_LIST_LIMITS.stages).map((s, index) => stage(s, `layout.view.stages[${index}]`, endpoints)) }]
      : list(view.timelines, 'layout.view.timelines', STRUCTURED_LIST_LIMITS.timelines).map((t, index) => timeline(t, `layout.view.timelines[${index}]`, endpoints));
    const settings = view.settings === undefined ? []
      : list(view.settings, 'layout.view.settings', STRUCTURED_LIST_LIMITS.sections).map((s, index) => section(s, `layout.view.settings[${index}]`, endpoints, true));
    const stages = timelines.flatMap((entry) => entry.stages);
    if (stages.length > STRUCTURED_LIST_LIMITS.allStages) throw new LayoutError(`layout.view has more than ${STRUCTURED_LIST_LIMITS.allStages} stages`);
    const ids = new Set<string>();
    for (const entry of [...timelines, ...stages]) {
      if (ids.has(entry.id)) throw new LayoutError(`layout.view: the id ${entry.id} is used twice`);
      ids.add(entry.id);
    }
    checkStepBuiltIns(timelines);
    const pages = view.pages === undefined ? undefined : timelinePages(view.pages, settings, stages, endpoints);
    const layout: StructuredListLayout = { kind: STRUCTURED_LIST_V2_KIND, ...(value.draftSamples === true ? { draftSamples: true } : {}), item: layoutItem, sections: [], view: { kind: 'timeline', stages, settings, timelines, ...(pages ? { pages } : {}) } };
    checkVariablesList(layout);
    return { ok: true, layout };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Every field the layout places directly in an item (sections or stages), in order. */
export function structuredLayoutFields(layout: StructuredListLayout): StructuredField[] {
  // A layout built by hand (not parsed) may have only v1 `sections`.
  const view = layout.view as StructuredView | undefined;
  return view?.kind === 'timeline'
    ? [...(view.settings ?? []).flatMap((section) => section.fields), ...view.stages.flatMap((stage) => stage.fields)]
    : (view?.sections ?? layout.sections).flatMap((section) => section.fields);
}

/**
 * v2 `idFrom`: an id for a new row made from its label — letters and digits of the label without accents, lower case,
 * words joined by "-", starting with a letter — and not one of `taken` ("caminhada", "caminhada-2", ...).
 */
export function structuredSlug(source: string, taken: Iterable<string>, fallback = 'item'): string {
  const words = source.normalize('NFKD').replace(/[̀-ͯ]/gu, '').toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  let base = words.join('-').slice(0, 48).replace(/-+$/u, '');
  if (!/^[a-z]/u.test(base)) base = base ? `${fallback}-${base}` : fallback;
  const used = new Set(taken);
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/** Reads a dot path inside an item. */
export function structuredGet(target: unknown, dotPath: string): unknown {
  return dotPath.split('.').reduce<unknown>((value, key) => value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined, target);
}

/** Returns a copy of `target` with `dotPath` set, creating objects on the way. */
export function structuredSet<T extends Record<string, unknown>>(target: T, dotPath: string, next: unknown): T {
  const [head, ...rest] = dotPath.split('.');
  const current = target[head!];
  const child = rest.length
    ? structuredSet(current && typeof current === 'object' && !Array.isArray(current) ? current as Record<string, unknown> : {}, rest.join('.'), next)
    : next;
  return { ...target, [head!]: child };
}

/** Returns a copy of `target` without `dotPath` (parents kept). */
export function structuredDelete<T extends Record<string, unknown>>(target: T, dotPath: string): T {
  const [head, ...rest] = dotPath.split('.');
  if (!Object.hasOwn(target, head!)) return target;
  if (!rest.length) { const { [head!]: _removed, ...kept } = target; return kept as T; }
  const child = target[head!];
  return child && typeof child === 'object' && !Array.isArray(child)
    ? { ...target, [head!]: structuredDelete(child as Record<string, unknown>, rest.join('.')) } : target;
}

/** The item as saved: values of fields hidden by visibleWhen are left out (the plugin's schema defaults apply), nested lists too. */
export function structuredPrune(item: Record<string, unknown>, fields: readonly StructuredField[]): Record<string, unknown> {
  let next = item;
  for (const field of fields) {
    if (field.visibleWhen) {
      const current = structuredGet(next, field.visibleWhen.path);
      if (!field.visibleWhen.values.some((value) => value === current || String(value) === String(current ?? ''))) {
        if (!field.keepWhenHidden) next = structuredDelete(next, field.path);
        continue;
      }
    }
    if (field.kind === 'list' && field.item) {
      const rows = structuredGet(next, field.path);
      if (Array.isArray(rows)) next = structuredSet(next, field.path, rows.map((row) => row && typeof row === 'object' && !Array.isArray(row)
        ? structuredPrune(row as Record<string, unknown>, field.item!.fields) : row));
    }
  }
  return next;
}

/** "events.create.{permissionSuffix|id}" with the item's values ("a|b": a, else b); undefined when a reference is empty. */
export function structuredTemplate(template: string, target: unknown): string | undefined {
  let missing = false;
  const value = template.replace(/\{([A-Za-z][A-Za-z0-9_.]*(?:\|[A-Za-z][A-Za-z0-9_.]*)*)\}/gu, (_match, refs: string) => {
    for (const ref of refs.split('|')) {
      const part = structuredGet(target, ref);
      if ((typeof part === 'string' || typeof part === 'number') && String(part).trim() !== '') return String(part);
    }
    missing = true; return '';
  });
  return missing ? undefined : value;
}

// ---------------------------------------------------------------------------------------------------------------
// Core API 0.3.82: built-in steps among a steps list's rows. The item keeps an order list (built-in ids, '*' per row).

export type StructuredSequenceEntry = { kind: 'row'; index: number } | { kind: 'builtIn'; id: string; builtIn: StructuredStepBuiltIn };

/**
 * The order list made whole for `rowCount` rows: unknown ids and repeats dropped; a missing built-in added at the end, or
 * before the first fixed one unless it passes fixed ones; rows missing a `'*'` added after the last row (before the first
 * fixed built-in when there is none); extra `'*'` dropped from the end.
 */
export function structuredSequence(order: unknown, rowCount: number, builtIns: StructuredStepBuiltIns): string[] {
  const known = new Map(builtIns.entries.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const next: string[] = [];
  for (const value of Array.isArray(order) ? order : []) {
    if (value === STRUCTURED_SEQUENCE_ROW) { next.push(value); continue; }
    if (typeof value !== 'string' || !known.has(value) || seen.has(value)) continue;
    seen.add(value); next.push(value);
  }
  const firstFixed = () => next.findIndex((value) => known.get(value)?.fixed === true);
  for (const entry of builtIns.entries) {
    if (seen.has(entry.id)) continue;
    const fixedAt = firstFixed();
    if (entry.fixed || entry.passesFixed || fixedAt < 0) next.push(entry.id); else next.splice(fixedAt, 0, entry.id);
  }
  let rows = next.filter((value) => value === STRUCTURED_SEQUENCE_ROW).length;
  for (; rows > rowCount; rows--) next.splice(next.lastIndexOf(STRUCTURED_SEQUENCE_ROW), 1);
  for (; rows < rowCount; rows++) {
    const last = next.lastIndexOf(STRUCTURED_SEQUENCE_ROW);
    const fixedAt = firstFixed();
    next.splice(last >= 0 ? last + 1 : fixedAt >= 0 ? fixedAt : next.length, 0, STRUCTURED_SEQUENCE_ROW);
  }
  return next;
}

/** The entries of a whole order list, rows numbered in their list's order. */
export function structuredSequenceEntries(order: readonly string[], builtIns: StructuredStepBuiltIns): StructuredSequenceEntry[] {
  let row = 0;
  return order.flatMap((value): StructuredSequenceEntry[] => {
    if (value === STRUCTURED_SEQUENCE_ROW) return [{ kind: 'row', index: row++ }];
    const builtIn = builtIns.entries.find((entry) => entry.id === value);
    return builtIn ? [{ kind: 'builtIn', id: value, builtIn }] : [];
  });
}

/**
 * Moves the entry at `position` of a whole order list one place up (-1) or down (1). Two rows swap in their list
 * (`swapRows`, the order is unchanged); otherwise the order changes. Undefined when the move is not allowed: at an end, a
 * fixed built-in, or a row (or a built-in that doesn't pass fixed ones) crossing a fixed built-in.
 */
export function structuredSequenceMove(order: readonly string[], position: number, direction: -1 | 1, builtIns: StructuredStepBuiltIns):
  { order: string[]; swapRows?: [number, number] | undefined } | undefined {
  const target = position + direction;
  if (position < 0 || position >= order.length || target < 0 || target >= order.length) return undefined;
  const entry = (value: string) => builtIns.entries.find((candidate) => candidate.id === value);
  const moving = order[position]!; const other = order[target]!;
  const movingEntry = entry(moving); const otherEntry = entry(other);
  if (movingEntry?.fixed) return undefined;
  if (otherEntry?.fixed && !movingEntry?.passesFixed) return undefined;
  if (moving === STRUCTURED_SEQUENCE_ROW && other === STRUCTURED_SEQUENCE_ROW) {
    const rowAt = order.slice(0, position).filter((value) => value === STRUCTURED_SEQUENCE_ROW).length;
    return { order: [...order], swapRows: [rowAt, rowAt + direction] };
  }
  const next = [...order];
  next[position] = other; next[target] = moving;
  return { order: next };
}

/**
 * Where a row may be added: slots (0..length) not separated from the rows by a fixed built-in. With no rows, the slots
 * before the first fixed built-in.
 */
export function structuredSequenceRowSlots(order: readonly string[], builtIns: StructuredStepBuiltIns): { first: number; last: number } {
  const fixed = (value: string) => builtIns.entries.some((entry) => entry.id === value && entry.fixed);
  const firstRow = order.indexOf(STRUCTURED_SEQUENCE_ROW);
  const lastRow = order.lastIndexOf(STRUCTURED_SEQUENCE_ROW);
  if (firstRow < 0) {
    const fixedAt = order.findIndex(fixed);
    return { first: 0, last: fixedAt < 0 ? order.length : fixedAt };
  }
  let first = firstRow; while (first > 0 && !fixed(order[first - 1]!)) first--;
  let last = lastRow + 1; while (last < order.length && !fixed(order[last]!)) last++;
  return { first, last };
}

/** A row added at `slot` of a whole order list: the new order and the index the row takes in its list. */
export function structuredSequenceInsertRow(order: readonly string[], slot: number): { order: string[]; rowIndex: number } {
  const at = Math.max(0, Math.min(slot, order.length));
  return { order: [...order.slice(0, at), STRUCTURED_SEQUENCE_ROW, ...order.slice(at)],
    rowIndex: order.slice(0, at).filter((value) => value === STRUCTURED_SEQUENCE_ROW).length };
}

/** The order list without the `'*'` of row `rowIndex`. */
export function structuredSequenceRemoveRow(order: readonly string[], rowIndex: number): string[] {
  let row = -1;
  const at = order.findIndex((value) => value === STRUCTURED_SEQUENCE_ROW && ++row === rowIndex);
  return at < 0 ? [...order] : [...order.slice(0, at), ...order.slice(at + 1)];
}

/** The stage whose steps list is `listPath` and places built-ins among its rows (a row's list changes reach its order list). */
export function structuredSequenceStepsStage(layout: StructuredListLayout, listPath: string): StructuredStage | undefined {
  return layout.view.kind === 'timeline' ? layout.view.stages.find((stage) => stage.steps?.list === listPath && stage.steps.builtIns) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Core API 0.3.87: branches among a steps list's rows.

/** Where a steps list keeps its branches: the item's list at `path`, and each row's arm id at `rowPath`. */
/** Optional read-only walkthrough operation. Send the unsaved item, scenario,
 * ordered responses and current lookup query. Only the reachable prefix is
 * replayed. A missing question means the preview has reached its outputs. */
export interface StructuredWalkthroughRequest {
  item: Record<string,unknown>;
  scenario: Record<string,string>;
  responses: Array<{key:string;value:unknown}>;
  query?: string;
}
export interface StructuredWalkthroughResult {
  question?: {key:string;index:number;label:string;required:boolean;search:boolean;options:Array<{label:string;value:unknown}>};
  trace: Array<{label:string;value:string;index:number;rule?:string}>;
  skipped: Array<{label:string;rule:string}>;
  warnings:string[];
  variables:Record<string,unknown>;
  outputs:Array<{label:string;text:string}>;
}

export interface StructuredStepBranches { path: string; rowPath: string }
/** One path of a branch: taken when the branch's variable holds one of `values`. */
export interface StructuredBranchArm { id: string; values: TemplateScalar[]; when?: string | undefined }
export interface StructuredBranch {
  id: string;
  /** The variable the branch follows; '' while not chosen. */
  on: string;
  /** The arm this branch sits in; none at the top of the list. */
  in?: string | undefined;
  arms: StructuredBranchArm[];
  /** The path for every other value (and for no answer). */
  otherwise?: { id: string } | undefined;
}
export const STRUCTURED_BRANCH_LIMITS = { branches: 30, arms: 8, depth: 3, values: 50 } as const;

const scalarValue = (value: unknown): value is TemplateScalar =>
  typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));

/** The item's branches as stored, read leniently: rows that are not branches are dropped. */
export function structuredBranches(raw: unknown): StructuredBranch[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): StructuredBranch[] => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const b = entry as Record<string, unknown>;
    if (typeof b.id !== 'string' || !b.id) return [];
    const arms = Array.isArray(b.arms) ? b.arms.flatMap((arm): StructuredBranchArm[] => {
      if (!arm || typeof arm !== 'object' || typeof (arm as Record<string, unknown>).id !== 'string') return [];
      const a = arm as Record<string, unknown>;
      return [{ id: String(a.id), values: Array.isArray(a.values) ? a.values.filter(scalarValue) : [],
        ...(typeof a.when === 'string' ? { when: a.when } : {}) }];
    }) : [];
    const otherwise = b.otherwise && typeof b.otherwise === 'object' && typeof (b.otherwise as Record<string, unknown>).id === 'string'
      ? { id: String((b.otherwise as Record<string, unknown>).id) } : undefined;
    return [{ id: b.id, on: typeof b.on === 'string' ? b.on : '', ...(typeof b.in === 'string' && b.in ? { in: b.in } : {}), arms,
      ...(otherwise ? { otherwise } : {}) }];
  });
}

/** Every arm id of the branches, with its branch. */
export function structuredBranchArms(branches: readonly StructuredBranch[]): Map<string, { branch: StructuredBranch; otherwise: boolean; index: number }> {
  const arms = new Map<string, { branch: StructuredBranch; otherwise: boolean; index: number }>();
  for (const branch of branches) {
    branch.arms.forEach((arm, index) => arms.set(arm.id, { branch, otherwise: false, index }));
    if (branch.otherwise) arms.set(branch.otherwise.id, { branch, otherwise: true, index: branch.arms.length });
  }
  return arms;
}

/** The arms from the outermost to `armId` itself ([] for none, or an arm no branch has). Cycles end the walk. */
export function structuredBranchPath(branches: readonly StructuredBranch[], armId: string | undefined): string[] {
  const arms = structuredBranchArms(branches);
  const path: string[] = [];
  for (let arm = armId; arm && arms.has(arm) && !path.includes(arm) && path.length <= STRUCTURED_BRANCH_LIMITS.depth; arm = arms.get(arm)!.branch.in) path.unshift(arm);
  return path;
}

/** The arms of every branch, in the branch's order (`otherwise` last). */
export function structuredBranchArmIds(branch: StructuredBranch): string[] {
  return [...branch.arms.map((arm) => arm.id), ...(branch.otherwise ? [branch.otherwise.id] : [])];
}

const valuesCondition = (token: string, values: readonly TemplateScalar[], negate: boolean): string => {
  if (values.length === 1 && !negate) return `${token} == ${JSON.stringify(values[0])}`;
  if (values.length === 1) return `${token} != ${JSON.stringify(values[0])}`;
  return `${token} ${negate ? 'notIn' : 'in'} ${JSON.stringify(values)}`;
};

/**
 * When one arm is taken, as a condition: its values, or (otherwise) none of the other arms' values. '' when it always
 * holds (an otherwise arm with no other values); undefined while the branch is incomplete (no variable, an arm with no
 * values): such an arm is never taken.
 */
export function structuredBranchArmCondition(branch: StructuredBranch, armId: string): string | undefined {
  if (branch.arms.some(arm => arm.when !== undefined)) {
    const index = branch.arms.findIndex(arm => arm.id === armId);
    if (index < 0 && branch.otherwise?.id !== armId) return undefined;
    const rule = (arm: StructuredBranchArm) => arm.when === undefined
      ? branch.on && arm.values.length ? valuesCondition(branch.on, arm.values, false) : ''
      : arm.when.trim();
    const previous = branch.arms.slice(0, index < 0 ? branch.arms.length : index).map(rule).filter(Boolean);
    const excluded = previous.length ? `none(${previous.map(source => `(${source})`).join(' || ')})` : '';
    if (index < 0) return excluded;
    const own = rule(branch.arms[index]!);
    return own ? (excluded ? `(${own}) && ${excluded}` : own) : undefined;
  }
  if (!branch.on) return undefined;
  const arm = branch.arms.find((candidate) => candidate.id === armId);
  if (arm) return arm.values.length ? valuesCondition(branch.on, arm.values, false) : undefined;
  if (branch.otherwise?.id !== armId) return undefined;
  const taken = [...new Set(branch.arms.flatMap((candidate) => candidate.values))];
  // A value missing (the question not asked) counts as otherwise: `available` keeps "notIn" from reading it as false.
  return taken.length ? `(unavailable(${branch.on}) || ${valuesCondition(branch.on, taken, true)})` : '';
}

/**
 * The condition a row of `armId` is asked under: every arm around it, joined. '' for none; undefined when an arm on the
 * way is incomplete (the row is never asked).
 */
export function structuredRowBranchCondition(branches: readonly StructuredBranch[], armId: string | undefined): string | undefined {
  const arms = structuredBranchArms(branches);
  const parts: string[] = [];
  for (const id of structuredBranchPath(branches, armId)) {
    const condition = structuredBranchArmCondition(arms.get(id)!.branch, id);
    if (condition === undefined) return undefined;
    if (condition) parts.push(condition);
  }
  return parts.length === 0 ? '' : parts.length === 1 ? parts[0]! : parts.map((part) => `(${part})`).join(' && ');
}

/** A node of a steps list drawn with its branches: an entry of the sequence, or a branch with its arms. */
export type StructuredBranchNode =
  | { kind: 'entry'; position: number; entry: StructuredSequenceEntry }
  | { kind: 'branch'; branch: StructuredBranch; arms: Array<{ id: string; otherwise: boolean; nodes: StructuredBranchNode[] }> };

/**
 * The sequence as a tree of branches, and what is wrong with it (rows of a branch apart, arms out of order, an unknown
 * arm, a built-in step inside a branch, a branch inside itself). Rows naming an unknown arm are drawn at the top. A branch
 * with no rows yet is drawn where `anchors` puts it (the position of the entry it goes before), else at the end.
 */
export function structuredBranchTree(entries: readonly StructuredSequenceEntry[], rowArm: (rowIndex: number) => string | undefined,
  branches: readonly StructuredBranch[]): { nodes: StructuredBranchNode[]; issues: string[] } {
  const issues: string[] = [];
  const arms = structuredBranchArms(branches);
  const known = new Set(branches.map((branch) => branch.id));
  for (const branch of branches) {
    if (branch.in && !arms.has(branch.in)) issues.push(`A branch sits in a path that does not exist (${branch.id}).`);
    if (branch.in && structuredBranchPath(branches, branch.in).some((arm) => arms.get(arm)!.branch.id === branch.id)) issues.push(`A branch sits inside itself (${branch.id}).`);
  }
  const root: StructuredBranchNode[] = [];
  // The open arms, outermost first: each with the node list rows go into.
  const open: Array<{ arm: string; branch: string; nodes: StructuredBranchNode[] }> = [];
  const closed = new Set<string>();
  const block = new Map<string, Extract<StructuredBranchNode, { kind: 'branch' }>>();
  const target = () => open.at(-1)?.nodes ?? root;
  entries.forEach((entry, position) => {
    let path = entry.kind === 'row' ? structuredBranchPath(branches, rowArm(entry.index)) : [];
    if (entry.kind === 'row' && rowArm(entry.index) && !path.length) issues.push(`Row ${entry.index + 1} names a path that does not exist.`);
    // A built-in step is in no path: it closes every open branch (one between the rows of a path splits it, which the
    // check below reports as rows apart).
    // Close the arms this entry is not in.
    let keep = 0;
    while (keep < open.length && keep < path.length && open[keep]!.arm === path[keep]) keep++;
    while (open.length > keep) {
      const done = open.pop()!;
      const stillInBranch = keep < path.length && path.length > open.length && arms.get(path[open.length]!)?.branch.id === done.branch;
      if (!stillInBranch) closed.add(done.branch);
      else {
        // The next arm of the same branch: it must come later in the branch's order.
        const branch = arms.get(path[open.length]!)!.branch;
        const order = structuredBranchArmIds(branch);
        if (order.indexOf(path[open.length]!) < order.indexOf(done.arm)) issues.push(`The paths of a branch are out of order (${branch.id}).`);
      }
    }
    // Open the arms the entry is in.
    for (let depth = open.length; depth < path.length; depth++) {
      const arm = path[depth]!;
      const branch = arms.get(arm)!.branch;
      let node = block.get(branch.id);
      if (!node || closed.has(branch.id)) {
        if (closed.has(branch.id)) { issues.push(`The rows of a branch are apart (${branch.id}).`); closed.delete(branch.id); }
        node = { kind: 'branch', branch, arms: structuredBranchArmIds(branch).map((id) => ({ id, otherwise: id === branch.otherwise?.id, nodes: [] })) };
        block.set(branch.id, node);
        target().push(node);
      }
      open.push({ arm, branch: branch.id, nodes: node.arms.find((candidate) => candidate.id === arm)!.nodes });
    }
    target().push({ kind: 'entry', position, entry });
  });
  // Branches with no rows at all: drawn inside their arm, or at the end.
  for (const branch of branches) {
    if (block.has(branch.id) || !known.has(branch.id)) continue;
    const node: StructuredBranchNode = { kind: 'branch', branch, arms: structuredBranchArmIds(branch).map((id) => ({ id, otherwise: id === branch.otherwise?.id, nodes: [] })) };
    block.set(branch.id, node);
    const parent = branch.in ? block.get(arms.get(branch.in)?.branch.id ?? '')?.arms.find((arm) => arm.id === branch.in) : undefined;
    (parent?.nodes ?? root).push(node);
  }
  if (branches.length > STRUCTURED_BRANCH_LIMITS.branches) issues.push(`At most ${STRUCTURED_BRANCH_LIMITS.branches} branches.`);
  return { nodes: root, issues: [...new Set(issues)] };
}

/**
 * One step of an entry at `position` among branches. A row next to a row of the same path swaps with it (`swap`, as
 * without branches); at the edge of its path it crosses into the neighbouring path or out of the branch, and next to a
 * branch it enters that branch's nearest path (`arm`: the row's new path, its place unchanged). A built-in step next to
 * a branch jumps over the whole branch (`jump`: that many single steps). Undefined where nothing moves.
 */
export function structuredBranchStep(entries: readonly StructuredSequenceEntry[], rowArm: (rowIndex: number) => string | undefined,
  branches: readonly StructuredBranch[], position: number, delta: -1 | 1):
  { kind: 'swap' } | { kind: 'arm'; arm: string | undefined } | { kind: 'jump'; steps: number } | undefined {
  const entry = entries[position];
  if (!entry) return undefined;
  const pathOf = (at: number) => {
    const found = entries[at];
    return found?.kind === 'row' ? structuredBranchPath(branches, rowArm(found.index)) : [];
  };
  const own = pathOf(position);
  const neighbour = entries[position + delta];
  if (entry.kind === 'builtIn') {
    if (!neighbour) return undefined;
    if (!pathOf(position + delta).length) return { kind: 'swap' };
    let steps = 0;
    while (entries[position + delta * (steps + 1)] && pathOf(position + delta * (steps + 1)).length) steps++;
    return entries[position + delta * (steps + 1)] || delta === 1 || steps ? { kind: 'jump', steps } : undefined;
  }
  const next = neighbour ? pathOf(position + delta) : [];
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((arm, index) => arm === b[index]);
  if (neighbour && same(own, next)) return { kind: 'swap' };
  if (neighbour && next.length > own.length && own.every((arm, index) => next[index] === arm)) return { kind: 'arm', arm: next[own.length] };
  if (!own.length) return undefined;
  const arms = structuredBranchArms(branches);
  const last = own.at(-1)!;
  const order = structuredBranchArmIds(arms.get(last)!.branch);
  const beside = order[order.indexOf(last) + delta];
  return { kind: 'arm', arm: beside ?? own.at(-2) };
}

/**
 * Where a row goes to join a path at its end (`arm`; undefined: outside every branch, right after the outermost branch
 * the row `from` is in, else at the end). Positions are in `entries`; the slot is before the entry now at that place.
 */
export function structuredBranchArmSlot(entries: readonly StructuredSequenceEntry[], rowArm: (rowIndex: number) => string | undefined,
  branches: readonly StructuredBranch[], arm: string | undefined, from?: number | undefined): number {
  const pathOf = (entry: StructuredSequenceEntry) => entry.kind === 'row' ? structuredBranchPath(branches, rowArm(entry.index)) : [];
  if (!arm) {
    const outer = from === undefined ? undefined : pathOf(entries[from]!)[0];
    if (!outer) return entries.length;
    const branch = structuredBranchArms(branches).get(outer)!.branch;
    const inBranch = new Set(structuredBranchArmIds(branch));
    let end = -1;
    entries.forEach((entry, position) => { if (inBranch.has(pathOf(entry)[0] ?? '')) end = position; });
    return end + 1;
  }
  const target = structuredBranchPath(branches, arm);
  if (!target.length) return entries.length;
  const arms = structuredBranchArms(branches);
  // The end of this path, else the end of the paths before it in its branch, else where the branch starts, else the
  // end of the path the branch sits in.
  const at = (path: readonly string[], depth: number) => path.length > depth && arms.get(path[depth]!)!.branch.id === arms.get(target[depth]!)!.branch.id
    && path.slice(0, depth).every((value, index) => value === target[index]);
  const order = structuredBranchArmIds(arms.get(arm)!.branch);
  const depth = target.length - 1;
  let end = -1; let start = -1;
  entries.forEach((entry, position) => {
    const path = pathOf(entry);
    if (!at(path, depth)) return;
    if (start < 0) start = position;
    if (order.indexOf(path[depth]!) <= order.indexOf(arm)) end = position;
  });
  if (end >= 0) return end + 1;
  if (start >= 0) return start;
  return depth ? structuredBranchArmSlot(entries, rowArm, branches, target[depth - 1]) : structuredBranchArmSlot(entries, rowArm, branches, undefined, undefined);
}
