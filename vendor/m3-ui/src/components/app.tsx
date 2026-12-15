import * as React from "react";
import { renderSVG } from "uqr";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "../lib/cn.js";
import { DisabledContext } from "./form-context.js";
import { OverlayHost, PortalTargetContext, WorkspaceFeedbackTarget, message, modal, notification } from "./overlays.js";

/* theme --------------------------------------------------------------------------------------- */

const darkAlgorithm = "dark" as const;
const defaultAlgorithm = "light" as const;
export type ThemeAlgorithm = typeof darkAlgorithm | typeof defaultAlgorithm;
export interface ThemeConfig { algorithm?: ThemeAlgorithm | ThemeAlgorithm[] | undefined; token?: Record<string, unknown> | undefined; components?: Record<string, unknown> | undefined }

/** Design tokens as CSS variable references, for code that styles by hand (antd theme.useToken). */
const token = {
  colorPrimary: "var(--ui-primary)",
  colorText: "var(--ui-on-surface)",
  colorTextSecondary: "var(--ui-on-surface-variant)",
  colorTextTertiary: "var(--ui-on-surface-muted)",
  colorBorder: "var(--ui-outline)",
  colorBorderSecondary: "var(--ui-outline-variant)",
  colorBgContainer: "var(--ui-surface)",
  colorBgElevated: "var(--ui-surface-container-high)",
  colorBgLayout: "var(--ui-surface)",
  colorFillTertiary: "var(--ui-hover)",
  colorFillSecondary: "var(--ui-selected)",
  colorWarning: "var(--ui-warning)",
  colorError: "var(--ui-error)",
  colorSuccess: "var(--ui-success)",
  colorInfo: "var(--ui-info)",
  borderRadius: 8,
  borderRadiusSM: 4,
  borderRadiusLG: 12,
  boxShadowSecondary: "0 2px 6px 2px rgb(0 0 0 / 0.15), 0 1px 2px rgb(0 0 0 / 0.3)",
  fontSize: 14,
  padding: 16,
  paddingSM: 12,
  paddingXS: 8,
  margin: 16,
  marginSM: 12,
  marginXS: 8,
};
export const theme = { darkAlgorithm, defaultAlgorithm, useToken: () => ({ token, theme: {} }) };

/* ConfigProvider / App ------------------------------------------------------------------------ */

export interface ConfigProviderProps {
  theme?: ThemeConfig | undefined;
  componentDisabled?: boolean | undefined;
  getPopupContainer?: ((trigger?: HTMLElement) => HTMLElement) | undefined;
  locale?: unknown;
  children?: React.ReactNode;
}
/**
 * Scopes the colour scheme (data-theme="dark"|"light", which the app's palette file keys on), disables controls,
 * and sets where popups render and their z-index base (`token.zIndexPopupBase`). Other `token` overrides are ignored on
 * purpose: colours come from the palette file.
 */
export function ConfigProvider({ theme: themeConfig, componentDisabled, getPopupContainer, children }: ConfigProviderProps) {
  const algorithms = themeConfig?.algorithm === undefined ? [] : Array.isArray(themeConfig.algorithm) ? themeConfig.algorithm : [themeConfig.algorithm];
  const scheme = algorithms.includes(darkAlgorithm) ? "dark" : algorithms.includes(defaultAlgorithm) ? "light" : undefined;
  const inheritedDisabled = React.useContext(DisabledContext);
  const portal = React.useContext(PortalTargetContext);
  let content = children;
  if (componentDisabled !== undefined) content = <DisabledContext.Provider value={componentDisabled || inheritedDisabled}>{content}</DisabledContext.Provider>;
  const zBase = typeof themeConfig?.token?.zIndexPopupBase === "number" ? themeConfig.token.zIndexPopupBase : undefined;
  if (getPopupContainer || zBase !== undefined) content = (
    <PortalTargetContext.Provider value={{ ...portal, ...(getPopupContainer ? { container: () => getPopupContainer() } : {}), ...(zBase !== undefined ? { zBase } : {}) }}>{content}</PortalTargetContext.Provider>
  );
  if (scheme) content = <div data-theme={scheme} className="contents">{content}</div>;
  return <>{content}</>;
}

const appApi = { message, modal, notification };
const AppContext = React.createContext(appApi);
export interface AppProps extends React.HTMLAttributes<HTMLDivElement> { component?: React.ElementType | false | undefined }
function AppRoot({ component = "div", className, children, ...rest }: AppProps) {
  const [inlineTarget, setInlineTarget] = React.useState<HTMLDivElement | null>(null);
  const body = (
    <AppContext.Provider value={appApi}>
      <WorkspaceFeedbackTarget.Provider value={setInlineTarget}>{children}</WorkspaceFeedbackTarget.Provider>
      <OverlayHost inlineTarget={inlineTarget} />
    </AppContext.Provider>
  );
  if (component === false) return body;
  const Tag = component;
  return <Tag data-ui="app" className={cn("text-body-md text-on-surface", className)} {...rest}>{body}</Tag>;
}
/** antd App: gives message/modal/notification through App.useApp() and mounts their host. */
export const App = Object.assign(AppRoot, { useApp: () => React.useContext(AppContext) });

/* QRCode -------------------------------------------------------------------------------------- */

export interface QRCodeProps extends React.HTMLAttributes<HTMLDivElement> { value: string; size?: number | undefined; color?: string | undefined; bgColor?: string | undefined }
export function QRCode({ value, size = 160, color = "#000", bgColor = "#fff", className, style, ...rest }: QRCodeProps) {
  const svg = React.useMemo(() => renderSVG(value, { blackColor: color, whiteColor: bgColor, border: 2 }), [value, color, bgColor]);
  return (
    <div data-ui="qrcode" role="img" aria-label="QR code" className={cn("inline-block overflow-hidden rounded-sm [&_svg]:size-full", className)}
      style={{ width: size, height: size, background: bgColor, ...style }} dangerouslySetInnerHTML={{ __html: svg }} {...rest} />
  );
}

/* Dates (Calendar, DatePicker.RangePicker) ----------------------------------------------------- */

/** The small part of dayjs the apps use on picker values. */
export interface DateValue { format: (pattern: string) => string; toDate: () => Date; date: () => number; month: () => number; year: () => number }
const pad = (n: number) => String(n).padStart(2, "0");
export function dateValue(d: Date): DateValue {
  return {
    toDate: () => new Date(d),
    date: () => d.getDate(),
    month: () => d.getMonth(),
    year: () => d.getFullYear(),
    format: (pattern) => pattern
      .replace("YYYY", String(d.getFullYear())).replace("MM", pad(d.getMonth() + 1)).replace("DD", pad(d.getDate()))
      .replace("HH", pad(d.getHours())).replace("mm", pad(d.getMinutes())).replace("ss", pad(d.getSeconds())),
  };
}

export interface CalendarProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onSelect"> {
  onSelect?: ((date: DateValue) => void) | undefined;
  cellRender?: ((date: DateValue, info: { type: "date"; originNode: React.ReactNode }) => React.ReactNode) | undefined;
  value?: DateValue | undefined;
}
/** Month grid; weeks start on Monday. Each day cell shows `cellRender` content under the day number. */
export function Calendar({ onSelect, cellRender, value, className, ...rest }: CalendarProps) {
  const [cursor, setCursor] = React.useState(() => { const d = value?.toDate() ?? new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const [selected, setSelected] = React.useState<string>(() => dateValue(value?.toDate() ?? new Date()).format("YYYY-MM-DD"));
  const first = new Date(cursor);
  const offset = (first.getDay() + 6) % 7;
  const start = new Date(first.getFullYear(), first.getMonth(), 1 - offset);
  const days = Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  const today = dateValue(new Date()).format("YYYY-MM-DD");
  const monthLabel = cursor.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const weekdays = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(undefined, { weekday: "short" }));
  return (
    <div data-ui="calendar" className={cn("min-w-0", className)} {...rest}>
      <div className="mb-2 flex items-center gap-2">
        <button type="button" aria-label="Previous month" className="ui-state inline-flex size-10 items-center justify-center rounded-full" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))}><ChevronLeft aria-hidden className="size-5" /></button>
        <div className="flex-1 text-center text-title-md capitalize">{monthLabel}</div>
        <button type="button" aria-label="Next month" className="ui-state inline-flex size-10 items-center justify-center rounded-full" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))}><ChevronRight aria-hidden className="size-5" /></button>
      </div>
      <div role="grid" className="grid grid-cols-7 gap-px overflow-hidden rounded-md border border-outline-variant bg-outline-variant">
        {weekdays.map((w) => <div key={w} role="columnheader" className="bg-surface-container px-2 py-1 text-center text-label-md text-on-surface-variant">{w}</div>)}
        {days.map((day) => {
          const v = dateValue(day);
          const key = v.format("YYYY-MM-DD");
          const inMonth = day.getMonth() === cursor.getMonth();
          return (
            <button key={key} type="button" role="gridcell" aria-selected={key === selected}
              className={cn("flex min-h-20 flex-col items-stretch gap-1 bg-surface p-1 text-start align-top max-sm:min-h-12", !inMonth && "text-muted", key === selected && "bg-selected")}
              onClick={() => { setSelected(key); onSelect?.(v); }}>
              <span className={cn("inline-flex size-7 items-center justify-center self-end rounded-full text-label-lg", key === today && "bg-primary text-on-primary")}>{day.getDate()}</span>
              <span className="min-w-0 overflow-hidden text-body-sm max-sm:hidden">{cellRender?.(v, { type: "date", originNode: null })}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface RangePickerProps { showTime?: boolean | undefined; onChange?: ((dates: [DateValue | null, DateValue | null] | null) => void) | undefined; disabled?: boolean | undefined; className?: string | undefined }
function RangePicker({ showTime, onChange, disabled, className }: RangePickerProps) {
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const type = showTime ? "datetime-local" : "date";
  const emit = (a: string, b: string) => onChange?.(a || b ? [a ? dateValue(new Date(a)) : null, b ? dateValue(new Date(b)) : null] : null);
  return (
    <span data-ui="range-picker" className={cn("ui-field gap-2", className)} data-disabled={disabled || undefined}>
      <input type={type} aria-label="Start" value={from} disabled={disabled} onChange={(e) => { setFrom(e.target.value); emit(e.target.value, to); }} />
      <span aria-hidden className="text-on-surface-variant">→</span>
      <input type={type} aria-label="End" value={to} disabled={disabled} onChange={(e) => { setTo(e.target.value); emit(from, e.target.value); }} />
    </span>
  );
}
export const DatePicker = { RangePicker };

/* Mentions ------------------------------------------------------------------------------------ */

export interface MentionsProps extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "onChange" | "onSelect"> {
  value?: string | undefined;
  onChange?: ((value: string) => void) | undefined;
  onSearch?: ((text: string, prefix: string) => void) | undefined;
  options?: Array<{ value: string; label?: React.ReactNode; key?: string | undefined }> | undefined;
  prefix?: string | undefined;
  filterOption?: unknown;
}
/** Text area that suggests options after "@"; picking one inserts "@value ". */
export function Mentions({ value = "", onChange, onSearch, options = [], prefix = "@", filterOption: _f, className, rows = 3, ...rest }: MentionsProps) {
  const area = React.useRef<HTMLTextAreaElement>(null);
  const [query, setQuery] = React.useState<string | null>(null);
  const detect = (text: string, caret: number) => {
    const before = text.slice(0, caret);
    const at = before.lastIndexOf(prefix);
    if (at >= 0 && !/\s/.test(before.slice(at + prefix.length))) { const q = before.slice(at + prefix.length); setQuery(q); onSearch?.(q, prefix); }
    else setQuery(null);
  };
  const pick = (option: string) => {
    const el = area.current; if (!el) return;
    const caret = el.selectionStart ?? value.length;
    const before = value.slice(0, caret); const at = before.lastIndexOf(prefix);
    const next = `${value.slice(0, at)}${prefix}${option} ${value.slice(caret)}`;
    onChange?.(next); setQuery(null);
    requestAnimationFrame(() => { el.focus(); const pos = at + prefix.length + option.length + 1; el.setSelectionRange(pos, pos); });
  };
  return (
    <div data-ui="mentions" className={cn("relative", className)}>
      <span className="ui-field items-stretch px-0">
        <textarea ref={area} rows={rows} value={value} className="resize-y px-3"
          onChange={(e) => { onChange?.(e.target.value); detect(e.target.value, e.target.selectionStart); }} {...rest} />
      </span>
      {query !== null && options.length ? (
        <div role="listbox" className="ui-menu absolute inset-x-0 top-full mt-1">
          {options.map((o) => (
            <div key={o.key ?? o.value} role="option" aria-selected={false} className="ui-menu-item" onMouseDown={(e) => { e.preventDefault(); pick(o.value); }}>{o.label ?? o.value}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
