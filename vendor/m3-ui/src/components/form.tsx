import * as React from "react";
import { cn } from "../lib/cn.js";
import { DisabledContext, FloatingLabelContext, floatsLabel } from "./form-context.js";

/* Store --------------------------------------------------------------------------------------- */

export type NamePath = string | number | ReadonlyArray<string | number>;
type Values = Record<string, unknown>;

export interface Rule {
  required?: boolean | undefined;
  message?: React.ReactNode | undefined;
  max?: number | undefined;
  min?: number | undefined;
  len?: number | undefined;
  pattern?: RegExp | undefined;
  type?: "string" | "number" | "boolean" | "url" | "email" | "array" | "integer" | "float" | undefined;
  whitespace?: boolean | undefined;
  warningOnly?: boolean | undefined;
  validator?: ((rule: Rule, value: any) => Promise<unknown> | void) | undefined;
}
export type RuleOrFactory = Rule | ((form: FormInstance) => Rule);

export interface FieldError { name: Array<string | number>; errors: string[] }
export interface ValidateErrorEntity<V = Values> { values: V; errorFields: FieldError[]; outOfDate: boolean }

export interface FormInstance<V = any> {
  getFieldValue: (name: NamePath) => any;
  getFieldsValue: (nameList?: NamePath[] | true) => V;
  setFieldValue: (name: NamePath, value: unknown) => void;
  setFieldsValue: (values: Partial<V> | Values) => void;
  setFields: (fields: Array<{ name: NamePath; value?: unknown; errors?: string[] | undefined }>) => void;
  resetFields: (fields?: NamePath[]) => void;
  validateFields: (nameList?: NamePath[]) => Promise<V>;
  submit: () => void;
  isFieldsTouched: (nameList?: NamePath[] | boolean, allTouched?: boolean) => boolean;
  isFieldTouched: (name: NamePath) => boolean;
  getFieldError: (name: NamePath) => string[];
}

const toPath = (name: NamePath): Array<string | number> => (Array.isArray(name) ? [...name] : [name as string | number]);
const keyOf = (name: NamePath) => JSON.stringify(toPath(name));

function getIn(source: unknown, path: Array<string | number>): unknown {
  let cur = source;
  for (const part of path) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string | number, unknown>)[part];
  }
  return cur;
}
function setIn(source: unknown, path: Array<string | number>, value: unknown): unknown {
  if (path.length === 0) return value;
  const [head, ...tail] = path as [string | number, ...Array<string | number>];
  const base = Array.isArray(source) ? [...source] : typeof source === "object" && source !== null ? { ...(source as Values) } : typeof head === "number" ? [] : {};
  (base as Record<string | number, unknown>)[head] = setIn((base as Record<string | number, unknown>)[head], tail, value);
  return base;
}
function deepMerge(target: unknown, source: unknown): unknown {
  if (typeof source !== "object" || source === null || Array.isArray(source)) return source;
  const out: Values = typeof target === "object" && target !== null && !Array.isArray(target) ? { ...(target as Values) } : {};
  for (const [k, v] of Object.entries(source as Values)) out[k] = deepMerge(out[k], v);
  return out;
}
const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

interface FieldEntry { name: Array<string | number>; rules: RuleOrFactory[]; label: React.ReactNode; initialValue?: unknown }

class FormStore {
  values: Values = {};
  initial: Values = {};
  errors = new Map<string, string[]>();
  touched = new Set<string>();
  fields = new Map<string, FieldEntry>();
  listeners = new Set<() => void>();
  callbacks: { onFinish?: ((values: any) => void) | undefined; onFinishFailed?: ((error: ValidateErrorEntity) => void) | undefined; onValuesChange?: ((changed: any, all: any) => void) | undefined } = {};
  version = 0;
  instance: FormInstance;

  constructor() {
    this.instance = {
      getFieldValue: (name) => getIn(this.values, toPath(name)),
      getFieldsValue: (nameList) => {
        if (!nameList || nameList === true) return this.values;
        let out: unknown = {};
        for (const n of nameList) out = setIn(out, toPath(n), getIn(this.values, toPath(n)));
        return out as Values;
      },
      setFieldValue: (name, value) => { this.values = setIn(this.values, toPath(name), value) as Values; this.notify(); },
      setFieldsValue: (values) => { this.values = deepMerge(this.values, values) as Values; this.notify(); },
      setFields: (fields) => {
        for (const f of fields) {
          if ("value" in f) this.values = setIn(this.values, toPath(f.name), f.value) as Values;
          if (f.errors) this.errors.set(keyOf(f.name), f.errors);
        }
        this.notify();
      },
      resetFields: (names) => {
        if (!names) {
          this.values = structuredCloneSafe(this.initial);
          for (const field of this.fields.values()) if (field.initialValue !== undefined && getIn(this.values, field.name) === undefined) this.values = setIn(this.values, field.name, field.initialValue) as Values;
          this.errors.clear(); this.touched.clear();
        } else {
          for (const n of names) {
            const path = toPath(n);
            this.values = setIn(this.values, path, structuredCloneSafe(getIn(this.initial, path) ?? this.fields.get(keyOf(n))?.initialValue)) as Values;
            this.errors.delete(keyOf(n)); this.touched.delete(keyOf(n));
          }
        }
        this.notify();
      },
      validateFields: (nameList) => this.validate(nameList),
      submit: () => { void this.validate().then((v) => this.callbacks.onFinish?.(v), (e: ValidateErrorEntity) => this.callbacks.onFinishFailed?.(e)); },
      isFieldsTouched: (nameList) => (Array.isArray(nameList) ? nameList.some((n) => this.touched.has(keyOf(n))) : this.touched.size > 0),
      isFieldTouched: (name) => this.touched.has(keyOf(name)),
      getFieldError: (name) => this.errors.get(keyOf(name)) ?? [],
    };
  }

  notify() { this.version++; for (const l of [...this.listeners]) l(); }
  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  getVersion = () => this.version;

  change(name: Array<string | number>, value: unknown) {
    this.values = setIn(this.values, name, value) as Values;
    this.touched.add(keyOf(name));
    this.notify();
    if (this.callbacks.onValuesChange) this.callbacks.onValuesChange(setIn({}, name, value), this.values);
    if (this.errors.has(keyOf(name))) void this.validate([name]).catch(() => undefined);
  }

  async validateOne(field: FieldEntry): Promise<string[]> {
    const value = getIn(this.values, field.name);
    const label = typeof field.label === "string" && field.label.trim() ? field.label : String(field.name[field.name.length - 1] ?? "Field");
    const problems: string[] = [];
    for (const r of field.rules) {
      const rule = typeof r === "function" ? r(this.instance) : r;
      const say = (fallback: string) => problems.push(typeof rule.message === "string" ? rule.message : fallback);
      const asText = typeof value === "string" ? value : undefined;
      if (rule.required && (isEmpty(value) || (rule.whitespace && asText !== undefined && asText.trim() === ""))) { say(`'${label}' is required`); continue; }
      if (isEmpty(value)) continue;
      if (rule.whitespace && asText !== undefined && asText.trim() === "") { say(`'${label}' cannot be empty`); continue; }
      const measured = typeof value === "number" && rule.type !== "string" ? value : Array.isArray(value) ? value.length : asText?.length;
      if (rule.type === "email" && asText !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(asText)) say(`'${label}' is not a valid email`);
      else if (rule.type === "url" && asText !== undefined && !/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(asText)) say(`'${label}' is not a valid URL`);
      else if ((rule.type === "number" || rule.type === "integer" || rule.type === "float") && typeof value !== "number") say(`'${label}' is not a number`);
      else if (rule.type === "integer" && !Number.isInteger(value)) say(`'${label}' is not an integer`);
      else if (rule.pattern && asText !== undefined && !rule.pattern.test(asText)) say(`'${label}' does not match the expected format`);
      else if (rule.len !== undefined && measured !== undefined && measured !== rule.len) say(`'${label}' must be exactly ${rule.len} characters`);
      else if (rule.min !== undefined && measured !== undefined && measured < rule.min) say(typeof value === "number" ? `'${label}' cannot be less than ${rule.min}` : `'${label}' must be at least ${rule.min} characters`);
      else if (rule.max !== undefined && measured !== undefined && measured > rule.max) say(typeof value === "number" ? `'${label}' cannot be greater than ${rule.max}` : `'${label}' cannot be longer than ${rule.max} characters`);
      if (rule.validator) {
        try { await rule.validator(rule, value); } catch (error) { problems.push(error instanceof Error ? error.message : typeof error === "string" ? error : String(rule.message ?? `'${label}' is invalid`)); }
      }
      if (rule.warningOnly) problems.length = 0;
    }
    return problems;
  }

  async validate(nameList?: NamePath[]): Promise<Values> {
    const wanted = nameList ? new Set(nameList.map(keyOf)) : null;
    const errorFields: FieldError[] = [];
    for (const [key, field] of this.fields) {
      if (wanted && !wanted.has(key)) continue;
      const problems = await this.validateOne(field);
      if (problems.length) { this.errors.set(key, problems); errorFields.push({ name: field.name, errors: problems }); }
      else this.errors.delete(key);
    }
    this.notify();
    if (errorFields.length) {
      const failure: ValidateErrorEntity = { values: this.values, errorFields, outOfDate: false };
      throw failure;
    }
    return this.values;
  }
}
function structuredCloneSafe<T>(value: T): T {
  try { return structuredClone(value); } catch { return value; }
}

const stores = new WeakMap<FormInstance, FormStore>();
function useStore(instance?: FormInstance): FormStore {
  const own = React.useRef<FormStore | null>(null);
  if (instance) {
    const known = stores.get(instance);
    if (known) return known;
  }
  if (!own.current) own.current = new FormStore();
  return own.current;
}

function useForm<V = any>(form?: FormInstance<V>): [FormInstance<V>] {
  const ref = React.useRef<FormInstance<V> | null>(null);
  if (!ref.current) {
    if (form) ref.current = form;
    else { const store = new FormStore(); stores.set(store.instance, store); ref.current = store.instance as FormInstance<V>; }
  }
  return [ref.current];
}

const FormContext = React.createContext<{ store: FormStore; layout: "vertical" | "horizontal" | "inline"; requiredMark: boolean | "optional" } | null>(null);

function useFormInstance<V = any>(): FormInstance<V> {
  const ctx = React.useContext(FormContext);
  if (!ctx) throw new Error("Form.useFormInstance is used outside a Form.");
  return ctx.store.instance as FormInstance<V>;
}

/** Watches one field, or a selector over all values (its result is reused while it serialises the same). */
function useWatch<V, K extends keyof V & string>(name: K, form: FormInstance<V>): V[K];
function useWatch<T = any>(name: NamePath | ((values: any) => unknown), form?: FormInstance): T;
function useWatch(name: NamePath | ((values: any) => unknown), form?: FormInstance): any {
  const ctx = React.useContext(FormContext);
  const store = form ? stores.get(form) : ctx?.store;
  const subscribe = React.useCallback((l: () => void) => store?.subscribe(l) ?? (() => undefined), [store]);
  const last = React.useRef<{ key: string; value: unknown } | null>(null);
  const value = React.useSyncExternalStore(subscribe, () => {
    if (!store) return undefined;
    if (typeof name !== "function") return getIn(store.values, toPath(name));
    const next = name(store.values);
    let key: string;
    try { key = JSON.stringify(next) ?? "undefined"; } catch { return next; }
    if (last.current?.key !== key) last.current = { key, value: next };
    return last.current.value;
  });
  return value;
}

/* Form ---------------------------------------------------------------------------------------- */

export interface FormProps<V = any> extends Omit<React.FormHTMLAttributes<HTMLFormElement>, "onSubmit" | "onChange"> {
  form?: FormInstance<V> | undefined;
  layout?: "vertical" | "horizontal" | "inline" | undefined;
  initialValues?: Partial<V> | Values | undefined;
  onFinish?: ((values: V) => void) | undefined;
  onFinishFailed?: ((error: ValidateErrorEntity<V>) => void) | undefined;
  onValuesChange?: ((changed: Partial<V>, all: V) => void) | undefined;
  disabled?: boolean | undefined;
  preserve?: boolean | undefined;
  requiredMark?: boolean | "optional" | undefined;
  component?: "form" | "div" | false | undefined;
  size?: "small" | "middle" | "large" | undefined;
  colon?: boolean | undefined;
  labelCol?: unknown;
  wrapperCol?: unknown;
}

function FormRoot<V = any>({ form, layout = "horizontal", initialValues, onFinish, onFinishFailed, onValuesChange, disabled, preserve: _p, requiredMark = true,
  component = "form", size: _size, colon: _c, labelCol: _l, wrapperCol: _w, className, children, ...rest }: FormProps<V>) {
  const store = useStore(form as FormInstance | undefined);
  const seeded = React.useRef(false);
  if (!seeded.current) {
    seeded.current = true;
    if (initialValues) { store.initial = structuredCloneSafe(initialValues as Values); store.values = deepMerge(store.initial, store.values) as Values; }
  }
  store.callbacks = { onFinish: onFinish as (v: any) => void, onFinishFailed: onFinishFailed as (e: ValidateErrorEntity) => void, onValuesChange: onValuesChange as (c: any, a: any) => void };
  const inherited = React.useContext(DisabledContext);
  const body = (
    <DisabledContext.Provider value={disabled ?? inherited}>
      <FormContext.Provider value={{ store, layout, requiredMark }}>{children}</FormContext.Provider>
    </DisabledContext.Provider>
  );
  const classes = cn(layout === "inline" ? "flex flex-wrap items-start gap-x-4" : "flex flex-col", className);
  if (component === "div" || component === false) return <div data-ui="form" className={classes} {...(rest as React.HTMLAttributes<HTMLDivElement>)}>{body}</div>;
  return (
    <form
      data-ui="form"
      className={classes}
      noValidate
      onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); store.instance.submit(); }}
      onReset={(event) => { event.preventDefault(); store.instance.resetFields(); }}
      {...rest}
    >
      {body}
    </form>
  );
}

/* Form.Item ----------------------------------------------------------------------------------- */

export interface FormItemProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "children"> {
  name?: NamePath | undefined;
  colon?: boolean | undefined;
  label?: React.ReactNode | undefined;
  rules?: RuleOrFactory[] | undefined;
  valuePropName?: string | undefined;
  trigger?: string | undefined;
  getValueFromEvent?: ((...args: any[]) => unknown) | undefined;
  getValueProps?: ((value: any) => Record<string, unknown>) | undefined;
  normalize?: ((value: any, prev: any, all: any) => any) | undefined;
  initialValue?: unknown;
  extra?: React.ReactNode | undefined;
  help?: React.ReactNode | undefined;
  required?: boolean | undefined;
  noStyle?: boolean | undefined;
  hidden?: boolean | undefined;
  dependencies?: NamePath[] | undefined;
  shouldUpdate?: boolean | ((prev: any, next: any) => boolean) | undefined;
  validateStatus?: "success" | "warning" | "error" | "validating" | "" | undefined;
  htmlFor?: string | undefined;
  tooltip?: React.ReactNode | undefined;
  layout?: "vertical" | "horizontal" | undefined;
  children?: React.ReactNode | ((form: FormInstance) => React.ReactNode);
}

function defaultValueFromEvent(valuePropName: string, ...args: unknown[]): unknown {
  const first = args[0] as { target?: Record<string, unknown> } | undefined;
  if (first && typeof first === "object" && "target" in first && first.target && typeof first.target === "object") {
    if (valuePropName in first.target) return first.target[valuePropName];
    return first.target.value;
  }
  return first;
}

const ListPrefixContext = React.createContext<Array<string | number>>([]);

function FormItem({ name, label, rules, valuePropName = "value", trigger = "onChange", getValueFromEvent, getValueProps, normalize, initialValue, extra, help, required,
  noStyle, hidden, dependencies, shouldUpdate, validateStatus, htmlFor, tooltip: _t, colon: _colon, layout: ownLayout, className, style, children, ...rest }: FormItemProps) {
  const ctx = React.useContext(FormContext);
  const prefix = React.useContext(ListPrefixContext);
  const generatedId = React.useId();
  const store = ctx?.store;
  const path = name === undefined ? undefined : [...prefix, ...toPath(name)];
  const key = path ? keyOf(path) : undefined;
  React.useSyncExternalStore(store ? store.subscribe : noopSubscribe, store ? store.getVersion : zero);

  React.useEffect(() => {
    if (!store || !path || !key) return;
    store.fields.set(key, { name: path, rules: rules ?? [], label, initialValue });
    if (initialValue !== undefined && getIn(store.values, path) === undefined) {
      store.values = setIn(store.values, path, initialValue) as Values;
      store.notify();
    }
    return () => { store.fields.delete(key); };
  });
  React.useEffect(() => {
    if (!store || !key || !dependencies?.length) return;
    let previous = dependencies.map((d) => getIn(store.values, toPath(d)));
    return store.subscribe(() => {
      const now = dependencies.map((d) => getIn(store.values, toPath(d)));
      if (now.some((v, i) => v !== previous[i]) && store.touched.has(key)) void store.validate([path!]).catch(() => undefined);
      previous = now;
    });
  }, [store, key, dependencies?.map(String).join("|")]);

  const errors = key ? store?.errors.get(key) ?? [] : [];
  const status = validateStatus ?? (errors.length ? "error" : undefined);
  const isRequired = required ?? (rules ?? []).some((r) => typeof r !== "function" && r.required);
  const id = htmlFor ?? (path ? `form_item_${path.join("_")}` : generatedId);

  let control: React.ReactNode;
  if (typeof children === "function") {
    control = store ? children(store.instance) : null;
  } else if (store && path && React.isValidElement(children)) {
    const child = children as React.ReactElement<Record<string, unknown>>;
    const current = getIn(store.values, path);
    const injected: Record<string, unknown> = getValueProps ? getValueProps(current) : { [valuePropName]: current };
    const original = child.props[trigger] as ((...args: unknown[]) => void) | undefined;
    injected[trigger] = (...args: unknown[]) => {
      let next = getValueFromEvent ? getValueFromEvent(...args) : defaultValueFromEvent(valuePropName, ...args);
      if (normalize) next = normalize(next, current, store.values);
      store.change(path, next);
      original?.(...args);
    };
    if (child.props.id === undefined) injected.id = id;
    if (status === "error") injected["aria-invalid"] = true;
    control = React.cloneElement(child, injected);
  } else {
    control = children as React.ReactNode;
  }

  if (noStyle) return <>{control}</>;
  const layout = ownLayout ?? ctx?.layout ?? "vertical";
  const message = help ?? (errors.length ? errors.join(" ") : undefined);
  const horizontal = layout === "horizontal" && label !== undefined;
  const hasLabel = label !== undefined && label !== null && label !== "";
  // M3 outlined fields carry the label in their outline: a vertical item hands it to the kit field it wraps.
  const floating = hasLabel && layout === "vertical" && React.isValidElement(children) && floatsLabel(children.type);
  if (floating) {
    const childId = (children as React.ReactElement<{ id?: string }>).props.id;
    control = (
      <FloatingLabelContext.Provider value={{ label, required: isRequired && ctx?.requiredMark !== false, htmlFor: childId ?? (store && path ? id : undefined) }}>
        {control}
      </FloatingLabelContext.Provider>
    );
  }
  return (
    <div
      data-ui="form-item"
      data-status={status || undefined}
      hidden={hidden}
      className={cn(
        layout === "inline" ? "mb-4 flex items-center gap-2" : "mb-4 flex",
        horizontal ? "flex-row items-start gap-4 max-sm:flex-col max-sm:gap-1" : layout === "inline" ? "" : "flex-col gap-1",
        className,
      )}
      style={style}
      {...rest}
    >
      {hasLabel && !floating ? (
        <label data-ui="form-item-label" htmlFor={id} className={cn("text-label-lg font-medium text-on-surface", horizontal && "w-40 shrink-0 pt-2.5 text-end max-sm:w-auto max-sm:pt-0 max-sm:text-start")}>
          {label}
          {isRequired && ctx?.requiredMark !== false ? <span aria-hidden className="ms-0.5 text-error">*</span> : null}
        </label>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {control}
        {message ? <div data-ui="form-item-message" data-status={status} role={status === "error" ? "alert" : undefined} className={cn("text-body-sm", status === "error" ? "text-error" : status === "warning" ? "text-warning" : "text-on-surface-variant")}>{message}</div> : null}
        {extra ? <div className="text-body-sm text-on-surface-variant">{extra}</div> : null}
      </div>
    </div>
  );
}
const noopSubscribe = () => () => undefined;
const zero = () => 0;

/* Form.List ----------------------------------------------------------------------------------- */

export interface FormListField { key: number; name: number }
export interface FormListOperation { add: (value?: unknown, index?: number) => void; remove: (index: number | number[]) => void; move: (from: number, to: number) => void }
function FormList({ name, initialValue, children }: { name: NamePath; initialValue?: unknown[] | undefined; children: (fields: FormListField[], operation: FormListOperation, meta: { errors: string[] }) => React.ReactNode }) {
  const ctx = React.useContext(FormContext);
  const prefix = React.useContext(ListPrefixContext);
  const store = ctx?.store;
  React.useSyncExternalStore(store ? store.subscribe : noopSubscribe, store ? store.getVersion : zero);
  const path = [...prefix, ...toPath(name)];
  const keys = React.useRef<number[]>([]);
  const nextKey = React.useRef(0);
  if (!store) return null;
  let list = getIn(store.values, path) as unknown[] | undefined;
  if (list === undefined && initialValue) { store.values = setIn(store.values, path, initialValue) as Values; list = initialValue; }
  const items = Array.isArray(list) ? list : [];
  while (keys.current.length < items.length) keys.current.push(nextKey.current++);
  keys.current.length = items.length;
  const write = (next: unknown[]) => store.change(path, next);
  const operation: FormListOperation = {
    add: (value, index) => {
      const next = [...items]; const at = index ?? next.length; next.splice(at, 0, value);
      keys.current.splice(at, 0, nextKey.current++); write(next);
    },
    remove: (index) => {
      const drop = new Set(Array.isArray(index) ? index : [index]);
      keys.current = keys.current.filter((_, i) => !drop.has(i)); write(items.filter((_, i) => !drop.has(i)));
    },
    move: (from, to) => {
      const next = [...items]; const [item] = next.splice(from, 1); next.splice(to, 0, item);
      const [k] = keys.current.splice(from, 1); keys.current.splice(to, 0, k!); write(next);
    },
  };
  const fields = items.map((_, index) => ({ key: keys.current[index]!, name: index }));
  return <ListPrefixContext.Provider value={path}>{children(fields, operation, { errors: store.errors.get(keyOf(path)) ?? [] })}</ListPrefixContext.Provider>;
}

/* Form.Item inside a list: names are relative to the list. */
function ListAwareItem(props: FormItemProps) {
  return <FormItem {...props} />;
}

function ErrorList({ errors }: { errors?: React.ReactNode[] | undefined }) {
  if (!errors?.length) return null;
  return <div role="alert" className="text-body-sm text-error">{errors.map((e, i) => <div key={i}>{e}</div>)}</div>;
}

/**
 * antd-shaped Form: a field store with name paths, rules, Form.List, useWatch and shouldUpdate render props.
 * Form.Item clones its single child and injects value + onChange (or valuePropName/trigger), as antd does.
 */
export const Form = Object.assign(FormRoot, {
  Item: ListAwareItem,
  List: FormList,
  ErrorList,
  useForm,
  useFormInstance,
  useWatch,
});
