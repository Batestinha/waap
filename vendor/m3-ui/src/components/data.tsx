import * as React from "react";
import { SkinLabel } from "../lib/title-case.js";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronRight as Caret, Check, Upload as UploadIcon } from "lucide-react";
import { cn } from "../lib/cn.js";
import { Empty, Skeleton } from "./feedback.js";

/* Card ---------------------------------------------------------------------------------------- */

export interface CardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title?: React.ReactNode | undefined;
  extra?: React.ReactNode | undefined;
  size?: "small" | "default" | undefined;
  hoverable?: boolean | undefined;
  loading?: boolean | undefined;
  bordered?: boolean | undefined;
  variant?: "outlined" | "borderless" | "filled" | undefined;
  actions?: React.ReactNode[] | undefined;
  cover?: React.ReactNode | undefined;
  styles?: { body?: React.CSSProperties | undefined; header?: React.CSSProperties | undefined } | undefined;
  bodyStyle?: React.CSSProperties | undefined;
}
/** M3 card: 12 px corners. Default is outlined; `variant="filled"` uses the container surface. */
export function Card({ title, extra, size, hoverable, loading, bordered = true, variant, actions, cover, styles, bodyStyle, className, children, ...rest }: CardProps) {
  const small = size === "small";
  // USER 12-14: no antd boxes. A card is a filled M3 surface; only an explicit variant="outlined" draws a line.
  void bordered;
  const outlined = variant === "outlined";
  return (
    <div
      data-ui="card"
      data-row-hover={Boolean(rest.onClick || hoverable) || undefined}
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-lg text-on-surface",
        outlined ? "border border-outline-variant bg-surface [--ui-field-notch:var(--ui-surface)]" : variant === "filled" ? "bg-surface-high [--ui-field-notch:var(--ui-surface-container-high)]" : "bg-surface-container [--ui-field-notch:var(--ui-surface-container)]",
        hoverable && "ui-state cursor-pointer",
        className,
      )}
      {...rest}
    >
      {cover}
      {title || extra ? (
        <div className={cn("flex min-h-12 items-center gap-3", small ? "px-3 pt-3" : "px-4 pt-4")} style={styles?.header}>
          {title ? <div data-ui="card-title" className={cn("min-w-0 flex-1", small ? "text-title-sm font-medium" : "text-title-md font-medium")}>{title}</div> : <span className="flex-1" />}
          {extra ? <div className="flex shrink-0 items-center gap-2">{extra}</div> : null}
        </div>
      ) : null}
      <div data-ui="card-body" className={cn("min-w-0 flex-1", small ? "p-3" : "p-4")} style={{ ...bodyStyle, ...styles?.body }}>
        {loading ? <Skeleton /> : children}
      </div>
      {actions?.length ? <div className="flex items-center justify-end gap-2 px-4 pb-3">{actions}</div> : null}
    </div>
  );
}

/* List ---------------------------------------------------------------------------------------- */

export interface ListProps<T> extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  dataSource?: readonly T[] | undefined;
  renderItem?: ((item: T, index: number) => React.ReactNode) | undefined;
  size?: "small" | "default" | "large" | undefined;
  loading?: boolean | undefined;
  header?: React.ReactNode | undefined;
  footer?: React.ReactNode | undefined;
  bordered?: boolean | undefined;
  split?: boolean | undefined;
  locale?: { emptyText?: React.ReactNode | undefined } | undefined;
  rowKey?: string | ((item: T) => React.Key) | undefined;
  pagination?: false | { pageSize?: number | undefined; current?: number | undefined; onChange?: ((page: number, pageSize: number) => void) | undefined; total?: number | undefined; showSizeChanger?: boolean | undefined; size?: string | undefined; simple?: boolean | undefined } | undefined;
}
const ListContext = React.createContext<{ size: "small" | "default" | "large"; segmented: boolean }>({ size: "default", segmented: false });

function ListRoot<T>({ dataSource = [], renderItem, size = "default", loading, header, footer, bordered, split = false, locale, rowKey, pagination, className, children, ...rest }: ListProps<T>) {
  const [page, setPage] = React.useState(1);
  const pageSize = pagination ? pagination.pageSize ?? 10 : dataSource.length || 1;
  const current = pagination ? pagination.current ?? page : 1;
  const visible = pagination && pagination.total === undefined ? dataSource.slice((current - 1) * pageSize, current * pageSize) : dataSource;
  const keyOf = (item: T, index: number): React.Key =>
    typeof rowKey === "function" ? rowKey(item) : rowKey ? String((item as Record<string, unknown>)[rowKey]) : index;
  return (
    // USER 12-14: an antd bordered/split list (a table in disguise) becomes an M3 Expressive segmented list: each item its
    // own tonal tile, 2 px apart, the group rounded at its ends. No outline, no divider lines.
    <ListContext.Provider value={{ size, segmented: Boolean(bordered || split) }}>
      <div data-ui="list" className={cn("min-w-0", className)} {...rest}>
        {header ? <div className="px-1 pb-2 text-title-sm font-medium">{header}</div> : null}
        {loading ? <Skeleton className="px-4" /> : visible.length === 0 && !children ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={locale?.emptyText ?? "No data"} />
        ) : (
          <ul role="list" className={cn("m-0 list-none p-0", (bordered || split) && "flex flex-col gap-0.5")}>
            {visible.map((item, index) => <React.Fragment key={keyOf(item, index)}>{renderItem?.(item, index)}</React.Fragment>)}
            {children}
          </ul>
        )}
        {footer ? <div className="px-4 py-2">{footer}</div> : null}
        {pagination && (pagination.total ?? dataSource.length) > pageSize ? (
          <div className="flex justify-end px-2 py-2">
            <Pagination size="small" current={current} pageSize={pageSize} total={pagination.total ?? dataSource.length}
              onChange={(p, s) => { setPage(p); pagination.onChange?.(p, s); }} />
          </div>
        ) : null}
      </div>
    </ListContext.Provider>
  );
}
export interface ListItemProps extends Omit<React.LiHTMLAttributes<HTMLLIElement>, "title"> { actions?: React.ReactNode[] | undefined; extra?: React.ReactNode | undefined }
function ListItem({ actions, extra, className, children, ...rest }: ListItemProps) {
  const { size, segmented } = React.useContext(ListContext);
  return (
    <li
      data-ui="list-item"
      className={cn(
        "flex min-w-0 items-center gap-4",
        size === "small" ? "min-h-12 px-3 py-1" : size === "large" ? "min-h-18 px-6 py-3" : "min-h-14 px-4 py-2",
        segmented && "rounded-xs bg-surface-high first:rounded-t-lg last:rounded-b-lg [--ui-field-notch:var(--ui-surface-container-high)]",
        "max-sm:flex-wrap",
        className,
      )}
      {...rest}
    >
      <div className="flex min-w-0 flex-1 items-center gap-4">{children}</div>
      {extra ? <div className="shrink-0">{extra}</div> : null}
      {actions?.length ? <ul className="m-0 flex shrink-0 list-none flex-wrap items-center gap-1 p-0">{actions.map((a, i) => <li key={i}>{a}</li>)}</ul> : null}
    </li>
  );
}
function ListItemMeta({ avatar, title, description, className, ...rest }: Omit<React.HTMLAttributes<HTMLDivElement>, "title"> & { avatar?: React.ReactNode; title?: React.ReactNode; description?: React.ReactNode }) {
  return (
    <div data-ui="list-item-meta" className={cn("flex min-w-0 flex-1 items-start gap-4", className)} {...rest}>
      {avatar ? <div className="shrink-0">{avatar}</div> : null}
      <div className="min-w-0 flex-1">
        {title ? <div className="text-body-lg text-on-surface">{title}</div> : null}
        {description ? <div className="text-body-md text-on-surface-variant">{description}</div> : null}
      </div>
    </div>
  );
}
export const List = Object.assign(ListRoot, { Item: Object.assign(ListItem, { Meta: ListItemMeta }) });

/* Descriptions -------------------------------------------------------------------------------- */

export interface DescriptionsItemType { key?: React.Key | undefined; label?: React.ReactNode; children?: React.ReactNode; span?: number | undefined }
export interface DescriptionsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  items?: DescriptionsItemType[] | undefined;
  column?: number | Partial<Record<"xs" | "sm" | "md" | "lg" | "xl" | "xxl", number>> | undefined;
  size?: "small" | "middle" | "default" | undefined;
  bordered?: boolean | undefined;
  title?: React.ReactNode | undefined;
  layout?: "horizontal" | "vertical" | undefined;
  extra?: React.ReactNode | undefined;
}
function DescriptionsItem(_: DescriptionsItemType & { className?: string | undefined }) { return null; }
/** Label/value pairs as a responsive grid; one column on phones. */
function DescriptionsRoot({ items, column = 3, size, bordered, title, layout = "horizontal", extra, className, children, ...rest }: DescriptionsProps) {
  const entries: DescriptionsItemType[] = items ?? React.Children.toArray(children).filter(React.isValidElement).map((child, index) => {
    const props = (child as React.ReactElement<DescriptionsItemType>).props;
    return { key: child.key ?? index, label: props.label, children: props.children, span: props.span };
  });
  const cols = typeof column === "number" ? column : column.lg ?? column.md ?? 3;
  void layout; void size;
  return (
    <div data-ui="descriptions" className={cn("min-w-0", className)} {...rest}>
      {title || extra ? <div className="mb-3 flex items-center gap-2"><div className="flex-1 text-title-md font-medium">{title}</div>{extra}</div> : null}
      {/* USER 12-14: facts, not a table. Each is a label over its value; as many columns as fit (at most `column`),
          one on phones. `bordered` puts them on a tonal tile instead of drawing cell lines. */}
      <dl
        className={cn("m-0 grid gap-x-8 gap-y-4", bordered && "rounded-lg bg-surface-high p-4")}
        style={{ gridTemplateColumns: `repeat(auto-fill, minmax(max(11rem, calc((100% - ${(cols - 1) * 2}rem) / ${cols})), 1fr))` }}
      >
        {entries.map((entry, index) => (
          <div
            key={entry.key ?? index}
            className="flex min-w-0 flex-col gap-0.5"
            style={(entry.span ?? 1) > 1 ? { gridColumn: `span ${Math.min(entry.span ?? 1, cols)} / span ${Math.min(entry.span ?? 1, cols)}` } : undefined}
          >
            <dt data-ui="descriptions-label" className="text-label-md text-on-surface-variant">{entry.label}</dt>
            <dd className="m-0 min-w-0 break-words text-body-lg text-on-surface">{entry.children}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
export const Descriptions = Object.assign(DescriptionsRoot, { Item: DescriptionsItem });

/* Collapse ------------------------------------------------------------------------------------ */

export interface CollapseItem { key: React.Key; label?: React.ReactNode; children?: React.ReactNode; extra?: React.ReactNode; collapsible?: "disabled" | "header" | "icon" | undefined; showArrow?: boolean | undefined; forceRender?: boolean | undefined; className?: string | undefined }
export interface CollapseProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onChange" | "defaultValue"> {
  items?: Array<CollapseItem | null | undefined | false> | undefined;
  activeKey?: React.Key | React.Key[] | undefined;
  defaultActiveKey?: React.Key | React.Key[] | undefined;
  onChange?: ((keys: string[]) => void) | undefined;
  accordion?: boolean | undefined;
  ghost?: boolean | undefined;
  size?: "small" | "middle" | "large" | undefined;
  bordered?: boolean | undefined;
  destroyOnHidden?: boolean | undefined;
  destroyInactivePanel?: boolean | undefined;
  expandIconPosition?: "start" | "end" | undefined;
}
const asKeys = (k: React.Key | React.Key[] | undefined): string[] => (k === undefined ? [] : (Array.isArray(k) ? k : [k]).map(String));
/** Expandable sections. Ghost = flat rows; default = segmented tonal panels. */
export function Collapse({ items = [], activeKey, defaultActiveKey, onChange, accordion, ghost, size, bordered = true, destroyOnHidden, destroyInactivePanel, expandIconPosition = "start", className, ...rest }: CollapseProps) {
  const [inner, setInner] = React.useState<string[]>(asKeys(defaultActiveKey));
  const open = activeKey !== undefined ? asKeys(activeKey) : inner;
  const toggle = (key: string) => {
    const next = open.includes(key) ? open.filter((k) => k !== key) : accordion ? [key] : [...open, key];
    if (activeKey === undefined) setInner(next);
    onChange?.(next);
  };
  const small = size === "small";
  const destroy = destroyOnHidden || destroyInactivePanel;
  return (
    // USER 12-14: segmented tonal panels (2 px apart, rounded group ends) instead of an outlined box with dividers.
    <div data-ui="collapse" className={cn("min-w-0", !ghost && "flex flex-col gap-0.5", className)} {...rest}>
      {items.filter((i): i is CollapseItem => !!i).map((item) => {
        const key = String(item.key);
        const isOpen = open.includes(key);
        const disabled = item.collapsible === "disabled";
        const panelId = `collapse-${key.replace(/\W/g, "_")}`;
        const arrow = item.showArrow === false ? null : <ChevronDown aria-hidden className={cn("size-[18px] shrink-0 text-on-surface-variant", !isOpen && "-rotate-90")} />;
        return (
          <div key={key} data-ui="collapse-item" data-open={isOpen || undefined} className={cn(!ghost && "rounded-xs bg-surface-high first:rounded-t-lg last:rounded-b-lg [--ui-field-notch:var(--ui-surface-container-high)]", item.className)}>
            <div className={cn("flex items-center gap-2", small ? "min-h-10 px-3" : "min-h-12 px-4", ghost && "px-0")}>
              <button
                type="button"
                data-ui="collapse-header"
                aria-expanded={isOpen}
                aria-controls={panelId}
                disabled={disabled}
                onClick={() => toggle(key)}
                className={cn("ui-state -mx-2 flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-sm px-2 text-start text-title-sm font-medium text-on-surface disabled:opacity-38", "pointer-coarse:min-h-12")}
              >
                {expandIconPosition === "start" ? arrow : null}
                <span className="min-w-0 flex-1">{item.label}</span>
                {expandIconPosition === "end" ? arrow : null}
              </button>
              {item.extra ? <div className="shrink-0">{item.extra}</div> : null}
            </div>
            {isOpen || (!destroy && item.forceRender) ? (
              <div data-ui="collapse-panel" id={panelId} hidden={!isOpen} className={cn(small ? "px-3 pb-3" : "px-4 pb-4", ghost && "px-0")}>{item.children}</div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/* Tabs ---------------------------------------------------------------------------------------- */

export interface TabItem { key: string; label?: React.ReactNode; children?: React.ReactNode; disabled?: boolean | undefined; icon?: React.ReactNode | undefined; forceRender?: boolean | undefined }
export interface TabsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onChange"> {
  items?: Array<TabItem | null | undefined | false> | undefined;
  activeKey?: string | undefined;
  defaultActiveKey?: string | undefined;
  onChange?: ((key: string) => void) | undefined;
  size?: "small" | "middle" | "large" | undefined;
  tabPosition?: "top" | "left" | "right" | "bottom" | undefined;
  destroyInactiveTabPane?: boolean | undefined;
  destroyOnHidden?: boolean | undefined;
  tabBarExtraContent?: React.ReactNode | undefined;
  centered?: boolean | undefined;
}
/** M3 secondary tabs: label row with a 2 px indicator under the active tab; vertical on `tabPosition="left"`. */
export function Tabs({ items = [], activeKey, defaultActiveKey, onChange, size, tabPosition = "top", destroyInactiveTabPane, destroyOnHidden, tabBarExtraContent, centered, className, ...rest }: TabsProps) {
  const list = items.filter((i): i is TabItem => !!i);
  const [inner, setInner] = React.useState(defaultActiveKey ?? list[0]?.key);
  const current = activeKey ?? inner;
  const vertical = tabPosition === "left" || tabPosition === "right";
  const destroy = destroyInactiveTabPane || destroyOnHidden;
  const select = (key: string) => { if (activeKey === undefined) setInner(key); onChange?.(key); };
  const baseId = React.useId();
  return (
    <div data-ui="tabs" className={cn("flex min-w-0", vertical ? "flex-row gap-4 max-sm:flex-col" : "flex-col", className)} {...rest}>
      <div className={cn("flex items-center", vertical ? "flex-col items-stretch border-e border-outline-variant max-sm:flex-row max-sm:border-e-0 max-sm:border-b" : "border-b border-outline-variant")}>
        <div role="tablist" aria-orientation={vertical ? "vertical" : "horizontal"} className={cn("flex min-w-0 overflow-x-auto", vertical ? "flex-col max-sm:flex-row" : "flex-1", centered && "justify-center")}>
          {list.map((tab) => {
            const selected = tab.key === current;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                data-ui="tab"
                id={`${baseId}-tab-${tab.key}`}
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${tab.key}`}
                disabled={tab.disabled}
                onClick={() => select(tab.key)}
                className={cn(
                  "ui-state relative inline-flex shrink-0 items-center gap-2 whitespace-nowrap px-4 text-title-sm font-medium disabled:opacity-38 [&_svg]:size-[18px]",
                  size === "small" ? "h-10" : size === "large" ? "h-14" : "h-12",
                  vertical && "justify-start rounded-s-sm max-sm:rounded-none",
                  selected ? "text-primary" : "text-on-surface-variant",
                  selected && (vertical
                    ? "after:absolute after:inset-y-2 after:end-0 after:w-0.5 after:bg-primary max-sm:after:inset-x-2 max-sm:after:inset-y-auto max-sm:after:bottom-0 max-sm:after:h-0.5 max-sm:after:w-auto"
                    : "after:absolute after:inset-x-4 after:bottom-0 after:h-[3px] after:rounded-t-full after:bg-primary"),
                )}
              >
                {tab.icon}
                <SkinLabel>{tab.label}</SkinLabel>
              </button>
            );
          })}
        </div>
        {tabBarExtraContent ? <div className="shrink-0 px-2">{tabBarExtraContent}</div> : null}
      </div>
      <div className="min-w-0 flex-1 pt-4">
        {list.map((tab) => {
          const selected = tab.key === current;
          if (!selected && (destroy || !tab.forceRender)) return null;
          return (
            <div key={tab.key} data-ui="tab-panel" role="tabpanel" id={`${baseId}-panel-${tab.key}`} aria-labelledby={`${baseId}-tab-${tab.key}`} hidden={!selected}>
              {tab.children}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* Pagination ---------------------------------------------------------------------------------- */

export interface PaginationProps extends Omit<React.HTMLAttributes<HTMLElement>, "onChange"> {
  current?: number | undefined;
  defaultCurrent?: number | undefined;
  pageSize?: number | undefined;
  total?: number | undefined;
  onChange?: ((page: number, pageSize: number) => void) | undefined;
  showSizeChanger?: boolean | undefined;
  pageSizeOptions?: Array<number | string> | undefined;
  showTotal?: ((total: number, range: [number, number]) => React.ReactNode) | undefined;
  simple?: boolean | undefined;
  size?: "small" | "default" | string | undefined;
  disabled?: boolean | undefined;
}
export function Pagination({ current, defaultCurrent = 1, pageSize = 10, total = 0, onChange, showSizeChanger, pageSizeOptions = [10, 20, 50, 100], showTotal, simple, size: _s, disabled, className, ...rest }: PaginationProps) {
  const [inner, setInner] = React.useState(defaultCurrent);
  const page = current ?? inner;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const go = (p: number, s = pageSize) => { const next = Math.max(1, Math.min(Math.max(1, Math.ceil(total / s)), p)); if (current === undefined) setInner(next); onChange?.(next, s); };
  const range: [number, number] = [total === 0 ? 0 : (page - 1) * pageSize + 1, Math.min(total, page * pageSize)];
  const numbers: Array<number | "…"> = [];
  if (!simple) {
    for (let p = 1; p <= pages; p++) {
      if (p === 1 || p === pages || Math.abs(p - page) <= 1) numbers.push(p);
      else if (numbers[numbers.length - 1] !== "…") numbers.push("…");
    }
  }
  const btn = "ui-state inline-flex h-8 min-w-8 items-center justify-center rounded-full px-2 text-label-lg disabled:opacity-38 pointer-coarse:min-h-11 pointer-coarse:min-w-11";
  return (
    <nav data-ui="pagination" aria-label="Pagination" className={cn("flex flex-wrap items-center gap-1 text-body-md", className)} {...rest}>
      {showTotal ? <span className="me-2 text-on-surface-variant">{showTotal(total, range)}</span> : null}
      <button type="button" aria-label="Previous page" className={btn} disabled={disabled || page <= 1} onClick={() => go(page - 1)}><ChevronLeft aria-hidden className="size-[18px]" /></button>
      {simple ? <span className="px-2">{page} / {pages}</span> : numbers.map((n, i) => n === "…" ? <span key={`e${i}`} className="px-1 text-on-surface-variant">…</span> : (
        <button key={n} type="button" aria-current={n === page ? "page" : undefined} disabled={disabled}
          className={cn(btn, n === page && "bg-primary-container text-on-primary-container")} onClick={() => go(n)}>{n}</button>
      ))}
      <button type="button" data-ui="pagination-next" aria-label="Next page" className={btn} disabled={disabled || page >= pages} onClick={() => go(page + 1)}><ChevronRight aria-hidden className="size-[18px]" /></button>
      {showSizeChanger ? (
        <select aria-label="Page size" className="ms-2 h-8 rounded-xs border border-outline bg-transparent px-2 text-body-md text-on-surface" value={pageSize} disabled={disabled}
          onChange={(e) => go(1, Number(e.target.value))}>
          {pageSizeOptions.map((s) => <option key={String(s)} value={Number(s)}>{s} / page</option>)}
        </select>
      ) : null}
    </nav>
  );
}

/* Table --------------------------------------------------------------------------------------- */

export interface ColumnType<T> {
  key?: React.Key | undefined;
  title?: React.ReactNode;
  dataIndex?: string | number | ReadonlyArray<string | number> | undefined;
  render?: ((value: any, record: T, index: number) => React.ReactNode) | undefined;
  width?: number | string | undefined;
  align?: "left" | "right" | "center" | undefined;
  ellipsis?: boolean | undefined;
  fixed?: "left" | "right" | boolean | undefined;
  className?: string | undefined;
  sorter?: boolean | ((a: T, b: T) => number) | undefined;
  defaultSortOrder?: "ascend" | "descend" | undefined;
  responsive?: string[] | undefined;
  hidden?: boolean | undefined;
}
export type TableColumnsType<T = any> = Array<ColumnType<T>>;
export interface TableProps<T> extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  columns?: TableColumnsType<T> | undefined;
  dataSource?: readonly T[] | undefined;
  rowKey?: string | ((record: T) => React.Key) | undefined;
  pagination?: false | PaginationProps | undefined;
  size?: "small" | "middle" | "large" | undefined;
  loading?: boolean | undefined;
  scroll?: { x?: number | string | boolean | undefined; y?: number | string | undefined } | undefined;
  locale?: { emptyText?: React.ReactNode | undefined } | undefined;
  onRow?: ((record: T, index?: number) => React.HTMLAttributes<HTMLTableRowElement>) | undefined;
  rowClassName?: string | ((record: T, index: number) => string) | undefined;
  title?: (() => React.ReactNode) | undefined;
  expandable?: { expandedRowRender?: ((record: T, index: number) => React.ReactNode) | undefined; rowExpandable?: ((record: T) => boolean) | undefined } | undefined;
  rowSelection?: { selectedRowKeys?: React.Key[] | undefined; onChange?: ((keys: React.Key[], rows: T[]) => void) | undefined; type?: "checkbox" | "radio" | undefined; getCheckboxProps?: ((record: T) => { disabled?: boolean | undefined }) | undefined } | undefined;
  tableLayout?: "auto" | "fixed" | undefined;
  bordered?: boolean | undefined;
}
const valueAt = (record: unknown, index: ColumnType<unknown>["dataIndex"]) => {
  if (index === undefined) return undefined;
  const path = Array.isArray(index) ? index : [index];
  return path.reduce<unknown>((cur, k) => (cur === null || cur === undefined ? undefined : (cur as Record<string | number, unknown>)[k as string]), record);
};
/** Plain data table for narrow, predictable data; scrolls horizontally inside its own box on small screens. */
export function Table<T>({ columns = [], dataSource = [], rowKey = "key", pagination, size = "middle", loading, scroll, locale, onRow, rowClassName, title, expandable, rowSelection,
  tableLayout, bordered, className, ...rest }: TableProps<T>) {
  const [page, setPage] = React.useState(1);
  const [expanded, setExpanded] = React.useState<Set<React.Key>>(new Set());
  const [sort, setSort] = React.useState<{ index: number; order: "ascend" | "descend" } | null>(() => {
    const i = columns.findIndex((c) => c.defaultSortOrder);
    return i >= 0 ? { index: i, order: columns[i]!.defaultSortOrder! } : null;
  });
  const cols = columns.filter((c) => !c.hidden);
  const keyOf = (record: T, index: number): React.Key => (typeof rowKey === "function" ? rowKey(record) : ((record as Record<string, unknown>)[rowKey] as React.Key) ?? index);
  let rows = [...dataSource];
  if (sort) {
    const col = cols[sort.index];
    const sorter = col?.sorter;
    if (sorter) {
      const cmp = typeof sorter === "function" ? sorter : (a: T, b: T) => String(valueAt(a, col.dataIndex)).localeCompare(String(valueAt(b, col.dataIndex)), undefined, { numeric: true });
      rows.sort((a, b) => (sort.order === "ascend" ? cmp(a, b) : -cmp(a, b)));
    }
  }
  const pageSize = pagination === false ? rows.length || 1 : pagination?.pageSize ?? 10;
  const current = pagination === false ? 1 : pagination?.current ?? page;
  if (pagination !== false && pagination?.total === undefined) rows = rows.slice((current - 1) * pageSize, current * pageSize);
  const cell = size === "small" ? "px-3 py-2" : size === "large" ? "px-4 py-4" : "px-4 py-3";
  const selected = new Set(rowSelection?.selectedRowKeys ?? []);
  const toggleRow = (key: React.Key, record: T, on: boolean) => {
    const next = rowSelection?.type === "radio" ? (on ? [key] : []) : on ? [...selected, key] : [...selected].filter((k) => k !== key);
    rowSelection?.onChange?.(next, dataSource.filter((r, i) => next.includes(keyOf(r, i))));
    void record;
  };
  return (
    <div data-ui="table" className={cn("min-w-0", className)} {...rest}>
      {title ? <div className="pb-2 text-title-sm font-medium">{title()}</div> : null}
      <div className={cn("min-w-0 overflow-x-auto rounded-md border border-outline-variant", scroll?.y !== undefined && "overflow-y-auto")} style={scroll?.y !== undefined ? { maxHeight: scroll.y } : undefined}>
        <table className={cn("w-full border-collapse text-body-md", tableLayout === "fixed" && "table-fixed")} style={typeof scroll?.x === "number" || typeof scroll?.x === "string" ? { minWidth: scroll.x } : undefined}>
          <thead className="sticky top-0 bg-surface-container">
            <tr>
              {rowSelection ? <th className={cn(cell, "w-12")} /> : null}
              {expandable?.expandedRowRender ? <th className={cn(cell, "w-12")} /> : null}
              {cols.map((col, index) => {
                const sortable = !!col.sorter;
                const active = sort?.index === index;
                return (
                  <th key={String(col.key ?? col.dataIndex ?? index)} scope="col" style={{ width: col.width, textAlign: col.align ?? "left" }}
                    aria-sort={active ? (sort!.order === "ascend" ? "ascending" : "descending") : undefined}
                    className={cn(cell, "border-b border-outline-variant text-label-lg font-medium text-on-surface-variant", bordered && "border-e last:border-e-0", col.className)}>
                    {sortable ? (
                      <button type="button" className="inline-flex items-center gap-1" onClick={() => setSort(active && sort!.order === "descend" ? null : { index, order: active ? "descend" : "ascend" })}>
                        {col.title}
                        <ChevronDown aria-hidden className={cn("size-4", !active && "opacity-40", active && sort!.order === "ascend" && "rotate-180")} />
                      </button>
                    ) : col.title}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={cols.length + 2} className="p-4"><Skeleton title={false} /></td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={cols.length + 2}><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={locale?.emptyText ?? "No data"} /></td></tr>
            ) : rows.map((record, index) => {
              const key = keyOf(record, index);
              const rowProps = onRow?.(record, index) ?? {};
              const canExpand = expandable?.expandedRowRender && (expandable.rowExpandable?.(record) ?? true);
              const isExpanded = expanded.has(key);
              return (
                <React.Fragment key={key}>
                  <tr {...rowProps} data-selected={selected.has(key) || undefined}
                    className={cn("border-b border-outline-variant last:border-b-0 hover:bg-hover data-[selected]:bg-selected", typeof rowClassName === "function" ? rowClassName(record, index) : rowClassName, rowProps.className)}>
                    {rowSelection ? (
                      <td className={cell}>
                        <input type={rowSelection.type === "radio" ? "radio" : "checkbox"} aria-label="Select row" className="size-[18px] accent-[var(--ui-primary)]"
                          checked={selected.has(key)} disabled={rowSelection.getCheckboxProps?.(record)?.disabled} onChange={(e) => toggleRow(key, record, e.target.checked)} />
                      </td>
                    ) : null}
                    {expandable?.expandedRowRender ? (
                      <td className={cell}>
                        {canExpand ? (
                          <button type="button" aria-label={isExpanded ? "Collapse row" : "Expand row"} aria-expanded={isExpanded} className="ui-state inline-flex size-7 items-center justify-center rounded-full"
                            onClick={() => setExpanded((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; })}>
                            <Caret aria-hidden className={cn("size-4", isExpanded && "rotate-90")} />
                          </button>
                        ) : null}
                      </td>
                    ) : null}
                    {cols.map((col, ci) => {
                      const value = valueAt(record, col.dataIndex);
                      const content = col.render ? col.render(value, record, index) : (value as React.ReactNode);
                      return (
                        <td key={String(col.key ?? col.dataIndex ?? ci)} style={{ textAlign: col.align ?? "left" }}
                          className={cn(cell, "align-top text-on-surface", col.ellipsis && "max-w-0 truncate", bordered && "border-e border-outline-variant last:border-e-0", col.className)}>
                          {content}
                        </td>
                      );
                    })}
                  </tr>
                  {isExpanded ? <tr className="border-b border-outline-variant bg-surface-low"><td colSpan={cols.length + 2} className={cell}>{expandable!.expandedRowRender!(record, index)}</td></tr> : null}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {pagination !== false && (pagination?.total ?? dataSource.length) > pageSize ? (
        <div className="flex justify-end pt-2">
          <Pagination {...pagination} current={current} pageSize={pageSize} total={pagination?.total ?? dataSource.length}
            onChange={(p, s) => { setPage(p); pagination?.onChange?.(p, s); }} />
        </div>
      ) : null}
    </div>
  );
}

/* Steps & Timeline ---------------------------------------------------------------------------- */

export interface StepItem { title?: React.ReactNode; description?: React.ReactNode; status?: "wait" | "process" | "finish" | "error" | undefined; icon?: React.ReactNode | undefined; disabled?: boolean | undefined; subTitle?: React.ReactNode }
export interface StepsProps extends Omit<React.HTMLAttributes<HTMLOListElement>, "onChange"> {
  items?: StepItem[] | undefined;
  current?: number | undefined;
  status?: "wait" | "process" | "finish" | "error" | undefined;
  direction?: "horizontal" | "vertical" | undefined;
  size?: "small" | "default" | undefined;
  onChange?: ((current: number) => void) | undefined;
}
export function Steps({ items = [], current = 0, status = "process", direction = "horizontal", size, onChange, className, ...rest }: StepsProps) {
  return (
    <ol data-ui="steps" className={cn("m-0 flex list-none gap-4 p-0", direction === "vertical" ? "flex-col" : "flex-row flex-wrap max-sm:flex-col", className)} {...rest}>
      {items.map((step, index) => {
        const state = step.status ?? (index < current ? "finish" : index === current ? status : "wait");
        const dot = cn("inline-flex size-6 shrink-0 items-center justify-center rounded-full text-label-md font-medium",
          state === "finish" && "bg-primary-container text-on-primary-container", state === "process" && "bg-primary text-on-primary",
          state === "error" && "bg-error text-on-primary", state === "wait" && "border border-outline text-on-surface-variant");
        const body = (
          <>
            <span className={dot}>{step.icon ?? (state === "finish" ? <Check aria-hidden className="size-4" /> : index + 1)}</span>
            <span className="min-w-0">
              <span className={cn("block text-title-sm", state === "wait" ? "text-on-surface-variant" : "text-on-surface", size === "small" && "text-label-lg")}>{step.title}{step.subTitle ? <span className="ms-2 text-on-surface-variant">{step.subTitle}</span> : null}</span>
              {step.description ? <span className="block text-body-sm text-on-surface-variant">{step.description}</span> : null}
            </span>
          </>
        );
        return (
          <li key={index} aria-current={index === current ? "step" : undefined} className={cn("flex min-w-0 items-start gap-2", direction === "horizontal" && "flex-1")}>
            {onChange && !step.disabled ? <button type="button" className="flex items-start gap-2 text-start" onClick={() => onChange(index)}>{body}</button> : body}
          </li>
        );
      })}
    </ol>
  );
}

export interface TimelineItem { key?: React.Key | undefined; children?: React.ReactNode; label?: React.ReactNode; color?: string | undefined; dot?: React.ReactNode | undefined }
export function Timeline({ items = [], className, ...rest }: Omit<React.HTMLAttributes<HTMLOListElement>, "children"> & { items?: TimelineItem[] | undefined }) {
  return (
    <ol data-ui="timeline" className={cn("m-0 list-none p-0", className)} {...rest}>
      {items.map((item, index) => (
        <li key={item.key ?? index} className="relative flex gap-3 pb-4 last:pb-0">
          <span className="relative flex w-3 shrink-0 justify-center">
            {index < items.length - 1 ? <span aria-hidden className="absolute top-4 bottom-[-4px] w-px bg-outline-variant" /> : null}
            {item.dot ?? <span aria-hidden className="mt-1.5 size-2.5 rounded-full border-2" style={{ borderColor: item.color && !item.color.startsWith("#") ? `var(--ui-${item.color === "green" ? "success" : item.color === "red" ? "error" : item.color === "gray" ? "outline" : "primary"})` : item.color ?? "var(--ui-primary)" }} />}
          </span>
          <div className="min-w-0 flex-1 text-body-md">{item.label ? <div className="text-label-md text-on-surface-variant">{item.label}</div> : null}{item.children}</div>
        </li>
      ))}
    </ol>
  );
}

/* Image --------------------------------------------------------------------------------------- */

export interface ImageProps extends React.ImgHTMLAttributes<HTMLImageElement> { preview?: boolean | object | undefined; fallback?: string | undefined }
function ImageRoot({ preview = true, fallback, className, onError, src, ...rest }: ImageProps) {
  const [failed, setFailed] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const shown = failed && fallback !== undefined ? fallback : src;
  if (failed && fallback === "") return null;
  return (
    <>
      <img data-ui="image" src={shown} className={cn("max-w-full", preview && "cursor-zoom-in", className)} onClick={() => preview && setOpen(true)}
        onError={(e) => { setFailed(true); onError?.(e); }} {...rest} />
      {open ? (
        <div role="dialog" aria-label="Image preview" className="fixed inset-0 z-[1100] flex items-center justify-center bg-[var(--ui-scrim)] p-4" onClick={() => setOpen(false)}
          onKeyDown={(e) => e.key === "Escape" && setOpen(false)} tabIndex={-1}>
          <img src={shown} alt={rest.alt ?? ""} className="max-h-full max-w-full object-contain" />
        </div>
      ) : null}
    </>
  );
}
function PreviewGroup({ children }: { children?: React.ReactNode; items?: unknown; preview?: unknown }) { return <>{children}</>; }
export const Image = Object.assign(ImageRoot, { PreviewGroup });

/* Tree ---------------------------------------------------------------------------------------- */

export interface TreeDataNode { key: React.Key; title?: React.ReactNode; children?: TreeDataNode[] | undefined; isLeaf?: boolean | undefined; disabled?: boolean | undefined; icon?: React.ReactNode | undefined; selectable?: boolean | undefined }
export interface TreeProps extends Omit<React.HTMLAttributes<HTMLUListElement>, "onSelect"> {
  treeData?: TreeDataNode[] | undefined;
  selectedKeys?: React.Key[] | undefined;
  expandedKeys?: React.Key[] | undefined;
  defaultExpandAll?: boolean | undefined;
  onSelect?: ((keys: React.Key[], info: { node: TreeDataNode; selected: boolean }) => void) | undefined;
  onExpand?: ((keys: React.Key[], info: { node: TreeDataNode; expanded: boolean }) => void) | undefined;
  loadData?: ((node: TreeDataNode) => Promise<void>) | undefined;
  loadedKeys?: React.Key[] | undefined;
  blockNode?: boolean | undefined;
  showLine?: boolean | undefined;
  virtual?: boolean | undefined;
  height?: number | undefined;
}
/** antd's older name for a tree node. */
export type DataNode = TreeDataNode;
function collectKeys(nodes: TreeDataNode[]): React.Key[] { return nodes.flatMap((n) => [n.key, ...collectKeys(n.children ?? [])]); }
export function Tree({ treeData = [], selectedKeys, expandedKeys, defaultExpandAll, onSelect, onExpand, loadData, loadedKeys, blockNode: _b, showLine, virtual: _v, height, className, style, ...rest }: TreeProps) {
  const [innerExpanded, setInnerExpanded] = React.useState<React.Key[]>(() => (defaultExpandAll ? collectKeys(treeData) : []));
  const [loading, setLoading] = React.useState<Set<React.Key>>(new Set());
  const expanded = expandedKeys ?? innerExpanded;
  const toggle = async (node: TreeDataNode) => {
    const isOpen = expanded.includes(node.key);
    const next = isOpen ? expanded.filter((k) => k !== node.key) : [...expanded, node.key];
    if (!isOpen && loadData && !node.isLeaf && !(node.children?.length) && !loadedKeys?.includes(node.key)) {
      setLoading((s) => new Set(s).add(node.key));
      try { await loadData(node); } finally { setLoading((s) => { const n = new Set(s); n.delete(node.key); return n; }); }
    }
    if (expandedKeys === undefined) setInnerExpanded(next);
    onExpand?.(next, { node, expanded: !isOpen });
  };
  const render = (nodes: TreeDataNode[], depth: number): React.ReactNode => nodes.map((node) => {
    const isOpen = expanded.includes(node.key);
    const isSelected = selectedKeys?.includes(node.key) ?? false;
    const hasChildren = !node.isLeaf && (!!node.children?.length || !!loadData);
    return (
      <li key={node.key} role="treeitem" aria-expanded={hasChildren ? isOpen : undefined} aria-selected={isSelected} className="m-0 list-none">
        <div className={cn("flex min-h-10 items-center gap-1 rounded-full pe-3", isSelected && "bg-selected text-on-primary-container")} style={{ paddingInlineStart: depth * 24 }}>
          {hasChildren ? (
            <button type="button" aria-label={isOpen ? "Collapse" : "Expand"}
              data-roving-item={(node.disabled || node.selectable === false) || undefined}
              tabIndex={node.disabled || node.selectable === false ? undefined : -1}
              onKeyDown={event => {
                if (event.key === "ArrowLeft" && isOpen || event.key === "ArrowRight" && !isOpen) {
                  event.preventDefault();
                  void toggle(node);
                }
              }}
              className="ui-state inline-flex size-8 shrink-0 items-center justify-center rounded-full text-on-surface-variant" onClick={() => void toggle(node)}>
              <Caret aria-hidden className={cn("size-4", isOpen && "rotate-90", loading.has(node.key) && "opacity-40")} />
            </button>
          ) : <span className={cn("inline-block w-8 shrink-0", showLine && "border-s border-outline-variant ms-4 w-4")} />}
          <button type="button" data-roving-item aria-current={isSelected || undefined} disabled={node.disabled || node.selectable === false}
            onKeyDown={event => {
              if (hasChildren && (event.key === "ArrowLeft" && isOpen || event.key === "ArrowRight" && !isOpen)) {
                event.preventDefault();
                void toggle(node);
              }
            }}
            className="ui-state min-h-8 min-w-0 flex-1 truncate rounded-full px-2 text-start text-body-md disabled:cursor-default"
            onClick={() => onSelect?.(isSelected ? [] : [node.key], { node, selected: !isSelected })}>
            {node.icon}{node.title}
          </button>
        </div>
        {isOpen && node.children?.length ? <ul role="group" className="m-0 p-0">{render(node.children, depth + 1)}</ul> : null}
      </li>
    );
  });
  return (
    <ul data-ui="tree" data-roving-list role="tree" className={cn("m-0 p-0", height !== undefined && "overflow-auto", className)} style={height !== undefined ? { maxHeight: height, ...style } : style} {...rest}>
      {render(treeData, 0)}
    </ul>
  );
}

/* Menu (navigation) --------------------------------------------------------------------------- */

export interface NavItem { key: string; label?: React.ReactNode; icon?: React.ReactNode | undefined; children?: NavItem[] | undefined; disabled?: boolean | undefined; type?: "divider" | "group" | undefined; title?: string | undefined }
export interface MenuProps extends Omit<React.HTMLAttributes<HTMLElement>, "onClick" | "onSelect"> {
  items?: Array<NavItem | null | undefined | false> | undefined;
  selectedKeys?: string[] | undefined;
  openKeys?: string[] | undefined;
  defaultOpenKeys?: string[] | undefined;
  onClick?: ((info: { key: string; keyPath: string[] }) => void) | undefined;
  onOpenChange?: ((keys: string[]) => void) | undefined;
  mode?: "inline" | "vertical" | "horizontal" | undefined;
  theme?: "light" | "dark" | undefined;
  inlineCollapsed?: boolean | undefined;
}
/** M3 navigation drawer list: pill-shaped active indicator, 56 px rows, nested groups indented 16 px. */
export function Menu({ items = [], selectedKeys = [], openKeys, defaultOpenKeys, onClick, onOpenChange, mode: _m, theme: _t, inlineCollapsed, className, ...rest }: MenuProps) {
  const [innerOpen, setInnerOpen] = React.useState<string[]>(defaultOpenKeys ?? []);
  const open = openKeys ?? innerOpen;
  const toggle = (key: string) => { const next = open.includes(key) ? open.filter((k) => k !== key) : [...open, key]; if (!openKeys) setInnerOpen(next); onOpenChange?.(next); };
  const render = (list: Array<NavItem | null | undefined | false>, depth: number, path: string[]): React.ReactNode => list.map((item, index) => {
    if (!item) return null;
    if (item.type === "divider") return <li key={`d${index}`} role="separator" className="mx-4 my-2 h-px bg-outline-variant" />;
    if (item.type === "group") return (
      <li key={item.key} role="presentation">
        {!inlineCollapsed ? <div className="px-4 pt-4 pb-2 text-title-sm text-on-surface-variant">{item.label}</div> : null}
        <ul role="group" className="m-0 p-0">{render(item.children ?? [], depth, path)}</ul>
      </li>
    );
    const selected = selectedKeys.includes(item.key);
    const isOpen = open.includes(item.key);
    const hasChildren = !!item.children?.length;
    return (
      <li key={item.key} role="none" className="list-none">
        <button
          type="button"
          role="menuitem"
          data-ui="menu-item"
          title={inlineCollapsed ? (typeof item.label === "string" ? item.label : item.title) : item.title}
          aria-current={selected ? "page" : undefined}
          aria-expanded={hasChildren ? isOpen : undefined}
          disabled={item.disabled}
          onClick={() => (hasChildren ? toggle(item.key) : onClick?.({ key: item.key, keyPath: [item.key, ...path] }))}
          className={cn(
            "ui-state flex min-h-14 w-full items-center gap-3 rounded-full px-4 text-start text-label-lg font-medium text-on-surface-variant disabled:opacity-38",
            "[&_svg]:size-6 [&_svg]:shrink-0",
            selected && "bg-primary-container text-on-primary-container",
            inlineCollapsed && "justify-center px-0",
          )}
          style={depth && !inlineCollapsed ? { paddingInlineStart: 16 + depth * 16 } : undefined}
        >
          {item.icon}
          {!inlineCollapsed ? <span className="min-w-0 flex-1 truncate">{item.label}</span> : null}
          {hasChildren && !inlineCollapsed ? <ChevronDown aria-hidden className={cn("!size-[18px]", !isOpen && "-rotate-90")} /> : null}
        </button>
        {hasChildren && isOpen && !inlineCollapsed ? <ul role="menu" className="m-0 p-0">{render(item.children!, depth + 1, [item.key, ...path])}</ul> : null}
      </li>
    );
  });
  return <nav data-ui="menu" className={cn("px-3", className)} {...rest}><ul role="menu" className="m-0 flex flex-col gap-0.5 p-0">{render(items, 0, [])}</ul></nav>;
}

/* Upload -------------------------------------------------------------------------------------- */

export interface UploadFile { uid: string; name: string; size?: number | undefined; type?: string | undefined; originFileObj?: File | undefined }
export interface UploadProps {
  accept?: string | undefined;
  multiple?: boolean | undefined;
  maxCount?: number | undefined;
  showUploadList?: boolean | undefined;
  beforeUpload?: ((file: File & { uid: string }, fileList: Array<File & { uid: string }>) => boolean | string | Promise<unknown> | void) | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
  children?: React.ReactNode;
}
const LIST_IGNORE = "__LIST_IGNORE__";
function asUploadFiles(list: FileList | null): Array<File & { uid: string }> {
  return Array.from(list ?? []).map((f, i) => Object.assign(f, { uid: `${Date.now()}-${i}` }));
}
function UploadRoot({ accept, multiple, maxCount, beforeUpload, disabled, className, children }: UploadProps) {
  const input = React.useRef<HTMLInputElement>(null);
  return (
    <span data-ui="upload" className={className}>
      <input ref={input} type="file" hidden accept={accept} multiple={multiple} disabled={disabled}
        onChange={(e) => { const files = asUploadFiles(e.target.files).slice(0, maxCount ?? Infinity); for (const f of files) void beforeUpload?.(f, files); e.target.value = ""; }} />
      <span onClick={() => !disabled && input.current?.click()}>{children}</span>
    </span>
  );
}
function Dragger({ accept, multiple, maxCount, beforeUpload, disabled, className, children }: UploadProps) {
  const input = React.useRef<HTMLInputElement>(null);
  const [over, setOver] = React.useState(false);
  const take = (list: FileList | null) => { const files = asUploadFiles(list).slice(0, maxCount ?? Infinity); for (const f of files) void beforeUpload?.(f, files); };
  return (
    <div
      data-ui="upload-dragger"
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      className={cn("flex cursor-pointer flex-col items-center gap-2 rounded-md border-2 border-dashed border-outline p-6 text-center text-on-surface-variant", over && "border-primary bg-primary-container/30", disabled && "cursor-default opacity-38", className)}
      onClick={() => !disabled && input.current?.click()}
      onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && !disabled) { e.preventDefault(); input.current?.click(); } }}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); if (!disabled) take(e.dataTransfer.files); }}
    >
      <input ref={input} type="file" hidden accept={accept} multiple={multiple} disabled={disabled} onChange={(e) => { take(e.target.files); e.target.value = ""; }} />
      {children ?? <><UploadIcon aria-hidden className="size-8" /><span>Click or drop files here</span></>}
    </div>
  );
}
export const Upload = Object.assign(UploadRoot, { Dragger, LIST_IGNORE });
