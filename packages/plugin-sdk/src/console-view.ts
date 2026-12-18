/**
 * Core API 0.3.41. A console view a plugin returns from one of its declared read operations,
 * for the host's generic renderer (`generic.console-view.v1`). The host draws the blocks with its
 * own components: plugins never ship code into the operator console. Every action names an
 * endpoint key of the panel's `builderEndpoints`, so it can only reach the plugin's own declared
 * operations on the shared route.
 */
import { parsePluginRequires } from './plugin-requires';

export const CONSOLE_VIEW_KIND = 'console-view.v1' as const;
export const CONSOLE_VIEW_LIMITS = { blocks: 50, rows: 500, columns: 12, fields: 40, actions: 12, text: 4000 } as const;

export type ConsoleViewTone = 'default' | 'muted' | 'success' | 'warning' | 'error' | 'info';
export type ConsoleViewCell = string | number | boolean | null;

export interface ConsoleViewAction {
  label: string;
  /** A key of the panel's builderEndpoints. */
  endpoint: string;
  /** Values for the endpoint's `:placeholder` query parameters. */
  params?: Record<string, string> | undefined;
  /** JSON body sent with the POST. Form fields are merged into it under their keys. */
  body?: Record<string, unknown> | undefined;
  confirm?: { title: string; text?: string | undefined } | undefined;
  tone?: 'default' | 'primary' | 'danger' | undefined;
  /**
   * Core API 0.3.55: the button opens a dialog with these fields (titled by `confirm.title`, else the label) and posts their
   * values merged into `body`. Not for a form's `submit`.
   */
  fields?: ConsoleViewField[] | undefined;
  /** Core API 0.3.103: other plugins this action works with (plugin-requires.ts); the button is disabled without them. */
  requires?: string[] | undefined;
}

export interface ConsoleViewLookup {
  endpoint: string;
  params?: Record<string, string> | undefined;
  dependsOn?: string[] | undefined;
}

export const CONSOLE_WORKFLOW_ROUTE = 'host.workflow.route';

export interface ConsoleWorkflowRouting {
  /** Exact answer values that can take a different route. The empty value is reserved for the default. */
  choices: string[];
  destinations: Array<{ value: string; label: string }>;
}

export interface ConsoleViewField {
  key: string;
  label: string;
  /**
   * `time` is HH:MM local time; `date` (Core API 0.3.50) is a YYYY-MM-DD calendar date; `multiselect` holds a list of
   * option values. `workflow` (Core API 0.3.49) edits a
   * workflow program ({ version: 1, nodes }) with the host's workflow editor; `catalog` names the endpoint that lists
   * the actions it may use.
   */
  kind: 'text' | 'textarea' | 'number' | 'switch' | 'select' | 'multiselect' | 'time' | 'date' | 'workflow';
  value?: string | number | boolean | string[] | Record<string, unknown> | null | undefined;
  options?: Array<{ value: string; label: string }> | undefined;
  help?: string | undefined;
  required?: boolean | undefined;
  /** A declared read endpoint for a searchable select. */
  lookup?: ConsoleViewLookup | undefined;
  /** `workflow` only: a key of the panel's builderEndpoints that returns `{ actions }` (Core API 0.3.49). */
  catalog?: string | undefined;
  /** Core API 0.3.98: edit a local choice-based routing program in place of a workflow action catalog. */
  routing?: ConsoleWorkflowRouting | undefined;
  /** Shows the field only while another field of the same form holds one of these values (Core API 0.3.49). */
  visibleWhen?: { field: string; values: string[] } | undefined;
  /** Core API 0.3.103: other plugins this setting works with (plugin-requires.ts); drawn "Needs …", greyed out without them. */
  requires?: string[] | undefined;
}

export type ConsoleViewBlock =
  | { type: 'heading'; text: string }
  | { type: 'link'; text: string; href: string }
  | { type: 'text'; text: string; tone?: ConsoleViewTone | undefined }
  | { type: 'alert'; tone: 'info' | 'success' | 'warning' | 'error'; title: string; text?: string | undefined }
  | { type: 'stats'; items: Array<{ label: string; value: string | number; tone?: ConsoleViewTone | undefined }> }
  | {
      type: 'table';
      columns: Array<{ key: string; label: string }>;
      rows: Array<{ id: string; cells: Record<string, ConsoleViewCell>; actions?: ConsoleViewAction[] | undefined }>;
      emptyText?: string | undefined;
      truncated?: boolean | undefined;
    }
  | { type: 'form'; id: string; fields: ConsoleViewField[]; submit: ConsoleViewAction; requires?: string[] | undefined }
  | { type: 'actions'; items: ConsoleViewAction[]; requires?: string[] | undefined }
  | {
      /** Core API 0.3.98: a single item in the shared structured editor, saved to a plugin operation. */
      type: 'structured-list';
      id: string;
      item: Record<string, unknown>;
      /** A structured-list.v2 layout. The item is mounted at the data path "item", index 0. */
      layout: Record<string, unknown>;
      capabilities?: Record<string, unknown> | undefined;
      draftCapabilities?: string | undefined;
      /** Receives { item }. Returns this block with the current item and action guards. */
      submit: ConsoleViewAction;
      /** Buttons are available once the editor has saved. */
      actions: ConsoleViewAction[];
      /** Core API 0.3.103: other plugins the whole editor works with (plugin-requires.ts). */
      requires?: string[] | undefined;
    };

export interface ConsoleView {
  kind: typeof CONSOLE_VIEW_KIND;
  title?: string | undefined;
  blocks: ConsoleViewBlock[];
}

/**
 * What an action's endpoint may answer besides any JSON (Core API 0.3.50): a `notice` the console shows the operator
 * instead of the generic "done", for results worth reading (a size check, a count). Plain text, at most 4000 characters.
 */
export function consoleViewActionNotice(response: unknown): { text: string; tone: 'success' | 'info' | 'warning' } | undefined {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return undefined;
  const notice = (response as Record<string, unknown>).notice;
  if (typeof notice === 'string' && notice.trim() && notice.length <= CONSOLE_VIEW_LIMITS.text) return { text: notice, tone: 'success' };
  if (!notice || typeof notice !== 'object' || Array.isArray(notice)) return undefined;
  const { text: noticeText, tone: noticeTone } = notice as Record<string, unknown>;
  if (typeof noticeText !== 'string' || !noticeText.trim() || noticeText.length > CONSOLE_VIEW_LIMITS.text) return undefined;
  return { text: noticeText, tone: noticeTone === 'info' || noticeTone === 'warning' ? noticeTone : 'success' };
}

export type ConsoleViewParseResult = { ok: true; view: ConsoleView } | { ok: false; reason: string };

const TONES = new Set(['default', 'muted', 'success', 'warning', 'error', 'info']);
const ALERT_TONES = new Set(['info', 'success', 'warning', 'error']);
const ACTION_TONES = new Set(['default', 'primary', 'danger']);
const FIELD_KINDS = new Set(['text', 'textarea', 'number', 'switch', 'select', 'multiselect', 'time', 'date', 'workflow']);
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

class ViewError extends Error {}
const requiresOf = (value: Record<string, unknown>, where: string): { requires?: string[] } => {
  try {
    const requires = parsePluginRequires(value.requires, where);
    return requires ? { requires } : {};
  } catch (error) {
    throw new ViewError(error instanceof Error ? error.message : String(error));
  }
};
const record = (value: unknown, where: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ViewError(`${where} must be an object`);
  return value as Record<string, unknown>;
};
const text = (value: unknown, where: string, optional = false): string | undefined => {
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > CONSOLE_VIEW_LIMITS.text) throw new ViewError(`${where} must be text`);
  return value;
};
const list = (value: unknown, where: string, max: number): unknown[] => {
  if (!Array.isArray(value) || value.length > max) throw new ViewError(`${where} must be a list of at most ${max}`);
  return value;
};
const key = (value: unknown, where: string): string => {
  if (typeof value !== 'string' || !KEY.test(value)) throw new ViewError(`${where} must be a key`);
  return value;
};
const tone = <T extends string>(value: unknown, allowed: Set<string>, where: string): T | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.has(value)) throw new ViewError(`${where} is not a known tone`);
  return value as T;
};

function action(raw: unknown, where: string, endpoints: ReadonlySet<string>, withFields = true): ConsoleViewAction {
  const value = record(raw, where);
  const endpoint = key(value.endpoint, `${where}.endpoint`);
  if (!endpoints.has(endpoint)) throw new ViewError(`${where}.endpoint ${endpoint} is not one of the panel's endpoints`);
  const params = value.params === undefined ? undefined : Object.fromEntries(Object.entries(record(value.params, `${where}.params`))
    .map(([name, param]) => [key(name, `${where}.params`), text(param, `${where}.params.${name}`)!]));
  const confirm = value.confirm === undefined ? undefined : (() => {
    const c = record(value.confirm, `${where}.confirm`);
    return { title: text(c.title, `${where}.confirm.title`)!, ...(c.text !== undefined ? { text: text(c.text, `${where}.confirm.text`)! } : {}) };
  })();
  const body = value.body === undefined ? undefined : record(value.body, `${where}.body`);
  const actionTone = tone<'default' | 'primary' | 'danger'>(value.tone, ACTION_TONES, `${where}.tone`);
  if (value.fields !== undefined && !withFields) throw new ViewError(`${where}.fields is only for buttons`);
  const fields = value.fields === undefined ? undefined : formFields(value.fields, where, endpoints);
  return { label: text(value.label, `${where}.label`)!, endpoint, ...(params ? { params } : {}), ...(body ? { body } : {}),
    ...(confirm ? { confirm } : {}), ...(actionTone ? { tone: actionTone } : {}), ...(fields?.length ? { fields } : {}),
    ...requiresOf(value, where) };
}

function formFields(raw: unknown, where: string, endpoints: ReadonlySet<string>): ConsoleViewField[] {
  const fields = list(raw, `${where}.fields`, CONSOLE_VIEW_LIMITS.fields).map((rawField, index) => {
    const f = record(rawField, `${where}.fields[${index}]`);
    const kind = f.kind;
    if (typeof kind !== 'string' || !FIELD_KINDS.has(kind)) throw new ViewError(`${where}.fields[${index}].kind is not a known field`);
    const options = f.options === undefined ? undefined : list(f.options, `${where}.fields[${index}].options`, 200).map((o, i) => {
      const opt = record(o, `${where}.fields[${index}].options[${i}]`);
      return { value: text(opt.value, `${where}.fields[${index}].options[${i}].value`)!, label: text(opt.label, `${where}.fields[${index}].options[${i}].label`)! };
    });
    const lookup = f.lookup === undefined ? undefined : (() => {
      const field = `${where}.fields[${index}].lookup`;
      const source = record(f.lookup, field);
      const endpoint = key(source.endpoint, field + '.endpoint');
      if (kind !== 'select' || !endpoints.has(endpoint)) throw new ViewError(field + ' must name one of the panel’s endpoints for a select');
      const params = source.params === undefined ? undefined : Object.fromEntries(
        Object.entries(record(source.params, field + '.params')).map(([name, value]) => [key(name, field + '.params'), text(value, field + '.params')!]));
      const dependsOn = source.dependsOn === undefined ? undefined :
        list(source.dependsOn, field + '.dependsOn', CONSOLE_VIEW_LIMITS.fields).map(value => key(value, field + '.dependsOn'));
      return { endpoint, ...(params ? { params } : {}), ...(dependsOn ? { dependsOn } : {}) };
    })();
    if ((kind === 'select' || kind === 'multiselect') && !options?.length && !lookup) throw new ViewError(`${where}.fields[${index}] needs options`);
    const v = f.value;
    if (kind === 'workflow') {
      if (v !== undefined && v !== null) record(v, `${where}.fields[${index}].value`);
    } else if (kind === 'multiselect') {
      if (v !== undefined && (!Array.isArray(v) || v.some((item) => typeof item !== 'string'))) throw new ViewError(`${where}.fields[${index}].value must be a list of option values`);
    } else if (v !== undefined && v !== null && typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new ViewError(`${where}.fields[${index}].value is not a field value`);
    if (kind === 'time' && typeof v === 'string' && !TIME.test(v)) throw new ViewError(`${where}.fields[${index}].value must be HH:MM`);
    if (kind === 'date' && typeof v === 'string' && v !== '' && !DATE.test(v)) throw new ViewError(`${where}.fields[${index}].value must be YYYY-MM-DD`);
    const catalog = f.catalog === undefined ? undefined : key(f.catalog, `${where}.fields[${index}].catalog`);
    const routing = f.routing === undefined ? undefined : (() => {
      const field = `${where}.fields[${index}].routing`;
      if (kind !== 'workflow' || catalog !== undefined) throw new ViewError(field + ' requires a workflow field without a catalog');
      const source = record(f.routing, field);
      const choices = list(source.choices, field + '.choices', 200).map(value => text(value, field + '.choices')!);
      const destinations = list(source.destinations, field + '.destinations', 200).map(raw => {
        const option = record(raw, field + '.destinations');
        return { value: text(option.value, field + '.destinations.value')!, label: text(option.label, field + '.destinations.label')! };
      });
      if (!destinations.length || new Set(choices).size !== choices.length ||
        new Set(destinations.map(option => option.value)).size !== destinations.length) throw new ViewError(field + ' needs distinct choices and destinations');
      return { choices, destinations };
    })();
    if (kind === 'workflow' && !routing && (!catalog || !endpoints.has(catalog))) throw new ViewError(`${where}.fields[${index}].catalog must be one of the panel's endpoints`);
    if (kind !== 'workflow' && catalog !== undefined) throw new ViewError(`${where}.fields[${index}].catalog is only for workflow fields`);
    const visibleWhen = f.visibleWhen === undefined ? undefined : (() => {
      const w = record(f.visibleWhen, `${where}.fields[${index}].visibleWhen`);
      return { field: key(w.field, `${where}.fields[${index}].visibleWhen.field`),
        values: list(w.values, `${where}.fields[${index}].visibleWhen.values`, 50).map((item, i) => text(item, `${where}.fields[${index}].visibleWhen.values[${i}]`)!) };
    })();
    return { key: key(f.key, `${where}.fields[${index}].key`), label: text(f.label, `${where}.fields[${index}].label`)!, kind: kind as ConsoleViewField['kind'],
      ...(v !== undefined ? { value: v as ConsoleViewField['value'] } : {}), ...(options ? { options } : {}),
      ...(f.help !== undefined ? { help: text(f.help, `${where}.fields[${index}].help`)! } : {}), ...(f.required === true ? { required: true } : {}),
      ...(catalog ? { catalog } : {}), ...(routing ? { routing } : {}), ...(lookup ? { lookup } : {}), ...(visibleWhen ? { visibleWhen } : {}),
      ...requiresOf(f, `${where}.fields[${index}]`) };
  });
  const fieldKeys = new Set(fields.map((field) => field.key));
  const earlier = new Set<string>();
  for (const [index, field] of fields.entries()) {
    if (field.visibleWhen && (field.visibleWhen.field === field.key || !fieldKeys.has(field.visibleWhen.field))) {
      throw new ViewError(`${where}.fields[${index}].visibleWhen.field must be another field of this form`);
    }
    if (field.lookup?.dependsOn?.some(parent => !earlier.has(parent))) {
      throw new ViewError(`${where}.fields[${index}].lookup.dependsOn must name earlier fields`);
    }
    earlier.add(field.key);
  }
  return fields;
}

function cell(value: unknown, where: string): ConsoleViewCell {
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value as ConsoleViewCell;
  if (typeof value === 'string' && value.length <= CONSOLE_VIEW_LIMITS.text) return value;
  throw new ViewError(`${where} must be text, a number, a boolean or null`);
}

function block(raw: unknown, where: string, endpoints: ReadonlySet<string>): ConsoleViewBlock {
  const value = record(raw, where);
  switch (value.type) {
    case 'link': {
      const href = new URL(text(value.href, where + '.href')!);
      if (href.protocol !== 'https:' || href.username || href.password) throw new ViewError('Links require an HTTPS URL.');
      return { type: 'link', text: text(value.text, where + '.text')!, href: href.href };
    }
    case 'heading': return { type: 'heading', text: text(value.text, `${where}.text`)! };
    case 'text': {
      const t = tone<ConsoleViewTone>(value.tone, TONES, `${where}.tone`);
      return { type: 'text', text: text(value.text, `${where}.text`)!, ...(t ? { tone: t } : {}) };
    }
    case 'alert': return { type: 'alert', tone: tone<'info' | 'success' | 'warning' | 'error'>(value.tone, ALERT_TONES, `${where}.tone`) ?? 'info',
      title: text(value.title, `${where}.title`)!, ...(value.text !== undefined ? { text: text(value.text, `${where}.text`)! } : {}) };
    case 'stats': return { type: 'stats', items: list(value.items, `${where}.items`, CONSOLE_VIEW_LIMITS.columns).map((item, index) => {
      const row = record(item, `${where}.items[${index}]`);
      const v = row.value;
      if (!(typeof v === 'number' && Number.isFinite(v)) && typeof v !== 'string') throw new ViewError(`${where}.items[${index}].value must be text or a number`);
      const t = tone<ConsoleViewTone>(row.tone, TONES, `${where}.items[${index}].tone`);
      return { label: text(row.label, `${where}.items[${index}].label`)!, value: v as string | number, ...(t ? { tone: t } : {}) };
    }) };
    case 'table': {
      const columns = list(value.columns, `${where}.columns`, CONSOLE_VIEW_LIMITS.columns).map((column, index) => {
        const c = record(column, `${where}.columns[${index}]`);
        return { key: key(c.key, `${where}.columns[${index}].key`), label: text(c.label, `${where}.columns[${index}].label`)! };
      });
      const columnKeys = new Set(columns.map((column) => column.key));
      const rows = list(value.rows, `${where}.rows`, CONSOLE_VIEW_LIMITS.rows).map((rawRow, index) => {
        const row = record(rawRow, `${where}.rows[${index}]`);
        const cells = record(row.cells, `${where}.rows[${index}].cells`);
        for (const name of Object.keys(cells)) if (!columnKeys.has(name)) throw new ViewError(`${where}.rows[${index}] has no column ${name}`);
        const actions = row.actions === undefined ? undefined
          : list(row.actions, `${where}.rows[${index}].actions`, CONSOLE_VIEW_LIMITS.actions).map((a, i) => action(a, `${where}.rows[${index}].actions[${i}]`, endpoints));
        return { id: text(row.id, `${where}.rows[${index}].id`)!,
          cells: Object.fromEntries(Object.entries(cells).map(([name, v]) => [name, cell(v, `${where}.rows[${index}].cells.${name}`)])),
          ...(actions ? { actions } : {}) };
      });
      return { type: 'table', columns, rows, ...(value.emptyText !== undefined ? { emptyText: text(value.emptyText, `${where}.emptyText`)! } : {}),
        ...(value.truncated === true ? { truncated: true } : {}) };
    }
    case 'form': {
      const fields = formFields(value.fields, where, endpoints);
      return { type: 'form', id: key(value.id, `${where}.id`), fields, submit: action(value.submit, `${where}.submit`, endpoints, false),
        ...requiresOf(value, where) };
    }
    case 'structured-list': {
      const submit = action(value.submit, where + '.submit', endpoints, false);
      if (submit.endpoint === 'state' || submit.confirm) throw new ViewError(where + '.submit must save directly to a panel operation');
      const draftCapabilities = value.draftCapabilities === undefined ? undefined : key(value.draftCapabilities, where + '.draftCapabilities');
      if (draftCapabilities && (draftCapabilities === 'state' || !endpoints.has(draftCapabilities))) {
        throw new ViewError(where + '.draftCapabilities must be a declared panel operation');
      }
      return { type: 'structured-list', id: key(value.id, where + '.id'), item: record(value.item, where + '.item'),
        layout: record(value.layout, where + '.layout'),
        ...(value.capabilities === undefined ? {} : { capabilities: record(value.capabilities, where + '.capabilities') }),
        ...(draftCapabilities ? { draftCapabilities } : {}), submit,
        actions: list(value.actions ?? [], where + '.actions', CONSOLE_VIEW_LIMITS.actions).map((a, i) => action(a, where + '.actions[' + i + ']', endpoints)),
        ...requiresOf(value, where) };
    }
    case 'actions': return { type: 'actions', items: list(value.items, `${where}.items`, CONSOLE_VIEW_LIMITS.actions).map((a, i) => action(a, `${where}.items[${i}]`, endpoints)),
      ...requiresOf(value, where) };
    default: throw new ViewError(`${where}.type is not a known block`);
  }
}

/** Checks a view against the panel's endpoint keys; anything unknown or oversized is refused whole. */
export function parseConsoleView(raw: unknown, endpointKeys: Iterable<string>): ConsoleViewParseResult {
  try {
    const endpoints = new Set(endpointKeys);
    const value = record(raw, 'view');
    if (value.kind !== CONSOLE_VIEW_KIND) throw new ViewError(`view.kind must be ${CONSOLE_VIEW_KIND}`);
    const blocks = list(value.blocks, 'view.blocks', CONSOLE_VIEW_LIMITS.blocks).map((b, index) => block(b, `view.blocks[${index}]`, endpoints));
    return { ok: true, view: { kind: CONSOLE_VIEW_KIND, ...(value.title !== undefined ? { title: text(value.title, 'view.title')! } : {}), blocks } };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The URL an action calls: its endpoint with the console context (scopeId, runtimeBindingId) and
 * the action's own params substituted. Unfilled placeholders refuse the action.
 */
export function consoleViewActionUrl(endpointTemplate: string, context: Record<string, string>, params: Record<string, string> = {}): string {
  const values = { ...context, ...params };
  const url = endpointTemplate.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? encodeURIComponent(values[name]!) : match);
  if (/:[A-Za-z]/.test(url.replace(/^[a-z]+:\/\//i, ''))) throw new Error('The action endpoint has an unfilled placeholder.');
  return url;
}
