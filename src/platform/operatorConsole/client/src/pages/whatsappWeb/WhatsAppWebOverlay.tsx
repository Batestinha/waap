import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Space, Tooltip } from 'antd';
import { MessageCircle, Minus, X } from 'lucide-react';
import { api, withQueryParams } from '../../api/client';
import type { RuntimeContextBot, RuntimeContextSelection, WhatsAppWebStatus } from '../../types';
import { RemoteWhatsAppWeb } from './RemoteWhatsAppWeb';

const OVERLAY_STORAGE_KEY = 'operator-console.whatsapp-web.overlay';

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
  width: 520,
  height: 620,
  minimized: false
};

export function WhatsAppWebOverlayProvider(props: { children: ReactNode; runtimeContext: RuntimeContextSelection }): ReactElement {
  const [status, setStatus] = useState<WhatsAppWebStatus | null>(null);
  const [open, setOpen] = useState(false);
  const selectedBot = selectedRuntimeBot(props.runtimeContext);
  const whatsAppSessionId = selectedBot?.whatsAppSessionId ?? '';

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

  return (
    <>
      {props.children}
      {status?.settings.overlayEnabled && selectedBot ? createPortal(
        <div className="whatsapp-web-overlay-root">
          <Tooltip title="WhatsApp Web">
            <Button
              className="whatsapp-web-overlay-button"
              type="primary"
              shape="circle"
              icon={<MessageCircle size={19} />}
              aria-label="Open WhatsApp Web overlay"
              onClick={() => setOpen(true)}
            />
          </Tooltip>
          {open ? (
            <WhatsAppWebFloatingWindow
              status={status}
              selectedBot={selectedBot}
              onClose={() => setOpen(false)}
              onStatus={setStatus}
            />
          ) : null}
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
  const [overlay, setOverlay] = useState<OverlayState>(() => readOverlayState());
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const windowRef = useRef<HTMLElement | null>(null);
  const style: CSSProperties = {
    left: overlay.x,
    top: overlay.y,
    width: overlay.width,
    height: overlay.minimized ? 48 : overlay.height
  };

  useEffect(() => {
    writeOverlayState(overlay);
  }, [overlay]);

  useEffect(() => {
    const element = windowRef.current;
    if (!element || overlay.minimized || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      if (width <= 0 || height <= 0) return;
      setOverlay((current) => current.minimized || (current.width === width && current.height === height)
        ? current
        : { ...current, width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [overlay.minimized]);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      setOverlay((current) => ({
        ...current,
        x: Math.max(8, drag.originX + event.clientX - drag.startX),
        y: Math.max(8, drag.originY + event.clientY - drag.startY)
      }));
    };
    const onPointerUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, []);

  return (
    <section ref={windowRef} className={`whatsapp-web-floating ${overlay.minimized ? 'minimized' : ''}`} style={style}>
      <div
        className="whatsapp-web-floating-titlebar"
        onPointerDown={(event) => {
          dragRef.current = {
            startX: event.clientX,
            startY: event.clientY,
            originX: overlay.x,
            originY: overlay.y
          };
        }}
      >
        <span>WhatsApp Web</span>
        <Space size={4}>
          <Button
            type="text"
            size="small"
            icon={<Minus size={14} />}
            aria-label={overlay.minimized ? 'Restore WhatsApp Web overlay' : 'Minimize WhatsApp Web overlay'}
            onClick={(event) => {
              event.stopPropagation();
              setOverlay((current) => ({ ...current, minimized: !current.minimized }));
            }}
          />
          <Button
            type="text"
            size="small"
            icon={<X size={14} />}
            aria-label="Close WhatsApp Web overlay"
            onClick={(event) => {
              event.stopPropagation();
              props.onClose();
            }}
          />
        </Space>
      </div>
      {!overlay.minimized ? (
        <div className="whatsapp-web-floating-body">
          <RemoteWhatsAppWeb
            surface="overlay"
            compact
            whatsAppSessionId={props.selectedBot.whatsAppSessionId}
            defaultMode={props.status.settings.defaultMode}
            onStatus={props.onStatus}
          />
        </div>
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
    if (!raw) return DEFAULT_OVERLAY;
    const parsed = JSON.parse(raw) as Partial<OverlayState>;
    return {
      x: numberOr(parsed.x, DEFAULT_OVERLAY.x),
      y: numberOr(parsed.y, DEFAULT_OVERLAY.y),
      width: numberOr(parsed.width, DEFAULT_OVERLAY.width),
      height: numberOr(parsed.height, DEFAULT_OVERLAY.height),
      minimized: parsed.minimized === true
    };
  } catch {
    return DEFAULT_OVERLAY;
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
