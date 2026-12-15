import * as React from "react";
import { SkinLabel } from "../lib/title-case.js";
import { useSkin } from "../skin.js";
import { createPortal } from "react-dom";
import { Dialog } from "@base-ui/react/dialog";
import { Drawer as BaseDrawer } from "@base-ui/react/drawer";
import { Popover as BasePopover } from "@base-ui/react/popover";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import { Menu as BaseMenu } from "@base-ui/react/menu";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { cn } from "../lib/cn.js";
import { Button, type ButtonProps } from "./button.js";

/* Shared -------------------------------------------------------------------------------------- */

/** Where popups render, and the z-index their layers start from (antd's zIndexPopupBase, set by ConfigProvider). */
export interface PortalTargetValue { container?: (() => HTMLElement) | undefined; zBase?: number | undefined }
export const PortalTargetContext = React.createContext<PortalTargetValue>({});
function usePortalContainer(): HTMLElement | undefined {
  const { container } = React.useContext(PortalTargetContext);
  return container?.();
}
/** The z-index of a popup layer: the base (1000 unless a ConfigProvider raises it) plus the layer's offset. */
export function usePopupZ(offset = 0): number {
  return (React.useContext(PortalTargetContext).zBase ?? 1000) + offset;
}

function CloseButton({ onClick, label = "Close" }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" aria-label={label} onClick={onClick}
      className="ui-state inline-flex size-10 shrink-0 items-center justify-center rounded-full text-on-surface-variant [&_svg]:size-5">
      <X aria-hidden />
    </button>
  );
}

/* Modal --------------------------------------------------------------------------------------- */

export interface ModalProps {
  open?: boolean | undefined;
  title?: React.ReactNode | undefined;
  onOk?: ((event: React.MouseEvent<HTMLElement>) => void) | undefined;
  onCancel?: ((event?: React.MouseEvent<HTMLElement> | undefined) => void) | undefined;
  okText?: React.ReactNode | undefined;
  cancelText?: React.ReactNode | undefined;
  okButtonProps?: ButtonProps | undefined;
  cancelButtonProps?: ButtonProps | undefined;
  confirmLoading?: boolean | undefined;
  footer?: React.ReactNode | null | ((original: React.ReactNode, extra: { OkBtn: React.FC; CancelBtn: React.FC }) => React.ReactNode) | undefined;
  width?: number | string | undefined;
  closable?: boolean | undefined;
  maskClosable?: boolean | undefined;
  destroyOnClose?: boolean | undefined;
  destroyOnHidden?: boolean | undefined;
  forceRender?: boolean | undefined;
  afterClose?: (() => void) | undefined;
  className?: string | undefined;
  rootClassName?: string | undefined;
  zIndex?: number | undefined;
  centered?: boolean | undefined;
  styles?: { body?: React.CSSProperties | undefined } | undefined;
  okType?: ButtonProps["type"] | "danger";
  alertDialog?: boolean | undefined;
  children?: React.ReactNode;
}

/**
 * M3 dialog: 28 px corners, headline, actions at the bottom end. Under 600 px wide it becomes full-screen
 * (M3 full-screen dialog) so long forms fit phones with the on-screen keyboard.
 */
export function Modal({ open = false, title, onOk, onCancel, okText = "OK", cancelText = "Cancel", okButtonProps, cancelButtonProps, confirmLoading, footer,
  width = 520, closable = true, maskClosable = true, destroyOnClose, destroyOnHidden, forceRender, afterClose, className, rootClassName, zIndex, styles, okType = "primary", alertDialog, children }: ModalProps) {
  const container = usePortalContainer();
  const base = usePopupZ();
  const layer = zIndex ?? base;
  const keepMounted = !!forceRender || !(destroyOnClose || destroyOnHidden);
  const OkBtn: React.FC = () => <Button type={okType === "danger" ? "primary" : okType} danger={okType === "danger" || undefined} loading={confirmLoading} onClick={(e) => onOk?.(e as React.MouseEvent<HTMLElement>)} {...okButtonProps}>{okText}</Button>;
  const CancelBtn: React.FC = () => <Button type="text" onClick={(e) => onCancel?.(e as React.MouseEvent<HTMLElement>)} {...cancelButtonProps}>{cancelText}</Button>;
  const { skin } = useSkin();
  const material = skin === "m3";
  const adwaitaAlert = skin === "adwaita" && alertDialog;
  const phone = useMediaQuery("(max-width: 639px)");
  const defaultFooter = skin === "breeze" ? <><OkBtn /><CancelBtn /></> : <><CancelBtn /><OkBtn /></>;
  const renderedFooter = footer === undefined ? defaultFooter : typeof footer === "function" ? footer(defaultFooter, { OkBtn, CancelBtn }) : footer;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        if (!maskClosable && details.reason === "outside-press") return;
        onCancel?.();
      }}
      onOpenChangeComplete={(isOpen) => { if (!isOpen) afterClose?.(); }}
    >
      <Dialog.Portal keepMounted={keepMounted} container={container}>
        <Dialog.Backdrop className={cn("ui-backdrop", rootClassName)} style={{ zIndex: layer }} />
        <Dialog.Popup
          data-ui="modal"
          data-adwaita-alert-dialog={adwaitaAlert || undefined}
          {...(adwaitaAlert ? { role: "alertdialog" } : {})}
          className={cn(
            "fixed left-1/2 top-1/2 flex max-h-[calc(100dvh-48px)] w-[calc(100vw-48px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl bg-surface-high [--ui-field-notch:var(--ui-surface-container-high)] text-on-surface",
            material && "max-sm:inset-0 max-sm:h-dvh max-sm:max-h-none max-sm:w-screen max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none",
            material && "max-sm:pt-[env(safe-area-inset-top)] max-sm:pb-[env(safe-area-inset-bottom)]",
            "outline-none",
            rootClassName, className,
          )}
          style={{ maxWidth: typeof width === "number" ? `${width}px` : width, zIndex: layer + 1, ...(material && phone ? { maxWidth: "100vw" } : {}) }}
        >
          <div className={cn("flex items-start gap-2 px-6 pt-6 max-sm:px-4 max-sm:pt-2", closable && "pe-16 max-sm:pe-14")}>
            {title ? <Dialog.Title data-ui="modal-title" className="m-0 min-w-0 flex-1 text-headline-sm max-sm:pt-2 max-sm:text-title-lg">{title}</Dialog.Title> : <span className="flex-1" />}
          </div>
          <div data-ui="modal-body" className="min-h-0 flex-1 overflow-auto px-6 py-4 text-body-md text-on-surface max-sm:px-4" style={styles?.body}>
            {children}
          </div>
          {renderedFooter !== null && renderedFooter !== false ? (
            <div data-ui="modal-footer" className="flex flex-wrap items-center justify-end gap-2 px-6 pb-6 max-sm:px-4 max-sm:pb-4">{renderedFooter}</div>
          ) : null}
          {closable ? <span data-ui="modal-close" className="absolute end-4 top-4 max-sm:end-2 max-sm:top-[calc(env(safe-area-inset-top)+4px)]"><CloseButton onClick={() => onCancel?.()} /></span> : null}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* Imperative confirm (Modal.confirm, App.useApp().modal) ------------------------------------- */

export interface ConfirmOptions {
  title?: React.ReactNode | undefined;
  content?: React.ReactNode | undefined;
  okText?: React.ReactNode | undefined;
  cancelText?: React.ReactNode | undefined;
  okType?: ButtonProps["type"] | "danger";
  okButtonProps?: ButtonProps | undefined;
  cancelButtonProps?: ButtonProps | undefined;
  closable?: boolean | undefined;
  footer?: React.ReactNode | null | undefined;
  className?: string | undefined;
  onOk?: (() => unknown) | undefined;
  onCancel?: (() => unknown) | undefined;
  icon?: React.ReactNode | undefined;
  type?: "confirm" | "info" | "success" | "error" | "warning" | undefined;
  width?: number | string | undefined;
  centered?: boolean | undefined;
  maskClosable?: boolean | undefined;
}
interface ConfirmEntry extends ConfirmOptions { id: number; resolve: (ok: boolean) => void }
type ConfirmHandle = { destroy: () => void; update: (options: ConfirmOptions) => void; then: (resolve: (ok: boolean) => void) => Promise<void> };

const confirmStore = (() => {
  let entries: ConfirmEntry[] = [];
  const listeners = new Set<() => void>();
  let id = 0;
  const emit = () => { for (const l of listeners) l(); };
  return {
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    get: () => entries,
    open(options: ConfirmOptions): ConfirmHandle {
      const entryId = ++id;
      let resolve!: (ok: boolean) => void;
      const promise = new Promise<boolean>((r) => (resolve = r));
      entries = [...entries, { ...options, id: entryId, resolve }];
      emit();
      ensureHost();
      return {
        destroy: () => { entries = entries.filter((e) => e.id !== entryId); emit(); },
        update: (next) => { entries = entries.map((e) => (e.id === entryId ? { ...e, ...next } : e)); emit(); },
        then: (r) => promise.then(r),
      };
    },
    close(entryId: number) { entries = entries.filter((e) => e.id !== entryId); emit(); },
  };
})();

function ConfirmDialogs() {
  const entries = React.useSyncExternalStore(confirmStore.subscribe, confirmStore.get, confirmStore.get);
  return (
    <>
      {entries.map((entry) => <ConfirmDialog key={entry.id} entry={entry} />)}
    </>
  );
}
function ConfirmDialog({ entry }: { entry: ConfirmEntry }) {
  const [busy, setBusy] = React.useState(false);
  const { skin } = useSkin();
  const kind = entry.type ?? "confirm";
  const icon = entry.icon ?? (kind === "error" ? <AlertCircle className="text-error" /> : kind === "success" ? <CheckCircle2 className="text-success" /> : kind === "info" ? <Info className="text-info" /> : <AlertTriangle className="text-warning" />);
  const finish = async (ok: boolean) => {
    const action = ok ? entry.onOk : entry.onCancel;
    if (action) {
      try { setBusy(true); await action(); } catch { setBusy(false); return; }
    }
    entry.resolve(ok);
    confirmStore.close(entry.id);
  };
  const single = kind !== "confirm";
  return (
    <Modal
      open
      alertDialog
      title={skin === "adwaita" ? entry.title : <span className="flex items-center gap-3 [&_svg]:size-6">{icon}{entry.title}</span>}
      onCancel={() => void finish(false)}
      onOk={() => void finish(true)}
      okText={entry.okText ?? "OK"}
      cancelText={entry.cancelText ?? "Cancel"}
      okType={entry.okType ?? "primary"}
      okButtonProps={entry.okButtonProps}
      {...(entry.cancelButtonProps ? { cancelButtonProps: entry.cancelButtonProps } : {})}
      {...(entry.className ? { className: entry.className } : {})}
      confirmLoading={busy}
      width={entry.width ?? 416}
      maskClosable={entry.maskClosable ?? false}
      closable={entry.closable ?? false}
      footer={entry.footer !== undefined ? entry.footer : single ? (_o, { OkBtn }) => <OkBtn /> : undefined}
      destroyOnHidden
    >
      {entry.content}
    </Modal>
  );
}

/* Toasts (message, notification) -------------------------------------------------------------- */

type ToastKind = "success" | "error" | "info" | "warning" | "loading";
interface Toast { id: string; kind: ToastKind; content: React.ReactNode; description?: React.ReactNode; actions?: React.ReactNode; place: "message" | "notification" }
const toastStore = (() => {
  let toasts: Toast[] = [];
  const listeners = new Set<() => void>();
  let seq = 0;
  const emit = () => { for (const l of listeners) l(); };
  const remove = (id: string) => { toasts = toasts.filter((t) => t.id !== id); emit(); };
  return {
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    get: () => toasts,
    push(toast: Omit<Toast, "id"> & { key?: string | undefined; duration?: number | undefined }) {
      const id = toast.key ?? `toast-${++seq}`;
      toasts = [...toasts.filter((t) => t.id !== id), { id, kind: toast.kind, content: toast.content, description: toast.description, actions: toast.actions, place: toast.place }].slice(-5);
      emit();
      ensureHost();
      const seconds = toast.duration ?? (toast.kind === "loading" ? 0 : toast.place === "notification" ? 4.5 : 3);
      let resolve!: () => void;
      const done = new Promise<void>((r) => (resolve = r));
      if (seconds > 0) setTimeout(() => { remove(id); resolve(); }, seconds * 1000);
      const close = () => { remove(id); resolve(); };
      return Object.assign(close, { then: (r: () => void) => done.then(r) });
    },
    remove,
    clear: (place?: Toast["place"]) => { toasts = place ? toasts.filter((t) => t.place !== place) : []; emit(); },
  };
})();

const toastIcon: Record<ToastKind, React.ReactNode> = {
  success: <CheckCircle2 aria-hidden className="text-success" />,
  error: <AlertCircle aria-hidden className="text-error" />,
  info: <Info aria-hidden className="text-info" />,
  warning: <AlertTriangle aria-hidden className="text-warning" />,
  loading: <Info aria-hidden className="text-primary" />,
};

function ToastCard({ toast, inline, adwaita }: { toast: Toast; inline?: boolean | undefined; adwaita?: boolean | undefined }) {
  return <div data-ui={inline ? "inline-message" : "toast"} data-type={toast.kind} role={toast.kind === "error" ? "alert" : "status"}
    className="pointer-events-auto flex min-w-0 items-start gap-3 px-4 py-3 text-body-md [&_svg]:mt-0.5 [&_svg]:size-5 [&_svg]:shrink-0">
    {!adwaita && toastIcon[toast.kind]}
    <div className="min-w-0 flex-1">
      <div className={cn(toast.description ? "font-medium" : "")}>{toast.content}</div>
      {toast.description ? <div className="mt-1 opacity-80">{toast.description}</div> : null}
      {!adwaita && toast.actions ? <div className="mt-2 flex flex-wrap justify-end gap-2">{toast.actions}</div> : null}
    </div>
    {adwaita && toast.actions && <div data-adwaita-toast-actions>{toast.actions}</div>}
    <button type="button" aria-label="Dismiss" className="-me-1 opacity-70 hover:opacity-100 [&_svg]:size-4"
      onClick={() => toastStore.remove(toast.id)}><X aria-hidden className="mt-0" /></button>
  </div>;
}

export const WorkspaceFeedbackTarget = React.createContext<React.RefCallback<HTMLDivElement> | null>(null);

export function WorkspaceFeedback() {
  const target = React.useContext(WorkspaceFeedbackTarget);
  return target ? <div data-ui="workspace-feedback" ref={target} /> : null;
}

function Toasts({ inlineTarget }: { inlineTarget?: HTMLDivElement | null | undefined }) {
  const toasts = React.useSyncExternalStore(toastStore.subscribe, toastStore.get, toastStore.get);
  const { skin } = useSkin();
  const inline = skin === "breeze" && inlineTarget ? toasts.filter(toast =>
    toast.place === "notification" || toast.kind === "error" || toast.kind === "warning" || toast.kind === "loading") : [];
  const passive = skin === "adwaita" ? toasts.slice(-1) : inline.length ? toasts.filter(toast => !inline.includes(toast)) : toasts;
  return <>
    {inlineTarget && inline.length > 0 && createPortal(<div aria-live="polite">
      {inline.map(toast => <ToastCard key={toast.id} toast={toast} inline />)}
    </div>, inlineTarget)}
    {passive.length > 0 && <div data-ui="toasts" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-0 z-[900] flex flex-col items-center gap-2 p-4 pb-[max(16px,env(safe-area-inset-bottom))]">
      {passive.map(toast => <ToastCard key={toast.id} toast={toast} adwaita={skin === "adwaita"} />)}
    </div>}
  </>;
}

/* A single host for confirm dialogs and toasts, mounted on first use. */
let hostMounted = false;
let hostElement: HTMLElement | null = null;
const hostListeners = new Set<() => void>();
function ensureHost() {
  if (hostMounted || typeof document === "undefined") return;
  hostMounted = true;
  hostElement = document.createElement("div");
  hostElement.setAttribute("data-ui-host", "");
  document.body.appendChild(hostElement);
  for (const l of hostListeners) l();
}
/** Rendered by <App> (or <ConfigProvider>) so the dialogs and toasts share the app's React tree and context. */
export function OverlayHost({ inlineTarget }: { inlineTarget?: HTMLDivElement | null | undefined } = {}) {
  const [, force] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => { hostListeners.add(force); ensureHost(); return () => { hostListeners.delete(force); }; }, []);
  if (!hostElement) return null;
  return createPortal(<div data-ui=""><ConfirmDialogs /><Toasts inlineTarget={inlineTarget} /></div>, hostElement);
}

type MessageArgs = React.ReactNode | { content: React.ReactNode; key?: string | undefined; duration?: number | undefined };
function messageCall(kind: ToastKind) {
  return (args: MessageArgs, duration?: number) => {
    const config = typeof args === "object" && args !== null && !React.isValidElement(args) && "content" in (args as object)
      ? args as { content: React.ReactNode; key?: string | undefined; duration?: number | undefined } : { content: args as React.ReactNode };
    return toastStore.push({ kind, content: config.content, key: config.key, duration: config.duration ?? duration, place: "message" });
  };
}
export const message = {
  success: messageCall("success"),
  error: messageCall("error"),
  info: messageCall("info"),
  warning: messageCall("warning"),
  loading: messageCall("loading"),
  open: (config: { type?: ToastKind | undefined; content: React.ReactNode; key?: string | undefined; duration?: number | undefined }) =>
    toastStore.push({ kind: config.type ?? "info", content: config.content, key: config.key, duration: config.duration, place: "message" }),
  destroy: (key?: string) => (key ? toastStore.remove(key) : toastStore.clear("message")),
};
type NotifyArgs = { message?: React.ReactNode; title?: React.ReactNode; description?: React.ReactNode; key?: string | undefined; duration?: number | null | undefined; actions?: React.ReactNode; btn?: React.ReactNode; placement?: string | undefined; onClose?: (() => void) | undefined };
function notifyCall(kind: ToastKind) {
  return (args: NotifyArgs) => toastStore.push({ kind, content: args.message ?? args.title, description: args.description, actions: args.actions ?? args.btn, key: args.key, duration: args.duration === null ? 0 : args.duration, place: "notification" });
}
export const notification = {
  success: notifyCall("success"),
  error: notifyCall("error"),
  info: notifyCall("info"),
  warning: notifyCall("warning"),
  open: (args: NotifyArgs & { type?: ToastKind | undefined }) => notifyCall(args.type ?? "info")(args),
  destroy: (key?: string) => (key ? toastStore.remove(key) : toastStore.clear("notification")),
};
export const modal = {
  confirm: (options: ConfirmOptions) => confirmStore.open({ ...options, type: "confirm" }),
  info: (options: ConfirmOptions) => confirmStore.open({ ...options, type: "info" }),
  success: (options: ConfirmOptions) => confirmStore.open({ ...options, type: "success" }),
  error: (options: ConfirmOptions) => confirmStore.open({ ...options, type: "error" }),
  warning: (options: ConfirmOptions) => confirmStore.open({ ...options, type: "warning" }),
};
Object.assign(Modal, modal);

/* Drawer -------------------------------------------------------------------------------------- */

export interface DrawerProps {
  open?: boolean | undefined;
  onClose?: ((event?: React.MouseEvent | React.KeyboardEvent) => void) | undefined;
  title?: React.ReactNode | undefined;
  extra?: React.ReactNode | undefined;
  footer?: React.ReactNode | undefined;
  placement?: "left" | "right" | "top" | "bottom" | undefined;
  width?: number | string | undefined;
  height?: number | string | undefined;
  /** Bottom sheet stops, as fractions of the viewport height (0–1) or pixel values. */
  snapPoints?: Array<number | string> | undefined;
  destroyOnClose?: boolean | undefined;
  destroyOnHidden?: boolean | undefined;
  forceRender?: boolean | undefined;
  maskClosable?: boolean | undefined;
  mask?: boolean | undefined;
  closable?: boolean | undefined;
  zIndex?: number | undefined;
  className?: string | undefined;
  rootClassName?: string | undefined;
  id?: string | undefined;
  styles?: { body?: React.CSSProperties | undefined } | undefined;
  children?: React.ReactNode;
}

/**
 * Side sheet (left/right) or M3 bottom sheet (bottom: 28 px top corners, drag handle, swipe to dismiss, optional snap points,
 * keeps inputs above the on-screen keyboard). Material side sheets turn into bottom sheets on phones.
 */
export function Drawer({ open = false, onClose, title, extra, footer, placement = "right", width = 378, height, snapPoints, destroyOnClose, destroyOnHidden, forceRender,
  maskClosable = true, mask = true, closable = true, zIndex, className, rootClassName, id, styles, children }: DrawerProps) {
  const container = usePortalContainer();
  const base = usePopupZ();
  const layer = zIndex ?? base;
  const phone = useMediaQuery("(max-width: 599px)");
  const { skin } = useSkin();
  const side = phone && skin === "m3" && (placement === "left" || placement === "right") ? "bottom" : placement;
  const keepMounted = !!forceRender || !(destroyOnClose || destroyOnHidden);
  const isSheet = side === "bottom" || side === "top";
  const size = isSheet ? { height: height ?? (phone ? "auto" : 378), maxHeight: "calc(100dvh - 48px)" } : { width: typeof width === "number" ? `min(${width}px, 100vw)` : width };
  return (
    <BaseDrawer.Root
      open={open}
      modal={mask}
      swipeDirection={side === "bottom" ? "down" : side === "top" ? "up" : side === "left" ? "left" : "right"}
      {...(snapPoints && side === "bottom" ? { snapPoints: snapPoints as never } : {})}
      onOpenChange={(next, details) => {
        if (next) return;
        if (!maskClosable && details.reason === "outside-press") return;
        onClose?.();
      }}
    >
      <BaseDrawer.Portal keepMounted={keepMounted} container={container}>
        {mask ? <BaseDrawer.Backdrop className={cn("ui-backdrop", rootClassName)} style={{ zIndex: layer }} /> : null}
        <BaseDrawer.Viewport className="fixed inset-0 pointer-events-none" style={{ zIndex: layer + 1 }}>
          <BaseDrawer.Popup
            id={id}
            data-ui="drawer"
            data-placement={side}
            className={cn(
              "pointer-events-auto fixed flex flex-col bg-surface-low text-on-surface outline-none [--ui-field-notch:var(--ui-surface-container-low)]",
              side === "right" && "inset-y-0 right-0 rounded-s-lg",
              side === "left" && "inset-y-0 left-0 rounded-e-lg",
              side === "bottom" && "inset-x-0 bottom-0 rounded-t-xl pb-[env(safe-area-inset-bottom)]",
              side === "top" && "inset-x-0 top-0 rounded-b-xl",
              rootClassName, className,
            )}
            style={size}
          >
            {side === "bottom" ? <div aria-hidden className="mx-auto mt-4 mb-1 h-1 w-8 shrink-0 rounded-full bg-on-surface-variant/40" /> : null}
            {title || extra || closable ? (
              <div className="flex items-center gap-2 px-6 pt-4 pb-2 max-sm:px-4">
                {title ? <BaseDrawer.Title data-ui="drawer-title" className="m-0 min-w-0 flex-1 text-title-lg">{title}</BaseDrawer.Title> : <span className="flex-1" />}
                {extra}
                {closable ? <span data-ui="drawer-close" className="contents"><CloseButton onClick={() => onClose?.()} /></span> : null}
              </div>
            ) : null}
            <BaseDrawer.Content data-ui="drawer-body" className="min-h-0 flex-1 overflow-auto px-6 py-2 max-sm:px-4" style={styles?.body}>{children}</BaseDrawer.Content>
            {footer ? <div className="flex flex-wrap items-center justify-end gap-2 border-t border-outline-variant px-6 py-3 max-sm:px-4">{footer}</div> : null}
          </BaseDrawer.Popup>
        </BaseDrawer.Viewport>
      </BaseDrawer.Portal>
    </BaseDrawer.Root>
  );
}

export function useMediaQuery(query: string): boolean {
  const subscribe = React.useCallback((notify: () => void) => {
    const list = window.matchMedia(query);
    list.addEventListener("change", notify);
    return () => list.removeEventListener("change", notify);
  }, [query]);
  return React.useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}

/* Tooltip ------------------------------------------------------------------------------------- */

type Placement = "top" | "bottom" | "left" | "right" | "topLeft" | "topRight" | "bottomLeft" | "bottomRight" | "leftTop" | "rightTop" | undefined;
function splitPlacement(p: Placement): { side: "top" | "bottom" | "left" | "right"; align: "start" | "center" | "end" } {
  if (!p) return { side: "top", align: "center" };
  const side = (p.startsWith("top") ? "top" : p.startsWith("bottom") ? "bottom" : p.startsWith("left") ? "left" : "right") as "top";
  const align = /Left$|Top$/.test(p) ? "start" : /Right$|Bottom$/.test(p) ? "end" : "center";
  return { side, align };
}

export interface TooltipProps { title?: React.ReactNode | undefined; placement?: Placement; children?: React.ReactNode; className?: string | undefined; trigger?: unknown; open?: boolean | undefined }
/** M3 plain tooltip: small inverse-surface label. Wraps a single focusable child. */
export function Tooltip({ title, placement, children, className, open }: TooltipProps) {
  const container = usePortalContainer();
  const z = usePopupZ(100);
  if (title === undefined || title === null || title === "") return <>{children}</>;
  const { side, align } = splitPlacement(placement);
  const child = React.isValidElement(children) ? children : <span>{children}</span>;
  return (
    <BaseTooltip.Provider delay={500}>
      <BaseTooltip.Root {...(open !== undefined ? { open } : {})}>
        <BaseTooltip.Trigger data-explicit-tooltip="" render={child as React.ReactElement<Record<string, unknown>>} />
        <BaseTooltip.Portal container={container}>
          <BaseTooltip.Positioner side={side} align={align} sideOffset={6} style={{ zIndex: z }}>
            <BaseTooltip.Popup data-ui="tooltip" className={cn("max-w-xs rounded-xs bg-on-surface px-2 py-1 text-body-sm text-surface", className)}>{title}</BaseTooltip.Popup>
          </BaseTooltip.Positioner>
        </BaseTooltip.Portal>
      </BaseTooltip.Root>
    </BaseTooltip.Provider>
  );
}

/* Popover ------------------------------------------------------------------------------------- */

export interface PopoverProps {
  content?: React.ReactNode | undefined;
  title?: React.ReactNode | undefined;
  trigger?: "click" | "hover" | "focus" | Array<"click" | "hover" | "focus"> | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  placement?: Placement;
  overlayClassName?: string | undefined;
  classNames?: { root?: string | undefined; body?: string | undefined } | undefined;
  arrow?: boolean | undefined;
  children?: React.ReactNode;
}
export function Popover({ content, title, trigger = "hover", open, onOpenChange, placement = "bottom", overlayClassName, classNames, children }: PopoverProps) {
  const container = usePortalContainer();
  const z = usePopupZ(50);
  const { side, align } = splitPlacement(placement);
  const hover = trigger === "hover" || (Array.isArray(trigger) && trigger.includes("hover"));
  const child = React.isValidElement(children) ? children : <span>{children}</span>;
  return (
    <BasePopover.Root {...(open !== undefined ? { open } : {})} onOpenChange={(next) => onOpenChange?.(next)}>
      <BasePopover.Trigger openOnHover={hover} render={child as React.ReactElement<Record<string, unknown>>} nativeButton={false} />
      <BasePopover.Portal container={container}>
        <BasePopover.Positioner side={side} align={align} sideOffset={8} style={{ zIndex: z }}>
          <BasePopover.Popup data-ui="popover" className={cn("ui-popup max-w-[min(420px,calc(100vw-16px))] rounded-md p-4 outline-none", overlayClassName, classNames?.root)}>
            {title ? <BasePopover.Title data-ui="popover-title" className="m-0 mb-2 text-title-sm">{title}</BasePopover.Title> : null}
            <div className={cn("text-body-md", classNames?.body)}>{content}</div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}

/* Popconfirm ---------------------------------------------------------------------------------- */

export interface PopconfirmProps {
  title?: React.ReactNode | undefined;
  description?: React.ReactNode | undefined;
  onConfirm?: ((event?: React.MouseEvent<HTMLElement>) => unknown) | undefined;
  onCancel?: ((event?: React.MouseEvent<HTMLElement>) => void) | undefined;
  okText?: React.ReactNode | undefined;
  cancelText?: React.ReactNode | undefined;
  okButtonProps?: ButtonProps | undefined;
  okType?: ButtonProps["type"] | "danger";
  disabled?: boolean | undefined;
  placement?: Placement;
  icon?: React.ReactNode | undefined;
  children?: React.ReactNode;
}
export function Popconfirm({ title, description, onConfirm, onCancel, okText = "OK", cancelText = "Cancel", okButtonProps, okType = "primary", disabled, placement = "top", children }: PopconfirmProps) {
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const container = usePortalContainer();
  const z = usePopupZ(50);
  const { side, align } = splitPlacement(placement);
  const child = React.isValidElement(children) ? children : <span>{children}</span>;
  const { skin } = useSkin();
  if (disabled) return <>{children}</>;
  const cancel = (event?: React.MouseEvent<HTMLElement>) => { onCancel?.(event); setOpen(false); };
  const confirm = async (event?: React.MouseEvent<HTMLElement>) => {
    try { setBusy(true); await onConfirm?.(event); setOpen(false); } finally { setBusy(false); }
  };
  if (skin === "adwaita") {
    const trigger = child as React.ReactElement<Pick<React.HTMLAttributes<HTMLElement>, "aria-haspopup" | "onClick">>;
    return <>
      {React.cloneElement(trigger, {
        "aria-haspopup": "dialog",
        onClick: (event: React.MouseEvent<HTMLElement>) => {
          trigger.props.onClick?.(event);
          if (!event.defaultPrevented) setOpen(true);
        },
      })}
      <Modal alertDialog open={open} title={title} width={416} closable={false} maskClosable={false}
        onCancel={cancel} onOk={event => void confirm(event)} okText={okText} cancelText={cancelText}
        okType={okType} okButtonProps={okButtonProps} confirmLoading={busy} destroyOnHidden>
        {description}
      </Modal>
    </>;
  }
  return (
    <BasePopover.Root open={open} onOpenChange={setOpen}>
      <BasePopover.Trigger render={child as React.ReactElement<Record<string, unknown>>} nativeButton={false} />
      <BasePopover.Portal container={container}>
        <BasePopover.Positioner side={side} align={align} sideOffset={8} style={{ zIndex: z }}>
          <BasePopover.Popup data-ui="popconfirm" className="ui-popup max-w-[min(360px,calc(100vw-16px))] rounded-md p-4 outline-none">
            <div className="flex gap-3">
              <AlertTriangle aria-hidden className="mt-0.5 size-5 shrink-0 text-warning" />
              <div className="min-w-0">
                {title ? <BasePopover.Title className="m-0 text-title-sm">{title}</BasePopover.Title> : null}
                {description ? <BasePopover.Description className="m-0 mt-1 text-body-md text-on-surface-variant">{description}</BasePopover.Description> : null}
              </div>
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button size="small" type="text" onClick={cancel}>{cancelText}</Button>
              <Button size="small" type={okType === "danger" ? "primary" : okType} danger={okType === "danger" || undefined} loading={busy} {...okButtonProps}
                onClick={confirm}>
                {okText}
              </Button>
            </div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}

/* Dropdown ------------------------------------------------------------------------------------ */

export interface MenuItem {
  key: string | number;
  label?: React.ReactNode | undefined;
  icon?: React.ReactNode | undefined;
  disabled?: boolean | undefined;
  danger?: boolean | undefined;
  type?: "divider" | "group" | undefined;
  children?: MenuItem[] | undefined;
  onClick?: ((info: { key: string }) => void) | undefined;
  title?: string | undefined;
}
export interface DropdownProps {
  menu?: { items?: Array<MenuItem | null | false | undefined> | undefined; onClick?: ((info: { key: string; domEvent?: React.SyntheticEvent | undefined }) => void) | undefined; selectedKeys?: string[] | undefined; selectable?: boolean | undefined; className?: string | undefined } | undefined;
  trigger?: Array<"click" | "hover" | "contextMenu"> | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  disabled?: boolean | undefined;
  placement?: Placement;
  overlayClassName?: string | undefined;
  autoFocus?: boolean | undefined;
  autoAdjustOverflow?: boolean | undefined;
  children?: React.ReactNode;
}
function renderMenuItems(items: Array<MenuItem | null | false | undefined>, onClick: (key: string, item: MenuItem, event: React.SyntheticEvent) => void, z = 1060): React.ReactNode {
  return items.map((item, index) => {
    if (!item) return null;
    if (item.type === "divider") return <BaseMenu.Separator key={`d-${index}`} className="my-2 h-px bg-outline-variant" />;
    if (item.type === "group") {
      return (
        <BaseMenu.Group key={item.key}>
          <BaseMenu.GroupLabel className="px-3 py-1 text-label-md text-on-surface-variant">{item.label}</BaseMenu.GroupLabel>
          {renderMenuItems(item.children ?? [], onClick, z)}
        </BaseMenu.Group>
      );
    }
    if (item.children?.length) {
      return (
        <BaseMenu.SubmenuRoot key={item.key}>
          <BaseMenu.SubmenuTrigger className="ui-menu-item">{item.icon}<span className="flex-1"><SkinLabel>{item.label}</SkinLabel></span></BaseMenu.SubmenuTrigger>
          <BaseMenu.Portal>
            <BaseMenu.Positioner sideOffset={4} style={{ zIndex: z }}><BaseMenu.Popup className="ui-menu outline-none">{renderMenuItems(item.children, onClick, z + 10)}</BaseMenu.Popup></BaseMenu.Positioner>
          </BaseMenu.Portal>
        </BaseMenu.SubmenuRoot>
      );
    }
    return (
      <BaseMenu.Item data-ui="dropdown-item" key={item.key} disabled={item.disabled} title={item.title} className={cn("ui-menu-item [&_svg]:size-[18px] [&_svg]:shrink-0", item.danger && "text-error")}
        onClick={(event: React.MouseEvent) => onClick(String(item.key), item, event)}>
        {item.icon}
        <span className="min-w-0 flex-1"><SkinLabel>{item.label}</SkinLabel></span>
      </BaseMenu.Item>
    );
  });
}
function SheetMenuItems({ items, choose }: { items: Array<MenuItem | null | false | undefined>; choose: (item: MenuItem, event: React.SyntheticEvent) => void }) {
  return items.map((item, index) => {
    if (!item) return null;
    if (item.type === "divider") return <hr key={`divider-${index}`} className="border-outline-variant" />;
    if (item.type === "group") return <div key={item.key} role="group">
      <div className="px-3 py-1 text-label-md text-on-surface-variant"><SkinLabel>{item.label}</SkinLabel></div>
      <SheetMenuItems items={item.children ?? []} choose={choose} />
    </div>;
    if (item.children?.length) return <details key={item.key}>
      <summary className="ui-menu-item cursor-pointer">{item.icon}<SkinLabel>{item.label}</SkinLabel></summary>
      <div className="ps-4"><SheetMenuItems items={item.children} choose={choose} /></div>
    </details>;
    return <button key={item.key} type="button" role="menuitem" disabled={item.disabled} data-ui="dropdown-item"
      className={cn("ui-menu-item w-full text-start", item.danger && "text-error")}
      onClick={event => choose(item, event)}>{item.icon}<SkinLabel>{item.label}</SkinLabel></button>;
  });
}

function MenuSheet({ menu, trigger, open, onOpenChange, overlayClassName, children }: DropdownProps) {
  const [uncontrolled, setUncontrolled] = React.useState(false);
  const visible = open ?? uncontrolled;
  const setOpen = (next: boolean) => {
    if (open === undefined) setUncontrolled(next);
    onOpenChange?.(next);
  };
  const child = React.isValidElement(children) ? children : <button type="button">{children}</button>;
  const target = child as React.ReactElement<{
    onClick?: ((event: React.MouseEvent) => void) | undefined; "aria-haspopup"?: "dialog"; "aria-expanded"?: boolean;
  }>;
  return <>
    {trigger?.length === 0 ? child : React.cloneElement(target, {
      "aria-haspopup": "dialog",
      "aria-expanded": visible,
      onClick: event => { target.props.onClick?.(event); if (!event.defaultPrevented) setOpen(!visible); },
    })}
    <Drawer open={visible} onClose={() => setOpen(false)} placement="bottom" height="auto" destroyOnClose
      className={overlayClassName} title={typeof document !== "undefined" && document.documentElement.lang.startsWith("pt") ? "Ações" : "Actions"}>
      <div role="menu"><SheetMenuItems items={menu?.items ?? []} choose={(item, event) => {
        const key = String(item.key);
        item.onClick?.({ key });
        menu?.onClick?.({ key, domEvent: event });
        setOpen(false);
      }} /></div>
    </Drawer>
  </>;
}

export function Dropdown({ menu, trigger = ["hover"], open, onOpenChange, disabled, placement = "bottomLeft", overlayClassName, children }: DropdownProps) {
  const { skin } = useSkin();
  const phone = useMediaQuery("(max-width: 599px)");
  const container = usePortalContainer();
  const z = usePopupZ(50);
  const { side, align } = splitPlacement(placement);
  const child = React.isValidElement(children) ? children : <span>{children}</span>;
  if (disabled) return <>{children}</>;
  if (skin !== "breeze" && phone && !trigger.includes("contextMenu")) return <MenuSheet
    menu={menu} trigger={trigger} open={open} onOpenChange={onOpenChange} overlayClassName={overlayClassName}>{children}</MenuSheet>;
  return (
    <BaseMenu.Root {...(open !== undefined ? { open } : {})} onOpenChange={(next) => onOpenChange?.(next)}>
      <BaseMenu.Trigger openOnHover={trigger.includes("hover") && !trigger.includes("click")} render={child as React.ReactElement<Record<string, unknown>>} nativeButton={false} />
      <BaseMenu.Portal container={container}>
        <BaseMenu.Positioner side={side} align={align} sideOffset={4} style={{ zIndex: z }}>
          <BaseMenu.Popup data-ui="dropdown" className={cn("ui-menu outline-none", overlayClassName)}>
            {renderMenuItems(menu?.items ?? [], (key, item, event) => { item.onClick?.({ key }); menu?.onClick?.({ key, domEvent: event }); }, z + 10)}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}
