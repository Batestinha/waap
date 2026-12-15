import * as React from "react";
import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronDown, X } from "lucide-react";
import { cn } from "../lib/cn.js";
import { FloatingLabelContext, markFloatsLabel, useFormItemControl } from "./form-context.js";
import { OutlinedFieldLabel } from "./form-label.js";
import { PortalTargetContext, usePopupZ } from "./overlays.js";

export interface SelectOption {
  label?: React.ReactNode;
  value?: any;
  disabled?: boolean | undefined;
  title?: string | undefined;
  options?: readonly SelectOption[] | undefined;
  className?: string | undefined;
}

/** O is the app's own option type; antd let pages keep extra fields (searchText, data) on options. */
export interface SelectProps<V = any, O extends object = SelectOption> {
  options?: readonly O[] | undefined;
  value?: V | null | undefined;
  defaultValue?: V | undefined;
  onChange?: ((value: V, option?: any) => void) | undefined;
  onSelect?: ((value: any, option: O) => void) | undefined;
  onDeselect?: ((value: any, option: O) => void) | undefined;
  labelRender?: ((props: { value: any; label: React.ReactNode }) => React.ReactNode) | undefined;
  suffixIcon?: React.ReactNode | undefined;
  variant?: "outlined" | "borderless" | "filled" | "underlined" | string | undefined;
  maxTagCount?: number | "responsive" | undefined;
  optionLabelProp?: string | undefined;
  autoFocus?: boolean | undefined;
  /** Shown on hover over the field, as antd's title. */
  title?: string | undefined;
  open?: boolean | undefined;
  getPopupContainer?: ((trigger: HTMLElement) => HTMLElement) | undefined;
  mode?: "multiple" | "tags" | undefined;
  showSearch?: boolean | undefined;
  allowClear?: boolean | undefined;
  placeholder?: React.ReactNode | undefined;
  disabled?: boolean | undefined;
  loading?: boolean | undefined;
  optionFilterProp?: string | undefined;
  filterOption?: boolean | ((input: string, option?: any) => boolean) | undefined;
  onSearch?: ((value: string) => void) | undefined;
  searchValue?: string | undefined;
  maxCount?: number | undefined;
  size?: "small" | "middle" | "large" | undefined;
  notFoundContent?: React.ReactNode | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  onFocus?: React.FocusEventHandler<HTMLElement> | undefined;
  onBlur?: React.FocusEventHandler<HTMLElement> | undefined;
  popupMatchSelectWidth?: boolean | number | undefined;
  optionRender?: ((option: { data: O; label: React.ReactNode; value: any }, info: { index: number }) => React.ReactNode) | undefined;
  popupRender?: ((menu: React.ReactNode) => React.ReactNode) | undefined;
  dropdownRender?: ((menu: React.ReactNode) => React.ReactNode) | undefined;
  tokenSeparators?: string[] | undefined;
  prefix?: React.ReactNode | undefined;
  status?: "error" | "warning" | undefined;
  className?: string | undefined;
  style?: React.CSSProperties | undefined;
  id?: string | undefined;
  labelInValue?: boolean | undefined;
  "aria-label"?: string | undefined;
  "aria-invalid"?: boolean | undefined;
  "aria-labelledby"?: string | undefined;
}

function flatten(options: readonly SelectOption[]): SelectOption[] {
  return options.flatMap((o) => (o.options ? flatten(o.options) : [o]));
}
function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (React.isValidElement<{ children?: unknown }>(node)) return textOf(node.props.children);
  return "";
}

/**
 * antd-shaped Select on Base UI Combobox: single or multiple, searchable, clearable, tags mode.
 * The trigger is an M3 outlined field; the list is an M3 menu.
 */
export function Select<V = any, O extends object = SelectOption>(props: SelectProps<V, O>) {
  const control = useFormItemControl(props);
  const { value, defaultValue, onChange, mode, showSearch, allowClear, placeholder, disabled, loading, optionFilterProp = "value",
    onSearch, searchValue, maxCount, size, notFoundContent, onOpenChange, onFocus, onBlur, popupMatchSelectWidth = true, popupRender, dropdownRender,
    tokenSeparators, prefix, status, className, style, id, labelInValue, onSelect, onDeselect, labelRender, suffixIcon, variant, maxTagCount, autoFocus, title } = control;
  const options = (control.options ?? []) as readonly SelectOption[];
  const filterOption = control.filterOption as boolean | ((input: string, option?: SelectOption) => boolean) | undefined;
  const optionRender = control.optionRender as ((option: { data: SelectOption; label: React.ReactNode; value: any }, info: { index: number }) => React.ReactNode) | undefined;
  const container = React.useContext(PortalTargetContext).container?.();
  const popupZ = usePopupZ(50);
  const fieldRef = React.useRef<HTMLDivElement>(null);
  const multiple = mode === "multiple" || mode === "tags";
  const flat = React.useMemo(() => flatten(options), [options]);
  const [inner, setInner] = React.useState<unknown>(defaultValue ?? (multiple ? [] : null));
  // Clearing a controlled field can set its value to undefined. Falling back to
  // inner then would redisplay the previous selection after the filter cleared.
  const controlled = "value" in control;
  const raw = controlled ? value : inner;
  const unwrap = (v: unknown) => (labelInValue && v && typeof v === "object" && "value" in (v as object) ? (v as { value: unknown }).value : v);
  const selectedValues: unknown[] = multiple ? (Array.isArray(raw) ? raw.map(unwrap) : []) : raw === null || raw === undefined ? [] : [unwrap(raw)];
  const [query, setQuery] = React.useState("");
  const shownQuery = searchValue ?? query;
  const floating = React.useContext(FloatingLabelContext);
  const searchable = showSearch || mode === "tags" || multiple;

  const known = new Map(flat.map((o) => [o.value, o] as const));
  const tagOptions = mode === "tags" ? selectedValues.filter((v) => !known.has(v)).map((v) => ({ value: v, label: String(v) })) : [];
  const allOptions = [...flat, ...tagOptions];
  const byValue = new Map(allOptions.map((o) => [o.value, o] as const));

  const matches = (option: SelectOption) => {
    if (!shownQuery || filterOption === false) return true;
    if (typeof filterOption === "function") return filterOption(shownQuery, option);
    const extra = (option as Record<string, unknown>)[optionFilterProp];
    const field = optionFilterProp === "value" ? `${textOf(option.label)} ${String(option.value)}` : textOf(extra ?? option.label);
    return field.toLowerCase().includes(shownQuery.toLowerCase());
  };
  const visible = allOptions.filter(matches);
  const extraTag = mode === "tags" && shownQuery && !byValue.has(shownQuery) ? [{ value: shownQuery, label: shownQuery }] : [];
  const listItems: SelectOption[] = [...extraTag, ...visible];

  const emit = (next: unknown[]) => {
    for (const v of next) if (!selectedValues.includes(v)) onSelect?.(labelInValue ? { value: v, label: byValue.get(v)?.label } : v, (byValue.get(v) ?? { value: v }) as O);
    for (const v of selectedValues) if (!next.includes(v)) onDeselect?.(v, (byValue.get(v) ?? { value: v }) as O);
    const wrap = (v: unknown) => (labelInValue ? { value: v, label: byValue.get(v)?.label } : v);
    if (multiple) {
      const limited = maxCount !== undefined ? next.slice(0, maxCount) : next;
      const out = limited.map(wrap);
      if (!controlled) setInner(out);
      onChange?.(out as V, limited.map((v) => byValue.get(v) ?? { value: v, label: String(v) }));
    } else {
      const v = next[0] ?? undefined;
      if (!controlled) setInner(v ?? null);
      onChange?.((v === undefined ? undefined : wrap(v)) as V, v === undefined ? undefined : byValue.get(v));
    }
  };

  const fieldSize = size === "small" ? "small" : size === "large" ? "large" : undefined;
  const labelFor = (v: unknown) => byValue.get(v)?.label ?? String(v);
  const menu = (
    <Combobox.List className="outline-none">
      {listItems.length === 0 ? (
        <div className="px-3 py-2 text-body-md text-on-surface-variant">{loading ? "Loading…" : notFoundContent ?? "No matches"}</div>
      ) : (
        listItems.map((option, index) => (
          <Combobox.Item data-ui="select-option" key={String(option.value)} value={option.value} disabled={option.disabled || (multiple && maxCount !== undefined && selectedValues.length >= maxCount && !selectedValues.includes(option.value))}
            className="ui-menu-item" title={option.title}>
            <span className="min-w-0 flex-1 truncate">{optionRender ? optionRender({ data: option, label: option.label, value: option.value }, { index }) : option.label ?? String(option.value)}</span>
            <Combobox.ItemIndicator className="text-primary [&_svg]:size-[18px]"><Check aria-hidden /></Combobox.ItemIndicator>
          </Combobox.Item>
        ))
      )}
    </Combobox.List>
  );
  const renderPopup = popupRender ?? dropdownRender;
  const arrowClass = "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-on-surface-variant [&_svg]:size-[18px]";
  const arrow = suffixIcon ?? <ChevronDown aria-hidden />;

  return (
    <Combobox.Root
      items={listItems.map((o) => o.value)}
      multiple={multiple as true}
      value={(multiple ? selectedValues : selectedValues[0] ?? null) as never}
      onValueChange={(next: unknown) => {
        const list = multiple ? (next as unknown[]) : next === null || next === undefined ? [] : [next];
        emit(list);
        if (!multiple) setQuery("");
      }}
      inputValue={searchable ? shownQuery : undefined as never}
      onInputValueChange={(next: string) => {
        if (tokenSeparators?.length && mode === "tags" && tokenSeparators.some((s) => next.includes(s))) {
          const parts = next.split(new RegExp(tokenSeparators.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"))).map((p) => p.trim()).filter(Boolean);
          emit([...selectedValues, ...parts.filter((p) => !selectedValues.includes(p))]);
          setQuery("");
          return;
        }
        setQuery(next); onSearch?.(next);
      }}
      itemToStringLabel={(v: unknown) => textOf(labelFor(v))}
      disabled={disabled}
      onOpenChange={(open: boolean) => { onOpenChange?.(open); if (!open) setQuery(""); }}
      filter={null}
    >
      <div
        ref={fieldRef}
        data-ui="select"
        data-floating={floating ? "" : undefined}
        data-populated={floating && (selectedValues.length || placeholder || prefix || shownQuery) ? "" : undefined}
        title={title}
        className={cn("ui-field relative cursor-pointer gap-1 py-1 pe-2", variant === "borderless" && "border-transparent", variant === "filled" && "border-transparent bg-surface-high", className)}
        data-size={fieldSize}
        data-disabled={disabled || undefined}
        data-invalid={status === "error" || control["aria-invalid"] ? "" : undefined}
        style={style}
      >
        {floating ? <OutlinedFieldLabel label={floating} /> : null}
        {prefix ? <span className="flex shrink-0 text-on-surface-variant">{prefix}</span> : null}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {multiple
          ? (typeof maxTagCount === "number" ? selectedValues.slice(0, maxTagCount) : selectedValues).map((v) => (
              <span key={String(v)} data-ui="select-tag" className="inline-flex h-7 max-w-full items-center gap-1 rounded-sm border border-outline-variant ps-2 pe-1 text-label-lg">
                <span className="truncate">{labelFor(v)}</span>
                {!disabled ? (
                  <button type="button" aria-label="Remove" className="inline-flex size-4 items-center justify-center rounded-full opacity-70 hover:opacity-100 [&_svg]:size-3"
                    onClick={(event) => { event.stopPropagation(); emit(selectedValues.filter((s) => s !== v)); }}>
                    <X aria-hidden />
                  </button>
                ) : null}
              </span>
            ))
          : null}
        {multiple && typeof maxTagCount === "number" && selectedValues.length > maxTagCount ? (
          <span className="inline-flex h-6 items-center rounded-sm bg-surface-high px-2 text-label-md">+{selectedValues.length - maxTagCount}</span>
        ) : null}
        {searchable ? (
          // A single choice's label stays drawn (any React node, as antd's selection item) under the search text until
          // something is typed; the placeholder only says what to choose.
          <span className="relative flex min-w-16 flex-1">
            {!multiple && selectedValues.length && !shownQuery ? (
              <span data-ui="select-selection" aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center truncate py-1">
                {labelRender ? labelRender({ value: selectedValues[0], label: labelFor(selectedValues[0]) }) : labelFor(selectedValues[0])}
              </span>
            ) : null}
            <Combobox.Input
              data-ui="select-input"
              autoFocus={autoFocus}
              id={id}
              aria-label={control["aria-label"]}
              aria-labelledby={control["aria-labelledby"]}
              placeholder={selectedValues.length ? "" : typeof placeholder === "string" ? placeholder : undefined}
              className="min-w-16 flex-1 border-0 bg-transparent py-1 text-inherit outline-none"
              onFocus={onFocus as React.FocusEventHandler<HTMLInputElement>}
              onBlur={onBlur as React.FocusEventHandler<HTMLInputElement>}
            />
          </span>
        ) : (
          <Combobox.Trigger
            autoFocus={autoFocus}
            id={id}
            aria-label={control["aria-label"]}
            aria-labelledby={control["aria-labelledby"]}
            className="static min-w-0 flex-1 truncate border-0 bg-transparent py-1 text-start text-inherit outline-none after:absolute after:inset-0"
            onFocus={onFocus as React.FocusEventHandler<HTMLButtonElement>}
            onBlur={onBlur as React.FocusEventHandler<HTMLButtonElement>}
          >
            {selectedValues.length
              ? labelRender ? labelRender({ value: selectedValues[0], label: labelFor(selectedValues[0]) }) : labelFor(selectedValues[0])
              : <span data-ui="select-placeholder" className="text-muted">{placeholder}</span>}
          </Combobox.Trigger>
        )}
        </div>
        {allowClear && selectedValues.length && !disabled ? (
          <button type="button" aria-label="Clear" className="relative z-10 inline-flex size-7 shrink-0 items-center justify-center rounded-full text-on-surface-variant hover:bg-hover [&_svg]:size-4"
            onClick={(event) => { event.stopPropagation(); emit([]); setQuery(""); }}>
            <X aria-hidden />
          </button>
        ) : null}
        {/* Base UI tracks one trigger for mouseup and focus return. Fixed choices
            already have a named trigger whose hit area covers the entire field. */}
        {searchable ? (
          <Combobox.Trigger aria-hidden tabIndex={-1} className={arrowClass}>{arrow}</Combobox.Trigger>
        ) : (
          <span aria-hidden className={cn(arrowClass, "pointer-events-none")}>{arrow}</span>
        )}
      </div>
      <Combobox.Portal container={container}>
        <Combobox.Positioner anchor={fieldRef} sideOffset={4} align="start" style={{ zIndex: popupZ }}>
          <Combobox.Popup
            data-ui="select-menu"
            className="ui-menu outline-none"
            style={popupMatchSelectWidth === true ? { width: "var(--anchor-width)" } : typeof popupMatchSelectWidth === "number" ? { width: popupMatchSelectWidth } : { minWidth: "var(--anchor-width)" }}
          >
            {renderPopup ? renderPopup(menu) : menu}
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

/** Free text with suggestions (antd AutoComplete). */
export interface AutoCompleteProps extends Omit<SelectProps<string>, "mode" | "onChange" | "value"> {
  value?: string | undefined;
  onChange?: ((value: string) => void) | undefined;
  onSelect?: ((value: string) => void) | undefined;
}
export function AutoComplete({ value, onChange, onSelect, options = [], filterOption, placeholder, className, style, disabled, ...rest }: AutoCompleteProps) {
  const listId = React.useId();
  const visible = options.filter((o) => {
    if (!value || filterOption === false) return true;
    if (typeof filterOption === "function") return filterOption(value, o);
    return textOf(o.label ?? o.value).toLowerCase().includes(value.toLowerCase());
  });
  const floating = React.useContext(FloatingLabelContext);
  return (
    <span data-ui="autocomplete" className={cn("ui-field", className)} style={style} data-disabled={disabled || undefined}
      data-floating={floating ? "" : undefined} data-populated={floating && (value || placeholder) ? "" : undefined}>
      {floating ? <OutlinedFieldLabel label={floating} /> : null}
      <input
        id={floating?.htmlFor ?? rest.id}
        list={listId}
        value={value ?? ""}
        disabled={disabled}
        placeholder={typeof placeholder === "string" ? placeholder : undefined}
        aria-label={rest["aria-label"]}
        onChange={(event) => {
          onChange?.(event.target.value);
          if (options.some((o) => String(o.value) === event.target.value)) onSelect?.(event.target.value);
        }}
      />
      <datalist id={listId}>
        {visible.map((o) => <option key={String(o.value)} value={String(o.value)}>{textOf(o.label)}</option>)}
      </datalist>
    </span>
  );
}

markFloatsLabel(Select);
markFloatsLabel(AutoComplete);
