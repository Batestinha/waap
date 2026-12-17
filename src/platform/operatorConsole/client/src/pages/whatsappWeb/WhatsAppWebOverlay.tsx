import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, ConfigProvider, Dropdown, Tooltip } from '@m3/ui';
import { ChevronUp, ExternalLink, Expand, Maximize2, Minimize2, Minus, MoreHorizontal, MoveDiagonal, MoveDiagonal2, Monitor, Smartphone, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, withQueryParams } from '../../api/client';
import type { OperatorConsolePageDescriptor, RuntimeContextBot, RuntimeContextSelection, WhatsAppWebStatus } from '../../types';
import { pageIdForPath } from '../../app/paths';
import { WhatsAppRemoteViewer } from './WhatsAppRemoteViewer';
import { WhatsAppQrIcon } from '../../components/AccountConnectionIcons';
import { WhatsAppIcon } from '../../components/WaapMark';
import { WhatsAppWebBackNavigation } from './WhatsAppWebBackNavigation';
import { useDismissHeaderMenu, useHeaderSlot } from '../../layout/HeaderSlots';

const OVERLAY_STORAGE_KEY = 'operator-console.whatsapp-web.overlay.v2';
const OVERLAY_TITLEBAR_HEIGHT = 48;
const OVERLAY_BORDER_SIZE = 2;
const OVERLAY_MARGIN = 8;
const OVERLAY_MINIMIZED_WIDTH = 320;
const OVERLAY_MINIMIZED_HEIGHT = OVERLAY_TITLEBAR_HEIGHT + OVERLAY_BORDER_SIZE;
const OVERLAY_CORNERS = ['nw', 'ne', 'sw', 'se'] as const;
export type OverlayCorner = typeof OVERLAY_CORNERS[number];

export interface OverlayState {
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  layout?: 'phone' | 'desktop';
}

const DEFAULT_OVERLAY: OverlayState = {
  x: 72,
  y: 96,
  width: 398,
  height: 850,
  minimized: false,
  layout: 'phone'
};

const STATUS_COPY: Record<WhatsAppWebStatus['state'], { label: string; tone: 'ok' | 'busy' | 'off' | 'error' }> = {
  running: { label: 'Live', tone: 'ok' },
  starting: { label: 'Starting', tone: 'busy' },
  stopped: { label: 'Stopped', tone: 'off' },
  failed: { label: 'Failed', tone: 'error' }
};

/** The WhatsApp Remote workspace (USER 12-11): both viewers, Primary and Web, in the big page. */
export const NATIVE_UI_PAGE_PATH = '/native-ui';
/** Its old path, still an alias of the workspace. */
const WHATSAPP_WEB_PAGE_ALIAS = '/platform/whatsapp-web';
/** Where the bubble's "Open WhatsApp Remote" remembers the way back: the page and the window's place and size. */
const BUBBLE_RETURN_KEY = 'operator-console.native-ui.bubble-return.v1';
/** Chats has its own composer in the bottom-right corner, so the launcher sits above it there. */
const CHATS_PAGE_PATH = '/chats';

export function whatsAppWebLauncherPlacement(pathname: string): 'chats' | 'default' {
  return [CHATS_PAGE_PATH, '/whatsapp/archive'].includes(pathname.replace(/\/+$/, '')) ? 'chats' : 'default';
}

/**
 * Where the floating launcher shows: on every page when the overlay setting is on, except WhatsApp Remote workspace,
 * which already has the viewers. Keep an existing floating window mounted while navigating.
 */
export function whatsAppWebLauncherVisible(input: { pathname: string; search: string; overlayEnabled: boolean; open: boolean }): boolean {
  if (input.open) return true;
  const path = input.pathname.replace(/\/+$/, '');
  return input.overlayEnabled && path !== NATIVE_UI_PAGE_PATH && path !== WHATSAPP_WEB_PAGE_ALIAS;
}

/** The WhatsApp Remote workspace for one bot; `place` opens that viewer at once, `fromBubble` shows the way back. */
export function whatsAppWebPagePath(runtimeBindingId: string, options: { place?: string | undefined; fromBubble?: boolean } = {}): string {
  const params = new URLSearchParams({ runtimeBindingId });
  if (options.place) params.set('place', options.place);
  if (options.fromBubble) params.set('from', 'bubble');
  return `${NATIVE_UI_PAGE_PATH}?${params}`;
}

/** The page the operator left through the bubble, and the floating window as it was. */
export interface BubbleReturn { path: string; label: string; overlay: OverlayState; runtimeBindingId: string }

export function readBubbleReturn(): BubbleReturn | null {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(BUBBLE_RETURN_KEY) ?? 'null') as Partial<BubbleReturn> | null;
    if (!parsed || typeof parsed.path !== 'string' || !parsed.path.startsWith('/') || parsed.path.startsWith('//') || typeof parsed.runtimeBindingId !== 'string' || !parsed.overlay) return null;
    return { path: parsed.path, label: typeof parsed.label === 'string' && parsed.label ? parsed.label : 'previous page', runtimeBindingId: parsed.runtimeBindingId,
      overlay: { ...DEFAULT_OVERLAY, ...parsed.overlay } };
  } catch { return null; }
}

function writeBubbleReturn(value: BubbleReturn | null): void {
  try {
    if (value) window.sessionStorage.setItem(BUBBLE_RETURN_KEY, JSON.stringify(value));
    else window.sessionStorage.removeItem(BUBBLE_RETURN_KEY);
  } catch { /* Session storage may be unavailable. */ }
}

interface NativeUiOverlayControls {
  /** Goes back to the page the bubble was opened from and reopens the floating window where and as it was. */
  returnToBubble: (back: BubbleReturn) => void;
}

const OverlayContext = createContext<NativeUiOverlayControls | null>(null);

export function useNativeUiOverlay(): NativeUiOverlayControls | null {
  return useContext(OverlayContext);
}

export function WhatsAppWebOverlayProvider(props: { children: ReactNode; runtimeContext: RuntimeContextSelection; pages?: OperatorConsolePageDescriptor[] | undefined }): ReactElement {
  const [status, setStatus] = useState<WhatsAppWebStatus | null>(null);
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const selectedBot = selectedRuntimeBot(props.runtimeContext);
  const whatsAppSessionId = selectedBot?.whatsAppSessionId ?? '';
  const launcherVisible = Boolean(status && selectedBot && whatsAppWebLauncherVisible({
    pathname: location.pathname,
    search: location.search,
    overlayEnabled: status.settings.overlayEnabled,
    open
  }));

  useEffect(() => {
    if (!whatsAppSessionId) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    const load = () => {
      void api<WhatsAppWebStatus>(withQueryParams('/api/v1/whatsapp-web/status', { whatsAppSessionId }))
        .then((next) => {
          if (!cancelled) setStatus(next);
        })
        .catch(() => {
          if (!cancelled) setStatus(null);
        });
    };
    load();
    const interval = window.setInterval(load, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [whatsAppSessionId]);

  useEffect(() => {
    setOpen(false);
  }, [whatsAppSessionId]);

  /** The bubble's "Open WhatsApp Remote": remember the page and the window, then open the same viewer in the workspace. */
  const openInWorkspace = useCallback((overlay: OverlayState, place: string | undefined) => {
    if (!selectedBot) return;
    const pageId = props.pages ? pageIdForPath(location.pathname, props.pages) : '';
    const page = props.pages?.find(item => item.id === pageId);
    writeBubbleReturn({ path: location.pathname + location.search, label: page?.navLabel ?? page?.title ?? 'previous page', overlay,
      runtimeBindingId: selectedBot.runtimeBindingId });
    setOpen(false);
    navigate(whatsAppWebPagePath(selectedBot.runtimeBindingId, { place, fromBubble: true }));
  }, [location.pathname, location.search, navigate, props.pages, selectedBot]);

  const controls = useMemo<NativeUiOverlayControls>(() => ({
    returnToBubble: (back) => {
      writeOverlayState(back.overlay);
      writeBubbleReturn(null);
      navigate(back.path);
      setOpen(true);
    }
  }), [navigate]);

  const tone = status ? STATUS_COPY[status.state]?.tone ?? 'off' : 'off';
  // USER 12-14 review: the launcher is a header tool, not a floating button over the page; the floating window stays.
  const headerTools = useHeaderSlot('tools');
  const dismissHeaderMenu = useDismissHeaderMenu();
  const launcherButton = <Tooltip title={`Open WhatsApp Remote in a floating window (${status ? STATUS_COPY[status.state]?.label ?? 'Stopped' : 'Stopped'})`} placement="bottom">
    <button type="button" className={headerTools ? 'operator-native-ui-button' : 'whatsapp-web-overlay-button'} aria-label="Open WhatsApp Remote overlay"
      onClick={() => { dismissHeaderMenu?.(); setOpen(true); }}>
      <span className="whatsapp-web-overlay-button-icon" aria-hidden="true"><WhatsAppIcon size={18} /></span>
      <span className="whatsapp-web-overlay-button-label">WhatsApp Remote</span>
      <span className={`whatsapp-web-status-dot ${tone}`} aria-hidden="true" />
    </button>
  </Tooltip>;
  return (
    <OverlayContext.Provider value={controls}><WhatsAppWebBackNavigation>
      {props.children}
      {launcherVisible && status && selectedBot && !open && headerTools ? createPortal(launcherButton, headerTools) : null}
      {launcherVisible && status && selectedBot && (open || !headerTools) ? createPortal(
        <div className={`whatsapp-web-overlay-root placement-${whatsAppWebLauncherPlacement(location.pathname)}`}>
          {!open ? (
            <div className="whatsapp-web-overlay-launcher">{launcherButton}</div>
          ) : (
            <WhatsAppWebFloatingWindow
              status={status}
              selectedBot={selectedBot}
              onClose={() => setOpen(false)}
              onStatus={setStatus}
              onOpenInWorkspace={openInWorkspace}
            />
          )}
        </div>,
        document.body
      ) : null}
    </WhatsAppWebBackNavigation></OverlayContext.Provider>
  );
}

function WhatsAppWebFloatingWindow(props: {
  status: WhatsAppWebStatus;
  selectedBot: RuntimeContextBot;
  onClose: () => void;
  onStatus: (status: WhatsAppWebStatus) => void;
  onOpenInWorkspace: (overlay: OverlayState, place: string | undefined) => void;
}): ReactElement {
  const [overlay, setOverlay] = useState<OverlayState>(() => readOverlayState());
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  const [moving, setMoving] = useState(false);
  const [restore, setRestore] = useState<OverlayState | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; corner: OverlayCorner; origin: OverlayState } | null>(null);
  const status = STATUS_COPY[props.status.state] ?? STATUS_COPY.stopped;
  const account = props.selectedBot.whatsAppAccountDisplayName ?? props.selectedBot.whatsAppSessionDisplayName ?? props.selectedBot.label;
  const mismatched = props.status.identityStatus === 'mismatched';
  const style: CSSProperties = {
    left: overlay.x,
    top: overlay.y,
    width: overlay.minimized ? Math.min(OVERLAY_MINIMIZED_WIDTH, window.innerWidth - 16) : overlay.width,
    height: overlay.minimized ? OVERLAY_MINIMIZED_HEIGHT : overlay.height
  };

  useEffect(() => {
    writeOverlayState(overlay);
  }, [overlay]);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const resize = resizeRef.current;
      if (resize) {
        setRestore(null);
        setOverlay(resizeOverlayFromCorner(resize.origin, resize.corner, event.clientX - resize.startX, event.clientY - resize.startY));
        return;
      }
      const drag = dragRef.current;
      if (!drag) return;
      setOverlay((current) => normalizeOverlayState({
        ...current,
        x: drag.originX + event.clientX - drag.startX,
        y: drag.originY + event.clientY - drag.startY
      }));
    };
    const onPointerUp = () => {
      dragRef.current = null;
      resizeRef.current = null;
      setMoving(false);
    };
    const onWindowResize = () => setOverlay((current) => normalizeOverlayState(current));
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('resize', onWindowResize);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('resize', onWindowResize);
    };
  }, []);

  const toggleMinimized = () => setOverlay((current) => normalizeOverlayState({ ...current, minimized: !current.minimized }));
  const toggleFit = () => {
    if (restore) {
      setOverlay(normalizeOverlayState({ ...restore, minimized: false }));
      setRestore(null);
      return;
    }
    setRestore(overlay);
    const fitted = overlay.layout === 'phone'
      ? normalizeOverlayState({ ...overlay, width: 538, height: window.innerHeight, minimized: false })
      : normalizeOverlayState({ ...overlay, width: window.innerWidth, height: window.innerHeight, minimized: false });
    setOverlay(normalizeOverlayState({
      ...fitted,
      x: Math.round((window.innerWidth - fitted.width) / 2),
      y: Math.round((window.innerHeight - fitted.height) / 2)
    }));
  };
  const control = (label: string, icon: ReactElement, onClick: () => void, className = '', hint = label) => (
    <Tooltip title={hint} placement="bottom">
      <Button type="text" size="small" className={`whatsapp-web-window-control ${className}`} icon={icon} aria-label={label} onClick={(event) => { event.stopPropagation(); onClick(); }} />
    </Tooltip>
  );

  // The floating root is at z-index 4000. Portalled menus, tooltips and dialogs
  // must stay above it so their visible controls receive pointer input.
  return (
    <ConfigProvider theme={{ token: { zIndexPopupBase: 4100 } }}><section
      className={`whatsapp-web-floating layout-${overlay.layout ?? 'desktop'} ${overlay.minimized ? 'minimized' : ''} ${moving ? 'moving' : ''}`}
      style={style}
      role="dialog"
      aria-label="WhatsApp Remote"
    >
      <header
        className="whatsapp-web-floating-titlebar"
        onPointerDown={(event) => {
          // Popup menus are portalled outside the title bar, but React still
          // bubbles their events here. Capturing them would swallow menu clicks.
          if (!event.currentTarget.contains(event.target as Node) || event.button !== 0 || (event.target as HTMLElement).closest('button, [data-ui=segmented]')) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = {
            startX: event.clientX,
            startY: event.clientY,
            originX: overlay.x,
            originY: overlay.y
          };
          setMoving(true);
        }}
        onDoubleClick={(event) => {
          if (!event.currentTarget.contains(event.target as Node) || (event.target as HTMLElement).closest('button, [data-ui=segmented]')) return;
          toggleMinimized();
        }}
      >
        <span className="whatsapp-web-floating-app" aria-hidden="true"><WhatsAppQrIcon size={22} /></span>
        <span className="whatsapp-web-floating-heading">
          <strong>{account || 'WhatsApp Remote'}</strong>
          <span className="whatsapp-web-floating-subtitle">
            <span className={`whatsapp-web-status-dot ${status.tone}`} aria-hidden="true" />
            <span>WhatsApp Remote · {status.label}</span>
            {mismatched ? <span className="whatsapp-web-floating-warning">· different account</span> : null}
          </span>
        </span>
        <div className="whatsapp-web-floating-tools" ref={setToolbarTarget} hidden={overlay.minimized} />
        <div className="whatsapp-web-floating-controls">
          {!overlay.minimized ? <Dropdown trigger={['click']} menu={{ items: [
            { key: 'layout', icon: overlay.layout === 'phone' ? <Monitor size={16} /> : <Smartphone size={16} />,
              label: overlay.layout === 'phone' ? 'Switch to desktop layout' : 'Switch to mobile layout',
              onClick: () => { setRestore(null); setOverlay(normalizeOverlayState({ ...overlay, layout: overlay.layout === 'phone' ? 'desktop' : 'phone', width: overlay.layout === 'phone' ? 982 : 398, height: overlay.layout === 'phone' ? 640 : 850 })); } },
            { key: 'fit', icon: restore ? <Minimize2 size={16} /> : <Maximize2 size={16} />, label: restore ? 'Restore size' : 'Fit to screen', onClick: toggleFit },
            { key: 'page', icon: <ExternalLink size={16} />, label: 'Open full page', onClick: () => props.onOpenInWorkspace(restore ?? overlay, props.status.display) }
          ] }}>
            <Button type="text" size="small" className="whatsapp-web-window-control" icon={<MoreHorizontal size={17} />} aria-label="WhatsApp Remote window options" />
          </Dropdown> : null}
          {!overlay.minimized ? control('Open full page', <Expand size={16} />, () => props.onOpenInWorkspace(restore ?? overlay, props.status.display), 'workspace',
            'Open in WhatsApp Remote workspace (a shortcut there brings you back here)') : null}
          {control(overlay.minimized ? 'Restore WhatsApp Remote overlay' : 'Minimize WhatsApp Remote overlay', overlay.minimized ? <ChevronUp size={16} /> : <Minus size={16} />, toggleMinimized, '', overlay.minimized ? 'Restore' : 'Minimize (WhatsApp Remote keeps running)')}
          {control('Close WhatsApp Remote overlay', <X size={16} />, props.onClose, 'close', 'Close (the window closes when no other view is open)')}
        </div>
      </header>
      {/* Stays mounted while minimized: the server closes the window when its last viewer disconnects. */}
      <div className="whatsapp-web-floating-body" hidden={overlay.minimized}>
          <WhatsAppRemoteViewer
            surface="overlay"
            runtimeBindingId={props.selectedBot.runtimeBindingId}
            compact
            paused={overlay.minimized}
            layout={props.status.display === 'primary-device' ? 'auto' : overlay.layout ?? 'desktop'}
            toolbarTarget={toolbarTarget}
            whatsAppSessionId={props.selectedBot.whatsAppSessionId}
            defaultMode={props.status.settings.defaultMode}
            onStatus={props.onStatus}
          />
      </div>
      {!overlay.minimized ? OVERLAY_CORNERS.map((corner) => (
        <button
          key={corner}
          type="button"
          className={`whatsapp-web-floating-resize-grip corner-${corner}`}
          aria-label={corner === 'se' ? 'Resize WhatsApp Remote overlay' : `Resize WhatsApp Remote overlay from the ${CORNER_NAMES[corner]} corner`}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            // Archive iframes otherwise swallow movement when the pointer
            // outruns a growing window or crosses the underlying page.
            event.currentTarget.setPointerCapture(event.pointerId);
            resizeRef.current = { startX: event.clientX, startY: event.clientY, corner, origin: overlay };
            setMoving(true);
          }}
        >
          {corner === 'nw' || corner === 'se' ? <MoveDiagonal2 size={13} /> : <MoveDiagonal size={13} />}
        </button>
      )) : null}
    </section></ConfigProvider>
  );
}

const CORNER_NAMES: Record<OverlayCorner, string> = { nw: 'top-left', ne: 'top-right', sw: 'bottom-left', se: 'bottom-right' };

/** Resize both axes independently, keeping the opposite corner fixed. */
export function resizeOverlayFromCorner(origin: OverlayState, corner: OverlayCorner, deltaX: number, deltaY: number): OverlayState {
  const right = corner.endsWith('e');
  const bottom = corner.startsWith('s');
  const maxWidth = right ? window.innerWidth - OVERLAY_MARGIN - origin.x : origin.x + origin.width - OVERLAY_MARGIN;
  const maxHeight = bottom ? window.innerHeight - OVERLAY_MARGIN - origin.y : origin.y + origin.height - OVERLAY_MARGIN;
  const sized = normalizeOverlayState({
    ...origin,
    width: Math.min(maxWidth, origin.width + (right ? deltaX : -deltaX)),
    height: Math.min(maxHeight, origin.height + (bottom ? deltaY : -deltaY))
  });
  return normalizeOverlayState({
    ...sized,
    x: right ? origin.x : origin.x + origin.width - sized.width,
    y: bottom ? origin.y : origin.y + origin.height - sized.height
  });
}

function selectedRuntimeBot(runtimeContext: RuntimeContextSelection): RuntimeContextBot | null {
  const bots = runtimeContext.state?.bots ?? [];
  const selected = runtimeContext.selectedRuntimeBindingId
    ? bots.find((bot) => bot.runtimeBindingId === runtimeContext.selectedRuntimeBindingId)
    : undefined;
  return selected ?? (bots.length === 1 ? bots[0] ?? null : null);
}

function readOverlayState(): OverlayState {
  try {
    const raw = window.localStorage.getItem(OVERLAY_STORAGE_KEY);
    if (!raw) return normalizeOverlayState(DEFAULT_OVERLAY);
    const parsed = JSON.parse(raw) as Partial<OverlayState>;
    return normalizeOverlayState({
      x: numberOr(parsed.x, DEFAULT_OVERLAY.x),
      y: numberOr(parsed.y, DEFAULT_OVERLAY.y),
      width: numberOr(parsed.width, DEFAULT_OVERLAY.width),
      height: numberOr(parsed.height, DEFAULT_OVERLAY.height),
      minimized: parsed.minimized === true,
      layout: parsed.layout === 'desktop' ? 'desktop' : 'phone'
    });
  } catch {
    return normalizeOverlayState(DEFAULT_OVERLAY);
  }
}

function writeOverlayState(state: OverlayState): void {
  try {
    window.localStorage.setItem(OVERLAY_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Local storage may be unavailable.
  }
}

function numberOr(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function normalizeOverlayState(state: OverlayState): OverlayState {
  const screenWidth = typeof window === 'undefined' ? 1280 : window.innerWidth;
  const screenHeight = typeof window === 'undefined' ? 900 : window.innerHeight;
  const phone = state.layout === 'phone';
  const maxWidth = Math.max(0, Math.min(3860, screenWidth - OVERLAY_MARGIN * 2));
  const maxHeight = Math.max(0, Math.min(2230, screenHeight - OVERLAY_MARGIN * 2));
  const width = clamp(Math.round(state.width), Math.min(phone ? 358 : 658, maxWidth), maxWidth);
  const height = clamp(Math.round(state.height), Math.min(phone ? 400 : 430, maxHeight), maxHeight);
  const renderedWidth = state.minimized ? Math.min(OVERLAY_MINIMIZED_WIDTH, maxWidth) : width;
  const renderedHeight = state.minimized ? OVERLAY_MINIMIZED_HEIGHT : height;
  return {
    ...state, width, height,
    x: clamp(Math.round(state.x), OVERLAY_MARGIN, Math.max(OVERLAY_MARGIN, screenWidth - renderedWidth - OVERLAY_MARGIN)),
    y: clamp(Math.round(state.y), OVERLAY_MARGIN, Math.max(OVERLAY_MARGIN, screenHeight - renderedHeight - OVERLAY_MARGIN))
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
