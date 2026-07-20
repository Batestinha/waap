import type { KeyboardEvent, MouseEvent, ReactElement, WheelEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Empty, Segmented, Space, Tooltip, Typography } from 'antd';
import { Eye, KeyRound, Lock, MousePointer2, Play, QrCode, RefreshCw, Square } from 'lucide-react';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { StatusTag } from '../../components/StatusTag';
import type { WhatsAppWebControlMode, WhatsAppWebFrame, WhatsAppWebStatus, WhatsAppWebSurface } from '../../types';

const MODE_STORAGE_KEY = 'operator-console.whatsapp-web.mode';

export function RemoteWhatsAppWeb(props: {
  surface: WhatsAppWebSurface;
  compact?: boolean | undefined;
  autostart: boolean;
  defaultMode: WhatsAppWebControlMode;
  onStatus?: (status: WhatsAppWebStatus) => void;
}): ReactElement {
  const { message } = App.useApp();
  const viewerId = useMemo(() => `wa-web-${props.surface}-${randomId()}`, [props.surface]);
  const frameBoxRef = useRef<HTMLDivElement | null>(null);
  const mouseDownRef = useRef(false);
  const [status, setStatus] = useState<WhatsAppWebStatus | null>(null);
  const [frame, setFrame] = useState<WhatsAppWebFrame | null>(null);
  const [streamError, setStreamError] = useState('');
  const [mode, setModeState] = useState<WhatsAppWebControlMode>(() => readMode(props.defaultMode));
  const controlledHere = status?.controllerViewerId === viewerId;
  const canSendInput = mode === 'interactive' && controlledHere && status?.running === true;

  const updateStatus = useCallback((next: WhatsAppWebStatus) => {
    setStatus(next);
    props.onStatus?.(next);
  }, [props.onStatus]);

  useEffect(() => {
    const rect = frameBoxRef.current?.getBoundingClientRect();
    const source = new EventSource(withQueryParams('/api/v1/whatsapp-web/stream', {
      viewerId,
      surface: props.surface,
      autostart: props.autostart,
      width: rect ? Math.round(rect.width) : undefined,
      height: rect ? Math.round(rect.height) : undefined
    }));
    source.addEventListener('status', (event) => updateStatus(JSON.parse((event as MessageEvent).data) as WhatsAppWebStatus));
    source.addEventListener('frame', (event) => {
      setFrame(JSON.parse((event as MessageEvent).data) as WhatsAppWebFrame);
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
        bodyJson: { viewerId, surface: props.surface, mode: 'view_only' }
      }).catch(() => undefined);
    };
  }, [props.autostart, props.surface, updateStatus, viewerId]);

  useEffect(() => {
    if (mode === 'interactive') {
      void api<WhatsAppWebStatus>('/api/v1/whatsapp-web/control', {
        method: 'POST',
        bodyJson: { viewerId, surface: props.surface, mode }
      }).then(updateStatus).catch((error) => {
        setMode('view_only');
        message.error(errorMessage(error));
      });
      return;
    }
    void api<WhatsAppWebStatus>('/api/v1/whatsapp-web/control', {
      method: 'POST',
      bodyJson: { viewerId, surface: props.surface, mode }
    }).then(updateStatus).catch(() => undefined);
  }, [message, mode, props.surface, updateStatus, viewerId]);

  const setMode = (nextMode: WhatsAppWebControlMode) => {
    setModeState(nextMode);
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, nextMode);
    } catch {
      // Local storage may be unavailable.
    }
  };

  const run = async (path: string, success: string) => {
    try {
      updateStatus(await api<WhatsAppWebStatus>(path, { method: 'POST' }));
      message.success(success);
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const openLinkPath = async (nextMode: WhatsAppWebControlMode, success: string) => {
    setMode(nextMode);
    try {
      updateStatus(await api<WhatsAppWebStatus>('/api/v1/whatsapp-web/control', {
        method: 'POST',
        bodyJson: { viewerId, surface: props.surface, mode: nextMode }
      }));
      updateStatus(await api<WhatsAppWebStatus>('/api/v1/whatsapp-web/start', { method: 'POST' }));
      frameBoxRef.current?.focus();
      message.success(success);
    } catch (error) {
      if (nextMode === 'interactive') {
        setMode('view_only');
      }
      message.error(errorMessage(error));
    }
  };

  return (
    <Space direction="vertical" size="middle" className={`whatsapp-web-remote ${props.compact ? 'compact' : ''}`}>
      <div className="whatsapp-web-toolbar">
        <div className="whatsapp-web-toolbar-main">
          <StatusTag value={status?.state ?? 'loading'} positive={['running']} negative={['stopped', 'failed']} />
          <Segmented
            className="whatsapp-web-mode-switch"
            size="small"
            value={mode}
            onChange={(value) => setMode(value as WhatsAppWebControlMode)}
            options={[
              { value: 'view_only', icon: <Eye size={14} />, label: props.compact ? '' : 'View' },
              { value: 'interactive', icon: <MousePointer2 size={14} />, label: props.compact ? '' : 'Interact' },
              { value: 'locked', icon: <Lock size={14} />, label: props.compact ? '' : 'Locked' }
            ]}
          />
          {mode === 'interactive' && status?.controllerViewerId && !controlledHere ? (
            <Typography.Text type="secondary">Controlled by {status.interactiveSurface ?? 'another surface'}</Typography.Text>
          ) : null}
          {canSendInput ? <Typography.Text type="success">Input captured</Typography.Text> : null}
        </div>
        <div className="whatsapp-web-toolbar-actions" role="group" aria-label="WhatsApp Web session actions">
          <Tooltip title="Start WhatsApp Web">
            <Button aria-label="Start WhatsApp Web" size="small" icon={<Play size={14} />} disabled={Boolean(status?.running || status?.starting)} onClick={() => void run('/api/v1/whatsapp-web/start', 'WhatsApp Web started.')} />
          </Tooltip>
          <Tooltip title="Reload WhatsApp Web">
            <Button aria-label="Reload WhatsApp Web" size="small" icon={<RefreshCw size={14} />} disabled={!status?.running && !status?.starting} onClick={() => void run('/api/v1/whatsapp-web/reload', 'WhatsApp Web reloaded.')} />
          </Tooltip>
          <Tooltip title="Stop WhatsApp Web">
            <Button aria-label="Stop WhatsApp Web" size="small" icon={<Square size={14} />} disabled={!status?.running && !status?.starting} onClick={() => void run('/api/v1/whatsapp-web/stop', 'WhatsApp Web stopped.')} />
          </Tooltip>
        </div>
      </div>
      {!props.compact ? (
        <div className="whatsapp-web-link-actions" role="group" aria-label="WhatsApp Web connection methods">
          <Button
            type="primary"
            icon={<QrCode size={15} />}
            loading={Boolean(status?.starting)}
            onClick={() => void openLinkPath('view_only', 'WhatsApp Web QR path opened.')}
          >
            Scan QR
          </Button>
          <Button
            icon={<KeyRound size={15} />}
            loading={Boolean(status?.starting)}
            onClick={() => void openLinkPath('interactive', 'WhatsApp Web code pairing path opened.')}
          >
            Pair with code
          </Button>
        </div>
      ) : null}
      {status?.lastError ? <Alert type="error" showIcon message={status.lastError} /> : null}
      {streamError ? <Alert type="warning" showIcon message={streamError} /> : null}
      <div
        ref={frameBoxRef}
        className={`whatsapp-web-frame-shell ${canSendInput ? 'interactive' : ''}`}
        tabIndex={0}
        onMouseDown={(event) => {
          if (!canSendInput) return;
          mouseDownRef.current = true;
          frameBoxRef.current?.focus();
          event.preventDefault();
          void postMouse(viewerId, event, 'down');
        }}
        onMouseUp={(event) => {
          if (!canSendInput) return;
          mouseDownRef.current = false;
          event.preventDefault();
          void postMouse(viewerId, event, 'up');
        }}
        onMouseMove={(event) => {
          if (!canSendInput || !mouseDownRef.current) return;
          event.preventDefault();
          void postMouse(viewerId, event, 'move');
        }}
        onWheel={(event) => {
          if (!canSendInput) return;
          event.preventDefault();
          const point = imagePoint(event);
          if (!point) return;
          void api('/api/v1/whatsapp-web/input', {
            method: 'POST',
            bodyJson: { viewerId, kind: 'wheel', x: point.x, y: point.y, deltaX: event.deltaX, deltaY: event.deltaY }
          }).catch(() => undefined);
        }}
        onKeyDown={(event) => {
          if (!canSendInput) return;
          event.preventDefault();
          if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            void api('/api/v1/whatsapp-web/input', {
              method: 'POST',
              bodyJson: { viewerId, kind: 'insertText', text: event.key }
            }).catch(() => undefined);
            return;
          }
          void api('/api/v1/whatsapp-web/input', {
            method: 'POST',
            bodyJson: { viewerId, kind: 'key', type: 'down', key: event.key, code: event.code, modifiers: keyModifiers(event) }
          }).catch(() => undefined);
        }}
        onKeyUp={(event) => {
          if (!canSendInput || event.key.length === 1) return;
          event.preventDefault();
          void api('/api/v1/whatsapp-web/input', {
            method: 'POST',
            bodyJson: { viewerId, kind: 'key', type: 'up', key: event.key, code: event.code, modifiers: keyModifiers(event) }
          }).catch(() => undefined);
        }}
        onPaste={(event) => {
          if (!canSendInput) return;
          const text = event.clipboardData.getData('text');
          if (!text) return;
          event.preventDefault();
          void api('/api/v1/whatsapp-web/input', {
            method: 'POST',
            bodyJson: { viewerId, kind: 'insertText', text }
          }).catch(() => undefined);
        }}
      >
        {frame ? (
          <img src={frame.dataUrl} alt="WhatsApp Web remote browser" className="whatsapp-web-frame" draggable={false} />
        ) : (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={status?.starting ? 'Starting WhatsApp Web' : 'No WhatsApp Web frame'} />
        )}
      </div>
    </Space>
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
      clickCount: type === 'move' ? 0 : 1
    }
  }).catch(() => undefined);
}

function imagePoint(event: MouseEvent<HTMLElement> | WheelEvent<HTMLElement>): { x: number; y: number } | null {
  const image = event.currentTarget.querySelector('img.whatsapp-web-frame') as HTMLImageElement | null;
  if (!image) return null;
  const rect = image.getBoundingClientRect();
  const naturalWidth = image.naturalWidth || rect.width;
  const naturalHeight = image.naturalHeight || rect.height;
  return {
    x: Math.max(0, Math.min(naturalWidth, (event.clientX - rect.left) * (naturalWidth / rect.width))),
    y: Math.max(0, Math.min(naturalHeight, (event.clientY - rect.top) * (naturalHeight / rect.height)))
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
