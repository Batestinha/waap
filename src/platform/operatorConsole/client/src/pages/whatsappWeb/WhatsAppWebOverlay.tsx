import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { App, Button, Form, Popconfirm, Popover, Select, Space, Switch, Tooltip, Typography } from 'antd';
import { Minus, MoveDiagonal2, Settings, Trash2, X } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { api, errorMessage, withQueryParams } from '../../api/client';
import type { RuntimeContextBot, RuntimeContextSelection, WhatsAppWebSettings, WhatsAppWebStatus } from '../../types';
import { RemoteWhatsAppWeb } from './RemoteWhatsAppWeb';

const OVERLAY_STORAGE_KEY = 'operator-console.whatsapp-web.overlay';
const OVERLAY_MIN_WIDTH = 520;
const OVERLAY_MIN_HEIGHT = 480;
const OVERLAY_MARGIN = 8;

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
  width: 860,
  height: 720,
  minimized: false
};

export function WhatsAppWebOverlayProvider(props: { children: ReactNode; runtimeContext: RuntimeContextSelection }): ReactElement {
  const [status, setStatus] = useState<WhatsAppWebStatus | null>(null);
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const selectedBot = selectedRuntimeBot(props.runtimeContext);
  const whatsAppSessionId = selectedBot?.whatsAppSessionId ?? '';
  const onWhatsAppWebPage = location.pathname.replace(/\/+$/, '') === '/whatsapp/web';
  const launcherVisible = Boolean(status && selectedBot && (status.settings.overlayEnabled || onWhatsAppWebPage || open));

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
      {launcherVisible && status && selectedBot ? createPortal(
        <div className="whatsapp-web-overlay-root">
          <div className="whatsapp-web-overlay-launcher">
            <Tooltip title="Open WhatsApp Web floating window">
              <Button
                className="whatsapp-web-overlay-button"
                type="primary"
                aria-label="Open WhatsApp Web overlay"
                onClick={() => setOpen(true)}
              >
                WhatsApp Web
              </Button>
            </Tooltip>
            <Popover
              trigger="click"
              placement="topRight"
              overlayClassName="whatsapp-web-settings-popover"
              content={(
                <WhatsAppWebLauncherSettings
                  status={status}
                  selectedBot={selectedBot}
                  onStatus={setStatus}
                  onOpenOverlay={() => setOpen(true)}
                />
              )}
            >
              <Button
                className="whatsapp-web-overlay-settings-button"
                type="primary"
                icon={<Settings size={16} />}
                aria-label="WhatsApp Web settings"
              />
            </Popover>
          </div>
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

function WhatsAppWebLauncherSettings(props: {
  status: WhatsAppWebStatus;
  selectedBot: RuntimeContextBot;
  onStatus: (status: WhatsAppWebStatus) => void;
  onOpenOverlay: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<WhatsAppWebSettings>();

  useEffect(() => {
    form.setFieldsValue(props.status.settings);
  }, [form, props.status.settings]);

  const save = async (_changed: Partial<WhatsAppWebSettings>, values: WhatsAppWebSettings) => {
    try {
      const result = await api<{ settings: WhatsAppWebSettings; status: WhatsAppWebStatus }>('/api/v1/whatsapp-web/settings', {
        method: 'PATCH',
        bodyJson: values
      });
      props.onStatus(result.status);
      message.success('WhatsApp Web settings saved.');
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const clearProfile = async () => {
    try {
      const result = await api<{ cleared: true; status: WhatsAppWebStatus }>('/api/v1/whatsapp-web/profile', {
        method: 'DELETE',
        bodyJson: { whatsAppSessionId: props.selectedBot.whatsAppSessionId, confirm: true }
      });
      props.onStatus(result.status);
      message.success('WhatsApp Web profile cleared.');
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <div className="whatsapp-web-launcher-settings">
      <Space direction="vertical" size="middle" className="full-width">
        <Space className="whatsapp-web-launcher-settings-header">
          <Typography.Text strong>WhatsApp Web</Typography.Text>
          <Typography.Text type="secondary">{props.selectedBot.label}</Typography.Text>
        </Space>
        <Button type="primary" className="whatsapp-web-launcher-open" onClick={props.onOpenOverlay}>
          Open floating window
        </Button>
        <Form
          form={form}
          layout="vertical"
          initialValues={props.status.settings}
          onValuesChange={save}
        >
          <Form.Item name="overlayEnabled" label="Enable floating overlay" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="defaultMode" label="Default control mode">
            <Select
              options={[
                { value: 'view_only', label: 'View only' },
                { value: 'interactive', label: 'Interactive' },
                { value: 'locked', label: 'Locked' }
              ]}
            />
          </Form.Item>
        </Form>
        <Space wrap>
          <Button onClick={() => {
            window.localStorage.removeItem(OVERLAY_STORAGE_KEY);
            message.success('Overlay position reset.');
          }}>
            Reset overlay position
          </Button>
          <Popconfirm
            title="Clear WhatsApp Web profile?"
            description="This removes the browser profile for the selected WhatsApp account and requires logging in again."
            okText="Clear profile"
            okButtonProps={{ danger: true }}
            onConfirm={() => void clearProfile()}
          >
            <Button danger icon={<Trash2 size={15} />}>Clear browser profile</Button>
          </Popconfirm>
        </Space>
      </Space>
    </div>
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
  const resizeRef = useRef<{ startX: number; startY: number; originWidth: number; originHeight: number } | null>(null);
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
    const onPointerMove = (event: PointerEvent) => {
      const resize = resizeRef.current;
      if (resize) {
        setOverlay((current) => normalizeOverlayState({
          ...current,
          width: resize.originWidth + event.clientX - resize.startX,
          height: resize.originHeight + event.clientY - resize.startY
        }));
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
              originWidth: overlay.width,
              originHeight: overlay.height
            };
          }}
        >
          <MoveDiagonal2 size={14} />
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
  const maxWidth = typeof window === 'undefined'
    ? DEFAULT_OVERLAY.width
    : Math.max(OVERLAY_MIN_WIDTH, window.innerWidth - (OVERLAY_MARGIN * 2));
  const maxHeight = typeof window === 'undefined'
    ? DEFAULT_OVERLAY.height
    : Math.max(OVERLAY_MIN_HEIGHT, window.innerHeight - (OVERLAY_MARGIN * 2));
  const width = clamp(Math.round(state.width), OVERLAY_MIN_WIDTH, maxWidth);
  const height = clamp(Math.round(state.height), OVERLAY_MIN_HEIGHT, maxHeight);
  const renderedHeight = state.minimized ? 48 : height;
  const maxX = typeof window === 'undefined' ? state.x : Math.max(OVERLAY_MARGIN, window.innerWidth - width - OVERLAY_MARGIN);
  const maxY = typeof window === 'undefined' ? state.y : Math.max(OVERLAY_MARGIN, window.innerHeight - renderedHeight - OVERLAY_MARGIN);
  return {
    x: clamp(Math.round(state.x), OVERLAY_MARGIN, maxX),
    y: clamp(Math.round(state.y), OVERLAY_MARGIN, maxY),
    width,
    height,
    minimized: state.minimized
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
