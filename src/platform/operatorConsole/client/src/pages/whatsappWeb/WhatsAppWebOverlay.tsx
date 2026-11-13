import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Tooltip } from 'antd';
import { ChevronUp, ExternalLink, Maximize2, MessageCircle, Minimize2, Minus, MoveDiagonal2, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, withQueryParams } from '../../api/client';
import type { RuntimeContextBot, RuntimeContextSelection, WhatsAppWebStatus } from '../../types';
import { RemoteWhatsAppWeb } from './RemoteWhatsAppWeb';

const OVERLAY_STORAGE_KEY = 'operator-console.whatsapp-web.overlay';
const OVERLAY_FRAME_ASPECT = 16 / 9;
const OVERLAY_MIN_FRAME_WIDTH = 640;
const OVERLAY_BORDER_SIZE = 2;
const OVERLAY_BODY_PADDING_X = 16;
const OVERLAY_BODY_PADDING_Y = 16;
const OVERLAY_TITLEBAR_HEIGHT = 52;
const OVERLAY_CHROME_WIDTH = OVERLAY_BORDER_SIZE + OVERLAY_BODY_PADDING_X;
const OVERLAY_CHROME_HEIGHT = OVERLAY_BORDER_SIZE + OVERLAY_TITLEBAR_HEIGHT + OVERLAY_BODY_PADDING_Y;
const OVERLAY_MIN_WIDTH = OVERLAY_MIN_FRAME_WIDTH + OVERLAY_CHROME_WIDTH;
const OVERLAY_MIN_HEIGHT = Math.round(OVERLAY_MIN_FRAME_WIDTH / OVERLAY_FRAME_ASPECT) + OVERLAY_CHROME_HEIGHT;
const OVERLAY_MARGIN = 8;
const OVERLAY_MINIMIZED_WIDTH = 320;
const OVERLAY_MINIMIZED_HEIGHT = OVERLAY_TITLEBAR_HEIGHT + OVERLAY_BORDER_SIZE;

interface OverlayState {
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
}

const DEFAULT_OVERLAY: OverlayState = {
  x: 72,
  y: 96,
  width: 982,
  height: 640,
  minimized: false
};

const STATUS_COPY: Record<WhatsAppWebStatus['state'], { label: string; tone: 'ok' | 'busy' | 'off' | 'error' }> = {
  running: { label: 'Live', tone: 'ok' },
  starting: { label: 'Starting', tone: 'busy' },
  stopped: { label: 'Stopped', tone: 'off' },
  failed: { label: 'Failed', tone: 'error' }
};

/** Account workspace tab that hosts WhatsApp Web; the old page path redirects there. */
const WHATSAPP_WEB_PAGE_ALIAS = '/platform/whatsapp-web';
const ACCOUNTS_PAGE_PATH = '/platform/whatsapp-accounts-providers';
/** The Chats page has its own composer in the bottom-right corner. */
const CHATS_PAGE_PATH = '/whatsapp/archive';

/**
 * Where the floating launcher shows: everywhere except Chats when the overlay
 * setting is on; only on the WhatsApp Web tab when it is off; always while the
 * window is open. Phones hide it with CSS.
 */
export function whatsAppWebLauncherVisible(input: { pathname: string; search: string; overlayEnabled: boolean; open: boolean }): boolean {
  if (input.open) return true;
  const path = input.pathname.replace(/\/+$/, '');
  if (path === CHATS_PAGE_PATH) return false;
  const onWhatsAppWebTab = path === WHATSAPP_WEB_PAGE_ALIAS || (path === ACCOUNTS_PAGE_PATH && new URLSearchParams(input.search).get('tab') === 'web');
  return input.overlayEnabled || onWhatsAppWebTab;
}

export function whatsAppWebPagePath(runtimeBindingId: string): string {
  return `${WHATSAPP_WEB_PAGE_ALIAS}?${new URLSearchParams({ runtimeBindingId })}`;
}

export function WhatsAppWebOverlayProvider(props: { children: ReactNode; runtimeContext: RuntimeContextSelection }): ReactElement {
  const [status, setStatus] = useState<WhatsAppWebStatus | null>(null);
  const [open, setOpen] = useState(false);
  const location = useLocation();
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

  const tone = status ? STATUS_COPY[status.state]?.tone ?? 'off' : 'off';
  return (
    <>
      {props.children}
      {launcherVisible && status && selectedBot ? createPortal(
        <div className="whatsapp-web-overlay-root">
          {!open ? (
            <div className="whatsapp-web-overlay-launcher">
              <Tooltip title="Open WhatsApp Web floating window" placement="left">
                <button
                  type="button"
                  className="whatsapp-web-overlay-button"
                  aria-label="Open WhatsApp Web overlay"
                  onClick={() => setOpen(true)}
                >
                  <span className="whatsapp-web-overlay-button-icon" aria-hidden="true"><MessageCircle size={18} /></span>
                  <span>WhatsApp Web</span>
                  <span className={`whatsapp-web-status-dot ${tone}`} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          ) : (
            <WhatsAppWebFloatingWindow
              status={status}
              selectedBot={selectedBot}
              onClose={() => setOpen(false)}
              onStatus={setStatus}
            />
          )}
        </div>,
        document.body
      ) : null}
    </>
  );
}

function WhatsAppWebFloatingWindow(props: {
  status: WhatsAppWebStatus;
  selectedBot: RuntimeContextBot;
  onClose: () => void;
  onStatus: (status: WhatsAppWebStatus) => void;
}): ReactElement {
  const navigate = useNavigate();
  const [overlay, setOverlay] = useState<OverlayState>(() => readOverlayState());
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  const [moving, setMoving] = useState(false);
  const [restore, setRestore] = useState<OverlayState | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; originWidth: number } | null>(null);
  const status = STATUS_COPY[props.status.state] ?? STATUS_COPY.stopped;
  const account = props.selectedBot.whatsAppAccountDisplayName ?? props.selectedBot.whatsAppSessionDisplayName ?? props.selectedBot.label;
  const mismatched = props.status.identityStatus === 'mismatched';
  const style: CSSProperties = {
    left: overlay.x,
    top: overlay.y,
    width: overlay.minimized ? OVERLAY_MINIMIZED_WIDTH : overlay.width,
    height: overlay.minimized ? OVERLAY_MINIMIZED_HEIGHT : overlay.height
  };

  useEffect(() => {
    writeOverlayState(overlay);
  }, [overlay]);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const resize = resizeRef.current;
      if (resize) {
        const deltaX = event.clientX - resize.startX;
        const deltaY = event.clientY - resize.startY;
        const deltaFrameWidth = Math.abs(deltaX) >= Math.abs(deltaY * OVERLAY_FRAME_ASPECT)
          ? deltaX
          : deltaY * OVERLAY_FRAME_ASPECT;
        setRestore(null);
        setOverlay((current) => normalizeOverlayFrameWidth(current, frameWidthFromOverlayWidth(resize.originWidth) + deltaFrameWidth));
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
    window.addEventListener('resize', onWindowResize);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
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
    const fitted = normalizeOverlayFrameWidth({ ...overlay, minimized: false }, Number.MAX_SAFE_INTEGER);
    setOverlay(normalizeOverlayState({
      ...fitted,
      x: Math.round((window.innerWidth - fitted.width) / 2),
      y: Math.round((window.innerHeight - fitted.height) / 2)
    }));
  };
  const control = (label: string, icon: ReactElement, onClick: () => void, className = '') => (
    <Tooltip title={label} placement="bottom">
      <Button type="text" size="small" className={`whatsapp-web-window-control ${className}`} icon={icon} aria-label={label} onClick={(event) => { event.stopPropagation(); onClick(); }} />
    </Tooltip>
  );

  return (
    <section
      className={`whatsapp-web-floating ${overlay.minimized ? 'minimized' : ''} ${moving ? 'moving' : ''}`}
      style={style}
      role="dialog"
      aria-label="WhatsApp Web"
    >
      <header
        className="whatsapp-web-floating-titlebar"
        onPointerDown={(event) => {
          if (event.button !== 0 || (event.target as HTMLElement).closest('button, .ant-segmented')) return;
          dragRef.current = {
            startX: event.clientX,
            startY: event.clientY,
            originX: overlay.x,
            originY: overlay.y
          };
          setMoving(true);
        }}
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement).closest('button, .ant-segmented')) return;
          toggleMinimized();
        }}
      >
        <span className="whatsapp-web-floating-app" aria-hidden="true"><MessageCircle size={18} /></span>
        <span className="whatsapp-web-floating-heading">
          <strong>WhatsApp Web</strong>
          <span className="whatsapp-web-floating-subtitle">
            <span className={`whatsapp-web-status-dot ${status.tone}`} aria-hidden="true" />
            <span>{status.label}</span>
            {account ? <span className="whatsapp-web-floating-account">· {account}</span> : null}
            {mismatched ? <span className="whatsapp-web-floating-warning">· different account</span> : null}
          </span>
        </span>
        <div className="whatsapp-web-floating-tools" ref={setToolbarTarget} hidden={overlay.minimized} />
        <div className="whatsapp-web-floating-controls">
          {!overlay.minimized ? control('Open full page', <ExternalLink size={15} />, () => { props.onClose(); navigate(whatsAppWebPagePath(props.selectedBot.runtimeBindingId)); }) : null}
          {!overlay.minimized ? control(restore ? 'Restore size' : 'Fit to screen', restore ? <Minimize2 size={15} /> : <Maximize2 size={15} />, toggleFit) : null}
          {control(overlay.minimized ? 'Restore WhatsApp Web overlay' : 'Minimize WhatsApp Web overlay', overlay.minimized ? <ChevronUp size={16} /> : <Minus size={16} />, toggleMinimized)}
          {control('Close WhatsApp Web overlay', <X size={16} />, props.onClose, 'close')}
        </div>
      </header>
      {!overlay.minimized ? (
        <div className="whatsapp-web-floating-body">
          <RemoteWhatsAppWeb
            surface="overlay"
            compact
            toolbarTarget={toolbarTarget}
            whatsAppSessionId={props.selectedBot.whatsAppSessionId}
            defaultMode={props.status.settings.defaultMode}
            onStatus={props.onStatus}
          />
        </div>
      ) : null}
      {!overlay.minimized ? (
        <button
          type="button"
          className="whatsapp-web-floating-resize-grip"
          aria-label="Resize WhatsApp Web overlay"
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            resizeRef.current = {
              startX: event.clientX,
              startY: event.clientY,
              originWidth: overlay.width
            };
            setMoving(true);
          }}
        >
          <MoveDiagonal2 size={13} />
        </button>
      ) : null}
    </section>
  );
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
      minimized: parsed.minimized === true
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

function normalizeOverlayState(state: OverlayState): OverlayState {
  const requestedFrameWidth = Math.max(
    frameWidthFromOverlayWidth(state.width),
    frameWidthFromOverlayHeight(state.height)
  );
  return normalizeOverlayFrameWidth(state, requestedFrameWidth);
}

function normalizeOverlayFrameWidth(state: OverlayState, requestedFrameWidth: number): OverlayState {
  const maxWidth = typeof window === 'undefined'
    ? DEFAULT_OVERLAY.width
    : Math.max(OVERLAY_MIN_WIDTH, window.innerWidth - (OVERLAY_MARGIN * 2));
  const maxHeight = typeof window === 'undefined'
    ? DEFAULT_OVERLAY.height
    : Math.max(OVERLAY_MIN_HEIGHT, window.innerHeight - (OVERLAY_MARGIN * 2));
  const maxFrameWidth = Math.max(
    OVERLAY_MIN_FRAME_WIDTH,
    Math.min(frameWidthFromOverlayWidth(maxWidth), frameWidthFromOverlayHeight(maxHeight))
  );
  const frameWidth = clamp(Math.round(requestedFrameWidth), OVERLAY_MIN_FRAME_WIDTH, maxFrameWidth);
  const width = frameWidth + OVERLAY_CHROME_WIDTH;
  const height = Math.round(frameWidth / OVERLAY_FRAME_ASPECT) + OVERLAY_CHROME_HEIGHT;
  const renderedHeight = state.minimized ? OVERLAY_MINIMIZED_HEIGHT : height;
  const renderedWidth = state.minimized ? OVERLAY_MINIMIZED_WIDTH : width;
  const maxX = typeof window === 'undefined' ? state.x : Math.max(OVERLAY_MARGIN, window.innerWidth - renderedWidth - OVERLAY_MARGIN);
  const maxY = typeof window === 'undefined' ? state.y : Math.max(OVERLAY_MARGIN, window.innerHeight - renderedHeight - OVERLAY_MARGIN);
  return {
    x: clamp(Math.round(state.x), OVERLAY_MARGIN, maxX),
    y: clamp(Math.round(state.y), OVERLAY_MARGIN, maxY),
    width,
    height,
    minimized: state.minimized
  };
}

function frameWidthFromOverlayWidth(width: number): number {
  return Math.max(0, width - OVERLAY_CHROME_WIDTH);
}

function frameWidthFromOverlayHeight(height: number): number {
  return Math.max(0, (height - OVERLAY_CHROME_HEIGHT) * OVERLAY_FRAME_ASPECT);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
