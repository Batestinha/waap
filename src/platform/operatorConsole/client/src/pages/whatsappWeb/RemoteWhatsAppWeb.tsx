import type { KeyboardEvent, MouseEvent, ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert, App, Segmented, Spin, Tooltip, Typography } from 'antd';
import { Eye, Lock, MonitorOff, MousePointer2, TriangleAlert } from 'lucide-react';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { StatusTag } from '../../components/StatusTag';
import type { WhatsAppWebControlMode, WhatsAppWebFrame, WhatsAppWebStatus, WhatsAppWebSurface } from '../../types';

const MODE_STORAGE_KEY = 'operator-console.whatsapp-web.mode';
const RESIZE_EPSILON_PX = 8;
const VIEWPORT_LIMITS = {
  minWidth: 320,
  maxWidth: 3840,
  minHeight: 240,
  maxHeight: 2160
};

interface WhatsAppWebInputResponse {
  accepted: boolean;
  text?: string | undefined;
}

interface MessageNotifier {
  error: (content: string) => void;
}

export function RemoteWhatsAppWeb(props: {
  surface: WhatsAppWebSurface;
  compact?: boolean | undefined;
  whatsAppSessionId: string;
  defaultMode: WhatsAppWebControlMode;
  onStatus?: (status: WhatsAppWebStatus) => void;
  /** Floating window title bar: the mode switch renders there instead of above the frame. */
  toolbarTarget?: HTMLElement | null | undefined;
  /** Minimized: stay connected (keeps WhatsApp Web running) but skip rendering frames. */
  paused?: boolean | undefined;
}): ReactElement {
  const { message } = App.useApp();
  const viewerId = useMemo(() => `wa-web-${props.surface}-${props.whatsAppSessionId}-${randomId()}`, [props.surface, props.whatsAppSessionId]);
  const frameBoxRef = useRef<HTMLDivElement | null>(null);
  const keyboardBridgeRef = useRef<HTMLTextAreaElement | null>(null);
  const mouseDownRef = useRef(false);
  const lastResizeRef = useRef<{ width: number; height: number } | null>(null);
  const [status, setStatus] = useState<WhatsAppWebStatus | null>(null);
  const [frame, setFrame] = useState<WhatsAppWebFrame | null>(null);
  const pausedRef = useRef(Boolean(props.paused));
  const pendingFrameRef = useRef<WhatsAppWebFrame | null>(null);
  const [streamError, setStreamError] = useState('');
  const [mode, setModeState] = useState<WhatsAppWebControlMode>(() => readMode(props.defaultMode));
  const controlledHere = status?.controllerViewerId === viewerId;
  const canSendInput = mode === 'interactive' && controlledHere && status?.running === true;

  const updateStatus = useCallback((next: WhatsAppWebStatus) => {
    setStatus(next);
    if (next.state === 'failed' || next.state === 'stopped') {
      setFrame(null);
    }
    props.onStatus?.(next);
  }, [props.onStatus]);

  useEffect(() => {
    setStatus(null);
    setFrame(null);
    setStreamError('');
    lastResizeRef.current = null;
  }, [props.whatsAppSessionId]);

  useEffect(() => {
    const initialSize = viewportSizeFromElement(frameBoxRef.current);
    lastResizeRef.current = initialSize;
    const source = new EventSource(withQueryParams('/api/v1/whatsapp-web/stream', {
      viewerId,
      whatsAppSessionId: props.whatsAppSessionId,
      surface: props.surface,
      width: initialSize?.width,
      height: initialSize?.height
    }));
    source.addEventListener('status', (event) => updateStatus(JSON.parse((event as MessageEvent).data) as WhatsAppWebStatus));
    source.addEventListener('frame', (event) => {
      const next = JSON.parse((event as MessageEvent).data) as WhatsAppWebFrame;
      if (pausedRef.current) {
        pendingFrameRef.current = next;
        return;
      }
      setFrame(next);
      setStreamError('');
    });
    source.addEventListener('error', (event) => {
      const data = (event as MessageEvent).data;
      setStreamError(data ? String(data) : 'WhatsApp Web stream disconnected.');
    });
    source.onerror = () => setStreamError('WhatsApp Web stream disconnected.');
    return () => {
      source.close();
      void api('/api/v1/whatsapp-web/control', {
        method: 'POST',
        bodyJson: { viewerId, whatsAppSessionId: props.whatsAppSessionId, surface: props.surface, mode: 'view_only' }
      }).catch(() => undefined);
    };
  }, [props.surface, props.whatsAppSessionId, updateStatus, viewerId]);

  useEffect(() => {
    const element = frameBoxRef.current;
    if (!element) {
      return;
    }
    let animationFrame = 0;
    const sendResize = () => {
      animationFrame = 0;
      const nextSize = viewportSizeFromElement(element);
      if (!nextSize || !viewportSizeChanged(lastResizeRef.current, nextSize)) {
        return;
      }
      lastResizeRef.current = nextSize;
      void api('/api/v1/whatsapp-web/input', {
        method: 'POST',
        bodyJson: { viewerId, kind: 'resize', width: nextSize.width, height: nextSize.height }
      }).catch(() => undefined);
    };
    const scheduleResize = () => {
      if (animationFrame) {
        window.cancelAnimationFrame(animationFrame);
      }
      animationFrame = window.requestAnimationFrame(sendResize);
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleResize);
    observer?.observe(element);
    window.addEventListener('resize', scheduleResize);
    scheduleResize();
    return () => {
      if (animationFrame) {
        window.cancelAnimationFrame(animationFrame);
      }
      observer?.disconnect();
      window.removeEventListener('resize', scheduleResize);
    };
  }, [viewerId]);

  useEffect(() => {
    if (mode === 'interactive') {
      void api<WhatsAppWebStatus>('/api/v1/whatsapp-web/control', {
        method: 'POST',
        bodyJson: { viewerId, whatsAppSessionId: props.whatsAppSessionId, surface: props.surface, mode }
      }).then(updateStatus).catch((error) => {
        setMode('view_only');
        message.error(errorMessage(error));
      });
      return;
    }
    void api<WhatsAppWebStatus>('/api/v1/whatsapp-web/control', {
      method: 'POST',
      bodyJson: { viewerId, whatsAppSessionId: props.whatsAppSessionId, surface: props.surface, mode }
    }).then(updateStatus).catch(() => undefined);
  }, [message, mode, props.surface, props.whatsAppSessionId, updateStatus, viewerId]);

  useEffect(() => {
    pausedRef.current = Boolean(props.paused);
    if (!props.paused && pendingFrameRef.current) {
      setFrame(pendingFrameRef.current);
      setStreamError('');
      pendingFrameRef.current = null;
    }
  }, [props.paused]);

  useEffect(() => {
    if (canSendInput) {
      focusKeyboardBridge(keyboardBridgeRef.current);
    }
  }, [canSendInput]);

  useEffect(() => {
    const element = frameBoxRef.current;
    if (!element || !canSendInput) {
      return;
    }
    const onWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      void postWheel(viewerId, element, event);
    };
    const options: AddEventListenerOptions = { capture: true, passive: false };
    element.addEventListener('wheel', onWheel, options);
    return () => {
      element.removeEventListener('wheel', onWheel, { capture: true });
    };
  }, [canSendInput, viewerId]);

  const setMode = (nextMode: WhatsAppWebControlMode) => {
    setModeState(nextMode);
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, nextMode);
    } catch {
      // Local storage may be unavailable.
    }
  };

  const controlledElsewhere = mode === 'interactive' && Boolean(status?.controllerViewerId) && !controlledHere;
  const modeOption = (value: WhatsAppWebControlMode, icon: ReactElement, label: string, hint: string) => props.compact
    ? { value, label: <Tooltip title={hint}><span className="whatsapp-web-mode-icon">{icon}<span className="whatsapp-web-sr-only">{label}</span></span></Tooltip> }
    : { value, icon, label };
  const modeSwitch = (
    <div className="whatsapp-web-mode-group">
      <Segmented
        className="whatsapp-web-mode-switch"
        size="small"
        value={mode}
        onChange={(value) => setMode(value as WhatsAppWebControlMode)}
        options={[
          modeOption('view_only', <Eye size={14} />, 'View', 'View only'),
          modeOption('interactive', <MousePointer2 size={14} />, 'Interact', 'Interact: click and type in WhatsApp Web'),
          modeOption('locked', <Lock size={14} />, 'Locked', 'Locked: nobody can interact')
        ]}
      />
      {controlledElsewhere ? (
        props.compact
          ? <Tooltip title={`Controlled by ${status?.interactiveSurface ?? 'another surface'}`}><span className="whatsapp-web-control-elsewhere" role="status" aria-label={`Controlled by ${status?.interactiveSurface ?? 'another surface'}`}><TriangleAlert size={14} /></span></Tooltip>
          : <Typography.Text type="secondary">Controlled by {status?.interactiveSurface ?? 'another surface'}</Typography.Text>
      ) : null}
    </div>
  );
  const inlineToolbar = props.toolbarTarget === undefined;

  return (
    <div className={`whatsapp-web-remote ${props.compact ? 'compact' : ''}`}>
      {inlineToolbar ? (
        <div className="whatsapp-web-toolbar">
          <div className="whatsapp-web-toolbar-main">
            <StatusTag value={status?.state ?? 'loading'} positive={['running']} negative={['stopped', 'failed']} />
            {modeSwitch}
          </div>
        </div>
      ) : props.toolbarTarget ? createPortal(modeSwitch, props.toolbarTarget) : null}
      {status?.lastError ? <Alert className="whatsapp-web-alert" type="error" showIcon message={status.lastError} /> : null}
      {streamError ? <Alert className="whatsapp-web-alert" type="warning" showIcon message={streamError} /> : null}
      <div
        ref={frameBoxRef}
        className={`whatsapp-web-frame-shell ${canSendInput ? 'interactive' : ''}`}
        tabIndex={0}
        onMouseDown={(event) => {
          if (!canSendInput) return;
          mouseDownRef.current = true;
          focusKeyboardBridge(keyboardBridgeRef.current);
          event.preventDefault();
          event.stopPropagation();
          void postMouse(viewerId, event, 'down');
        }}
        onMouseUp={(event) => {
          if (!canSendInput) return;
          mouseDownRef.current = false;
          event.preventDefault();
          event.stopPropagation();
          void postMouse(viewerId, event, 'up');
        }}
        onMouseMove={(event) => {
          if (!canSendInput || !mouseDownRef.current) return;
          event.preventDefault();
          event.stopPropagation();
          void postMouse(viewerId, event, 'move');
        }}
        onKeyDown={(event) => {
          if (!canSendInput) return;
          event.stopPropagation();
          focusKeyboardBridge(keyboardBridgeRef.current);
          if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            void insertRemoteText(viewerId, event.key);
            return;
          }
          if (!event.ctrlKey && !event.metaKey) {
            event.preventDefault();
          }
          void api('/api/v1/whatsapp-web/input', {
            method: 'POST',
            bodyJson: { viewerId, kind: 'key', type: 'down', key: event.key, code: event.code, modifiers: keyModifiers(event) }
          }).catch(() => undefined);
        }}
        onKeyUp={(event) => {
          if (!canSendInput) return;
          event.stopPropagation();
          if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
          if (!event.ctrlKey && !event.metaKey) {
            event.preventDefault();
          }
          void api('/api/v1/whatsapp-web/input', {
            method: 'POST',
            bodyJson: { viewerId, kind: 'key', type: 'up', key: event.key, code: event.code, modifiers: keyModifiers(event) }
          }).catch(() => undefined);
        }}
        onPaste={(event) => {
          if (!canSendInput) return;
          event.preventDefault();
          event.stopPropagation();
          const text = event.clipboardData.getData('text');
          clearKeyboardBridge(keyboardBridgeRef.current);
          if (text) {
            void insertRemoteText(viewerId, text);
          }
        }}
        onCopy={(event) => {
          if (!canSendInput) return;
          event.preventDefault();
          event.stopPropagation();
          void copyRemoteSelection(viewerId, message);
        }}
      >
        <textarea
          ref={keyboardBridgeRef}
          className="whatsapp-web-keyboard-bridge"
          aria-label="WhatsApp Web keyboard input"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          tabIndex={-1}
          onChange={(event) => clearKeyboardBridge(event.currentTarget)}
        />
        {frame ? (
          <img src={frame.dataUrl} alt="WhatsApp Web remote browser" className="whatsapp-web-frame" draggable={false} />
        ) : (
          <div className="whatsapp-web-frame-empty" role="status">
            {status?.state === 'stopped' || status?.state === 'failed' ? <MonitorOff size={28} /> : <Spin />}
            <span>{status?.state === 'stopped' ? 'WhatsApp Web is stopped' : status?.state === 'failed' ? 'WhatsApp Web failed to start' : status?.starting ? 'Starting WhatsApp Web' : 'Waiting for WhatsApp Web frame'}</span>
          </div>
        )}
        {canSendInput ? <span className="whatsapp-web-capture-chip"><MousePointer2 size={12} />Input captured</span> : null}
      </div>
    </div>
  );
}

function readMode(defaultMode: WhatsAppWebControlMode): WhatsAppWebControlMode {
  try {
    const raw = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (raw === 'view_only' || raw === 'interactive' || raw === 'locked') {
      return raw;
    }
  } catch {
    // Local storage may be unavailable.
  }
  return defaultMode;
}

function randomId(): string {
  return typeof window.crypto?.randomUUID === 'function'
    ? window.crypto.randomUUID()
    : Math.random().toString(36).slice(2);
}

function viewportSizeFromElement(element: HTMLElement | null): { width: number; height: number } | null {
  const rect = element?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  return {
    width: clamp(Math.round(rect.width), VIEWPORT_LIMITS.minWidth, VIEWPORT_LIMITS.maxWidth),
    height: clamp(Math.round(rect.height), VIEWPORT_LIMITS.minHeight, VIEWPORT_LIMITS.maxHeight)
  };
}

function viewportSizeChanged(
  previous: { width: number; height: number } | null,
  next: { width: number; height: number }
): boolean {
  return !previous ||
    Math.abs(previous.width - next.width) >= RESIZE_EPSILON_PX ||
    Math.abs(previous.height - next.height) >= RESIZE_EPSILON_PX;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

async function copyRemoteSelection(viewerId: string, message: MessageNotifier): Promise<void> {
  const result = await api<WhatsAppWebInputResponse>('/api/v1/whatsapp-web/input', {
    method: 'POST',
    bodyJson: { viewerId, kind: 'copySelection' }
  }).catch((error) => {
    message.error(errorMessage(error));
    return null;
  });
  if (!result?.accepted || !result.text) {
    return;
  }
  if (!navigator.clipboard?.writeText) {
    message.error('Browser clipboard write is unavailable.');
    return;
  }
  await navigator.clipboard.writeText(result.text).catch((error) => {
    message.error(errorMessage(error));
  });
}

function insertRemoteText(viewerId: string, text: string): Promise<unknown> {
  return api('/api/v1/whatsapp-web/input', {
    method: 'POST',
    bodyJson: { viewerId, kind: 'insertText', text }
  }).catch(() => undefined);
}

function postMouse(viewerId: string, event: MouseEvent<HTMLElement>, type: 'down' | 'up' | 'move'): Promise<unknown> | void {
  const point = imagePoint(event);
  if (!point) return;
  return api('/api/v1/whatsapp-web/input', {
    method: 'POST',
    bodyJson: {
      viewerId,
      kind: 'mouse',
      type,
      x: point.x,
      y: point.y,
      button: mouseButton(event.button),
      clickCount: type === 'move' ? 0 : clamp(event.detail || 1, 1, 3)
    }
  }).catch(() => undefined);
}

function postWheel(viewerId: string, element: HTMLElement, event: globalThis.WheelEvent): Promise<unknown> | void {
  const point = imagePointFromElement(element, event.clientX, event.clientY);
  if (!point) return;
  return api('/api/v1/whatsapp-web/input', {
    method: 'POST',
    bodyJson: { viewerId, kind: 'wheel', x: point.x, y: point.y, deltaX: event.deltaX, deltaY: event.deltaY }
  }).catch(() => undefined);
}

function imagePoint(event: MouseEvent<HTMLElement>): { x: number; y: number } | null {
  return imagePointFromElement(event.currentTarget, event.clientX, event.clientY);
}

function imagePointFromElement(element: HTMLElement, clientX: number, clientY: number): { x: number; y: number } | null {
  const image = element.querySelector('img.whatsapp-web-frame') as HTMLImageElement | null;
  if (!image) return null;
  const rect = image.getBoundingClientRect();
  const naturalWidth = image.naturalWidth || rect.width;
  const naturalHeight = image.naturalHeight || rect.height;
  return {
    x: Math.max(0, Math.min(naturalWidth, (clientX - rect.left) * (naturalWidth / rect.width))),
    y: Math.max(0, Math.min(naturalHeight, (clientY - rect.top) * (naturalHeight / rect.height)))
  };
}

function mouseButton(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

function keyModifiers(event: KeyboardEvent<HTMLElement>): number {
  return (event.altKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.metaKey ? 4 : 0) |
    (event.shiftKey ? 8 : 0);
}

function focusKeyboardBridge(element: HTMLTextAreaElement | null): void {
  element?.focus({ preventScroll: true });
}

function clearKeyboardBridge(element: HTMLTextAreaElement | null): void {
  if (element) {
    element.value = '';
  }
}
