/**
 * structured-list.v1 (Core API 0.3.52): a plugin-described editor for a configuration value that is a list of
 * objects (event profiles, calendars, ...). The plugin's `layout` endpoint (a declared read operation) returns the
 * layout; WABP's generic.structured-list.v1 builder edits the list with it and saves the whole value through the
 * ordinary configuration save, which validates it against the plugin's schema. Paths are dot paths inside an item.
 */
export const STRUCTURED_LIST_KIND = 'structured-list.v1' as const;
export const STRUCTURED_LIST_LIMITS = { sections: 30, fields: 60, options: 300, depth: 3, text: 4000 } as const;

export type StructuredValue = string | number | boolean;
export interface StructuredOption { value: string; label: string }

export interface StructuredField {
  path: string;
  label: string;
  kind: 'text' | 'textarea' | 'number' | 'switch' | 'select' | 'multiselect' | 'time' | 'string-list' | 'template' | 'list' | 'permission';
  help?: string | undefined;
  placeholder?: string | undefined;
  min?: number | undefined;
  max?: number | undefined;
  unit?: string | undefined;
  /** select/multiselect: fixed options. */
  options?: StructuredOption[] | undefined;
  /** select/multiselect: options from a list of the top-level item, e.g. { list: 'questions', value: 'key', label: 'prompt' }. */
  optionsFrom?: { list: string; value: string; label?: string | undefined } | undefined;
  /** Shown only while another path of the same item holds one of these values; a hidden field's value is left out when saving. */
  visibleWhen?: { path: string; values: StructuredValue[] } | undefined;
  /** Editable only on items not yet saved (stable ids). With `rename`, a saved value changes through that endpoint. */
  fixedOnceSaved?: boolean | undefined;
  /** An endpoint key that renames a saved value: POST { itemId, parentId?, from, to }. */
  rename?: string | undefined;
  /** list: the nested items. */
  item?: StructuredItem | undefined;
  /** permission: the permission action, with {path} references to fields of the item, e.g. "events.create.{permissionSuffix}". */
  action?: string | undefined;
  /** Core API 0.3.55: kept in the section's closed "Advanced" part. */
  advanced?: boolean | undefined;
  /** permission: a boolean path of the item meaning "every scope member may do it" (shown with the permission editor). */
  memberAccessPath?: string | undefined;
}

export interface StructuredItem {
  idPath: string;
  labelPath: string;
  noun: string;
  newItem: Record<string, unknown>;
  fields: StructuredField[];
  orderable?: boolean | undefined;
  minItems?: number | undefined;
}

export interface StructuredSection {
  title: string;
  help?: string | undefined;
  /** Core API 0.3.55: the section starts closed. */
  collapsed?: boolean | undefined;
  fields: StructuredField[];
  /** A console-view panel for the saved item from an endpoint key; params may reference item paths as {path}. */
  panel?: { endpoint: string; params?: Record<string, string> | undefined } | undefined;
}

export interface StructuredListLayout {
  kind: typeof STRUCTURED_LIST_KIND;
  item: Omit<StructuredItem, 'fields'>;
  sections: StructuredSection[];
}

export type StructuredListParseResult = { ok: true; layout: StructuredListLayout } | { ok: false; reason: string };

class LayoutError extends Error {}
const KINDS = new Set(['text', 'textarea', 'number', 'switch', 'select', 'multiselect', 'time', 'string-list', 'template', 'list', 'permission']);
const PATH = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*){0,5}$/;
const KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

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

function options(value: unknown, where: string): StructuredOption[] {
  return list(value, where, STRUCTURED_LIST_LIMITS.options).map((entry, index) => {
    const row = record(entry, `${where}[${index}]`);
    return { value: typeof row.value === 'string' ? row.value : text(row.value, `${where}[${index}].value`), label: text(row.label, `${where}[${index}].label`) };
  });
}

function field(raw: unknown, where: string, endpoints: ReadonlySet<string>, depth: number): StructuredField {
  const f = record(raw, where);
  const kind = f.kind;
  if (typeof kind !== 'string' || !KINDS.has(kind)) throw new LayoutError(`${where}.kind is not a known field`);
  const out: StructuredField = { path: path(f.path, `${where}.path`), label: text(f.label, `${where}.label`), kind: kind as StructuredField['kind'] };
  const help = optText(f.help, `${where}.help`); if (help) out.help = help;
  const placeholder = optText(f.placeholder, `${where}.placeholder`); if (placeholder) out.placeholder = placeholder;
  const min = num(f.min, `${where}.min`); if (min !== undefined) out.min = min;
  const max = num(f.max, `${where}.max`); if (max !== undefined) out.max = max;
  const unit = optText(f.unit, `${where}.unit`); if (unit) out.unit = unit;
  if (f.options !== undefined) out.options = options(f.options, `${where}.options`);
  if (f.optionsFrom !== undefined) {
    const from = record(f.optionsFrom, `${where}.optionsFrom`);
    out.optionsFrom = { list: path(from.list, `${where}.optionsFrom.list`), value: path(from.value, `${where}.optionsFrom.value`),
      ...(from.label !== undefined ? { label: path(from.label, `${where}.optionsFrom.label`) } : {}) };
  }
  if ((kind === 'select' || kind === 'multiselect') && !out.options && !out.optionsFrom) throw new LayoutError(`${where} needs options or optionsFrom`);
  if (f.visibleWhen !== undefined) {
    const w = record(f.visibleWhen, `${where}.visibleWhen`);
    out.visibleWhen = { path: path(w.path, `${where}.visibleWhen.path`), values: list(w.values, `${where}.visibleWhen.values`, 50).map((value, index) => {
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw new LayoutError(`${where}.visibleWhen.values[${index}] must be a scalar`);
      return value;
    }) };
  }
  if (f.advanced === true) out.advanced = true;
  if (f.fixedOnceSaved === true) out.fixedOnceSaved = true;
  if (f.rename !== undefined) out.rename = endpointKey(f.rename, `${where}.rename`, endpoints);
  if (kind === 'list') {
    if (depth >= STRUCTURED_LIST_LIMITS.depth) throw new LayoutError(`${where} nests lists too deeply`);
    out.item = item(f.item, `${where}.item`, endpoints, depth + 1, true) as StructuredItem;
  }
  if (kind === 'permission') {
    out.action = text(f.action, `${where}.action`);
    if (f.memberAccessPath !== undefined) out.memberAccessPath = path(f.memberAccessPath, `${where}.memberAccessPath`);
  }
  return out;
}

function item(raw: unknown, where: string, endpoints: ReadonlySet<string>, depth: number, withFields: boolean): StructuredItem | Omit<StructuredItem, 'fields'> {
  const i = record(raw, where);
  const base = { idPath: path(i.idPath, `${where}.idPath`), labelPath: path(i.labelPath, `${where}.labelPath`), noun: text(i.noun, `${where}.noun`),
    newItem: record(i.newItem, `${where}.newItem`), ...(i.orderable === true ? { orderable: true } : {}),
    ...(i.minItems !== undefined ? { minItems: num(i.minItems, `${where}.minItems`)! } : {}) };
  if (!withFields) return base;
  return { ...base, fields: list(i.fields, `${where}.fields`, STRUCTURED_LIST_LIMITS.fields).map((f, index) => field(f, `${where}.fields[${index}]`, endpoints, depth)) };
}

/** Checks a layout against the control's endpoint keys; anything unknown or oversized is refused whole. */
export function parseStructuredListLayout(raw: unknown, endpointKeys: Iterable<string>): StructuredListParseResult {
  try {
    const endpoints = new Set(endpointKeys);
    const value = record(raw, 'layout');
    if (value.kind !== STRUCTURED_LIST_KIND) throw new LayoutError(`layout.kind must be ${STRUCTURED_LIST_KIND}`);
    const sections = list(value.sections, 'layout.sections', STRUCTURED_LIST_LIMITS.sections).map((s, index) => {
      const section = record(s, `layout.sections[${index}]`);
      const panel = section.panel === undefined ? undefined : (() => {
        const p = record(section.panel, `layout.sections[${index}].panel`);
        const params = p.params === undefined ? undefined : Object.fromEntries(Object.entries(record(p.params, `layout.sections[${index}].panel.params`))
          .map(([key, param]) => [key, text(param, `layout.sections[${index}].panel.params.${key}`)]));
        return { endpoint: endpointKey(p.endpoint, `layout.sections[${index}].panel.endpoint`, endpoints), ...(params ? { params } : {}) };
      })();
      return { title: text(section.title, `layout.sections[${index}].title`), ...(section.help !== undefined ? { help: text(section.help, `layout.sections[${index}].help`) } : {}),
        fields: list(section.fields ?? [], `layout.sections[${index}].fields`, STRUCTURED_LIST_LIMITS.fields).map((f, fieldIndex) => field(f, `layout.sections[${index}].fields[${fieldIndex}]`, endpoints, 1)),
        ...(section.collapsed === true ? { collapsed: true } : {}), ...(panel ? { panel } : {}) };
    });
    return { ok: true, layout: { kind: STRUCTURED_LIST_KIND, item: item(value.item, 'layout.item', endpoints, 0, false), sections } };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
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
      if (!field.visibleWhen.values.some((value) => value === current || String(value) === String(current ?? ''))) { next = structuredDelete(next, field.path); continue; }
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
