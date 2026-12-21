import {
  useFeedback, Alert, Button, ActionMenu, DialogPanel, Segmented, LoadingIndicator, Tooltip, BodyText, BodyParagraph,
  TextArea,
} from "#ui";
import type { KeyboardEvent, MouseEvent, ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { ArrowLeft, Keyboard, Eye, Lock, MonitorOff, MousePointer2, TriangleAlert } from "../../components/ActionSymbols";
import { ChevronDown, Menu } from "#ui/icons";
import { setViewerCredential, viewerApi, viewerInput } from './viewerConnection';
import { errorMessage, withQueryParams } from '../../api/client';
import { remotePoint } from './remoteInput';
import { RemoteTouch } from './remoteTouch';
import { RemoteCommands } from './remoteCommands';
import { formatWhatsAppPaste, pasteCommands, webLink } from './clipboardFormatting';
import { WhatsAppWebTools, dropViewerFiles } from './WhatsAppWebTools';
import { WhatsAppWebMedia } from './WhatsAppWebMedia';
import { WhatsAppWebFileTransfer } from './WhatsAppWebFileTransfer';
import { useWhatsAppWebBack } from './WhatsAppWebBackNavigation';
import { StatusTag } from '../../components/StatusTag';
import type { NativeUiPlace, WhatsAppWebControlMode, WhatsAppWebFrame, WhatsAppWebStatus, WhatsAppWebSurface } from '../../types';
import { NativeUiPlacePicker } from './NativeUiPlacePicker';
import { typedCharacter } from './remoteKeys';

const MODE_STORAGE_KEY = 'operator-console.whatsapp-web.mode';
const STREAM_IDLE_MS = 35_000;
const RESIZE_EPSILON_PX = 1;
const VIEWPORT_LIMITS = {
  minWidth: 240,
  maxWidth: 3840,
  minHeight: 160,
  maxHeight: 2160
};

interface WhatsAppWebInputResponse {
  accepted: boolean;
  text?: string | undefined;
}

interface MessageNotifier {
  error: (content: string) => void;
}

export type NativeChatPanel = 'chat' | 'info' | 'search' | 'media' | 'starred' | 'privacy' | 'security' | 'report' | 'lock';

export function WhatsAppRemoteViewer(props: {
  handoff?: { chatId: string; panel: NativeChatPanel } | undefined;
  surface: WhatsAppWebSurface;
  runtimeBindingId?: string | undefined;
  compact?: boolean | undefined;
  whatsAppSessionId: string;
  defaultMode: WhatsAppWebControlMode;
  onStatus?: (status: WhatsAppWebStatus) => void;
  /** Floating window title bar: the mode switch renders there instead of above the frame. */
  toolbarTarget?: HTMLElement | null | undefined;
  /** Minimized: stay connected (keeps the window open) but skip rendering frames. */
  paused?: boolean | undefined;
  /** Where the window opens first: Primary, Web, or `auto` for the recommended place. */
  display?: 'auto' | NativeUiPlace | undefined;
  layout?: 'auto' | 'phone' | 'desktop' | undefined;
}): ReactElement {
  const { toast } = useFeedback();
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [streamAttempt, setStreamAttempt] = useState(0);
  const viewerId = useMemo(() => `wa-web-${props.surface}-${props.whatsAppSessionId}-${randomId()}`,
    [props.surface, props.whatsAppSessionId, streamAttempt]);
  // Reopen the last confirmed place after a lost connection.
  const requestedDisplay = useRef<'auto' | NativeUiPlace>(props.display ?? 'auto');
  const liveViewerId = useRef(viewerId);
  liveViewerId.current = viewerId;
  const lastAutomaticReconnect = useRef<number | null>(null);
  const frameBoxRef = useRef<HTMLDivElement | null>(null);
  const keyboardBridgeRef = useRef<HTMLTextAreaElement | null>(null);
  const displayStopped = useRef(false);
  const compositionRef = useRef(false);
  const ignoreMouseUntilRef = useRef(0);
  const buttonDownRef = useRef(false);
  const suppressDownUntilRef = useRef(0);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const touchRef = useRef<{ id: number; started: number; startX: number; startY: number; timer: number } | null>(null);
  const touchInput = useMemo(() => new RemoteTouch(event => viewerInput(viewerId, { ...event })), [viewerId]);
  const commands = useMemo(() => new RemoteCommands(body => viewerInput(viewerId, body), () => {
    // A failed or backed-up pointer stays in Interact. Dropping to View only
    // makes every later click do nothing until the operator notices the banner.
  }), [viewerId]);
  const sendInput = (body: Record<string, unknown>) => commands.enqueue([body]);
  const pressKey = (key: string) => commands.enqueue([
    { kind: 'key', type: 'down', key, code: key },
    { kind: 'key', type: 'up', key, code: key }
  ]);
  const lastResizeRef = useRef<{ width: number; height: number; layout?: string; visible?: boolean } | null>(null);
  const layoutRef = useRef(props.layout ?? 'auto');
  layoutRef.current = props.layout ?? 'auto';
  const scheduleResizeRef = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<WhatsAppWebStatus | null>(null);
  const [frame, setFrame] = useState<WhatsAppWebFrame | null>(null);
  const [previewReady, setPreviewReady] = useState(false);
  const pausedRef = useRef(Boolean(props.paused));
  pausedRef.current = Boolean(props.paused);
  const [tabVisible, setTabVisible] = useState(() => !document.hidden);
  const [visibilityReady, setVisibilityReady] = useState(false);
  const viewerVisible = !props.paused && tabVisible;
  const viewerVisibleRef = useRef(viewerVisible);
  viewerVisibleRef.current = viewerVisible;
  const pendingFrameRef = useRef<WhatsAppWebFrame | null>(null);
  const [streamError, setStreamError] = useState('');
  const [streamDisconnected, setStreamDisconnected] = useState(false);
  const [mode, setModeState] = useState<WhatsAppWebControlMode>(() => readMode(props.defaultMode));
  const workspaceEvents = useMemo(() => new EventTarget(), [viewerId]);
  const [connection, setConnection] = useState('');
  const linkedMedia = Boolean(status?.mediaAvailable);
  const capabilities = status?.viewerCapabilities ?? {
    openPhoneChat: false, openChatPanel: false, display: linkedMedia, sound: linkedMedia, microphone: linkedMedia, imageClipboard: linkedMedia, fileDrop: linkedMedia
  };
  const displayReady = status?.running === true && status.starting !== true && (previewReady ||
    (status.display === 'web' && status.identityStatus === 'matched') || status.deviceState === 'shown');
  const controlledHere = status?.controllerViewerId === viewerId;
  const canSendInput = Boolean(connection) && viewerVisible && visibilityReady && mode === 'interactive' &&
    controlledHere && status?.running === true &&
    (status.display !== 'primary-device' || status.deviceState === undefined || status.deviceState === 'shown');
  const canCopyRef = useRef(false);
  canCopyRef.current = canSendInput;
  const [blockedLink, setBlockedLink] = useState('');
  useEffect(() => { if (!canSendInput || !connection) setBlockedLink(''); }, [canSendInput, connection, status?.display]);
  const [copyText, setCopyText] = useState('');
  useEffect(() => { if (!canSendInput) setCopyText(''); }, [canSendInput]);

  const backAvailable = status?.backAvailable ?? status?.chatOpen ?? false;
  useWhatsAppWebBack(viewerId, canSendInput && status?.compactLayout === 'active' && backAvailable, () => sendInput({ kind: 'compactBack' }));

  useEffect(() => {
    const changed = () => setTabVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);

  const activeDisplay = useRef<WhatsAppWebStatus['display']>(undefined);
  const updateStatus = useCallback((next: WhatsAppWebStatus) => {
    if (liveViewerId.current !== viewerId) return;
    setStatus(next);
    const deviceChanging = next.display === 'primary-device' && next.deviceState !== undefined && next.deviceState !== 'shown';
    if (deviceChanging || next.state === 'failed' || next.state === 'stopped' ||
        (activeDisplay.current !== undefined && next.display !== activeDisplay.current)) {
      pendingFrameRef.current = null;
      setFrame(null);
      setPreviewReady(false);
    }
    activeDisplay.current = next.display;
    if (next.display) requestedDisplay.current = next.display;
    props.onStatus?.(next);
  }, [props.onStatus, viewerId]);

  useEffect(() => {
    requestedDisplay.current = props.display ?? 'auto';
    lastAutomaticReconnect.current = null;
    activeDisplay.current = undefined;
    pendingFrameRef.current = null;
    setStatus(null);
    setFrame(null);
    setPreviewReady(false);
    setStreamError('');
    setStreamDisconnected(false);
    lastResizeRef.current = null;
  }, [props.display, props.whatsAppSessionId]);

  const reconnect = () => {
    setFrame(null);
    pendingFrameRef.current = null;
    setPreviewReady(false);
    setStreamError('');
    setStreamDisconnected(false);
    setStreamAttempt(attempt => attempt + 1);
  };

  useEffect(() => {
    const initialSize = viewportSizeFromElement(frameBoxRef.current);
    lastResizeRef.current = initialSize;
    const openingDisplay = requestedDisplay.current;
    const openingVisible = viewerVisibleRef.current;
    const source = new EventSource(withQueryParams('/api/v1/whatsapp-web/stream', {
      viewerId,
      whatsAppSessionId: props.whatsAppSessionId,
      surface: props.surface,
      display: openingDisplay,
      layout: props.layout ?? 'auto',
      visible: openingVisible,
      width: initialSize?.width,
      height: initialSize?.height
    }));
    let active = true;
    let heardAt = performance.now();
    let recovering: number | undefined;
    const heard = () => { heardAt = performance.now(); };
    const disconnected = () => {
      setStreamDisconnected(true);
      setStreamError('WhatsApp Remote disconnected.');
      setViewerCredential(viewerId);
      setConnection('');
      setVisibilityReady(false);
    };
    const recover = () => {
      if (!active || pausedRef.current || document.hidden || recovering !== undefined) return;
      const now = performance.now();
      if (lastAutomaticReconnect.current !== null && now - lastAutomaticReconnect.current < 60_000) return;
      lastAutomaticReconnect.current = now;
      source.close();
      recovering = window.setTimeout(reconnect, 1_000);
    };
    source.addEventListener('heartbeat', heard);
    const watchdog = window.setInterval(() => {
      if (pausedRef.current || document.hidden || performance.now() - heardAt < STREAM_IDLE_MS) return;
      disconnected();
      recover();
    }, 5_000);
    source.addEventListener('display', event => {
      workspaceEvents.dispatchEvent(new CustomEvent('display', { detail: JSON.parse((event as MessageEvent).data) }));
    });
    source.addEventListener('integration', event => {
      const data = JSON.parse((event as MessageEvent).data) as { kind?: string; url?: string };
      if (!canCopyRef.current || data.kind !== 'external' || typeof data.url !== 'string') return;
      const url = webLink(data.url);
      if (!url) return;
      const tab = window.open('about:blank', '_blank');
      if (!tab) { setBlockedLink(url); return; }
      tab.opener = null;
      tab.location.replace(url);
      setBlockedLink('');
    });
    source.addEventListener('connection', event => {
      const { credential } = JSON.parse((event as MessageEvent).data);
      if (typeof credential !== 'string') return;
      heard();
      setViewerCredential(viewerId, credential);
      setConnection(credential);
      setVisibilityReady(openingVisible && viewerVisibleRef.current);
      setStreamDisconnected(false);
      setStreamError('');
      lastResizeRef.current = null;
      scheduleResizeRef.current?.();
    });
    source.addEventListener('status', (event) => {
      heard();
      updateStatus(JSON.parse((event as MessageEvent).data) as WhatsAppWebStatus);
    });
    source.addEventListener('clipboard', (event) => {
      const copy = JSON.parse((event as MessageEvent).data) as { text: string; at: number };
      if (!canCopyRef.current || typeof copy.text !== 'string' || copy.text.length > 65536 || Date.now() - copy.at > 5000) return;
      if (!navigator.clipboard?.writeText) { setCopyText(copy.text); return; }
      void navigator.clipboard.writeText(copy.text).catch(() => { if (canCopyRef.current) setCopyText(copy.text); });
    });
    source.addEventListener('frame', (event) => {
      heard();
      const next = JSON.parse((event as MessageEvent).data) as WhatsAppWebFrame;
      if (pausedRef.current) {
        pendingFrameRef.current = next;
        return;
      }
      setFrame(next);
      setStreamError('');
    });
    // The console's own report on this stream (`event: error`, e.g. a window that failed to open): the stream stays up.
    source.addEventListener('error', (event) => {
      if (event instanceof MessageEvent) setStreamError(streamErrorText(event.data));
    });
    source.onerror = (event) => {
      // EventSource calls onerror for those reports too: only a lost connection drops the viewer's credential
      // (12-07: after Primary failed to open, Web and Interact answered "Reconnect this WhatsApp viewer.").
      if (event instanceof MessageEvent) return;
      disconnected();
      if (source.readyState === EventSource.CLOSED || requestedDisplay.current !== openingDisplay) recover();
    };
    return () => {
      active = false;
      window.clearInterval(watchdog);
      window.clearTimeout(recovering);
      source.close();
      setViewerCredential(viewerId);
      setConnection('');
    };
  }, [props.surface, props.whatsAppSessionId, updateStatus, viewerId, workspaceEvents]);

  useEffect(() => {
    const element = frameBoxRef.current;
    if (!connection || !element) {
      return;
    }
    let animationFrame = 0;
    let retry: number | undefined;
    let retriedVisibility: boolean | undefined;
    let acknowledgedVisibility: boolean | undefined;
    let disposed = false;
    let inFlight = false;
    let latestSize = lastResizeRef.current;
    let pending: { width: number; height: number; layout: string; visible: boolean } | null = null;
    const flush = () => {
      if (disposed || inFlight || !pending) return;
      const size = pending;
      pending = null;
      inFlight = true;
      lastResizeRef.current = size;
      void viewerInput<{ accepted: boolean }>(viewerId, { kind: 'resize', ...size }).then(({ accepted }) => {
        if (!accepted) throw new Error('The viewer resize was refused.');
        retriedVisibility = undefined;
        acknowledgedVisibility = size.visible;
        if (!disposed && acknowledgedVisibility === viewerVisibleRef.current) setVisibilityReady(acknowledgedVisibility);
      }).catch(() => {
        if (disposed || lastResizeRef.current !== size) return;
        lastResizeRef.current = null;
        if (size.visible === viewerVisibleRef.current && retriedVisibility !== size.visible) {
          retriedVisibility = size.visible;
          retry = window.setTimeout(sendResize, 750);
        }
      }).finally(() => { inFlight = false; flush(); });
    };
    const sendResize = () => {
      window.clearTimeout(retry);
      animationFrame = 0;
      latestSize = viewportSizeFromElement(element) ?? latestSize;
      if (!latestSize) return;
      const visible = viewerVisibleRef.current;
      if (lastResizeRef.current?.layout === layoutRef.current && lastResizeRef.current?.visible === visible && !viewportSizeChanged(lastResizeRef.current, latestSize)) {
        pending = null;
        if (!inFlight && acknowledgedVisibility === visible) setVisibilityReady(visible);
        return;
      }
      pending = { ...latestSize, layout: layoutRef.current, visible };
      flush();
    };
    const scheduleResize = () => {
      if (animationFrame) {
        window.cancelAnimationFrame(animationFrame);
      }
      animationFrame = window.requestAnimationFrame(sendResize);
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleResize);
    scheduleResizeRef.current = () => {
      if (animationFrame) window.cancelAnimationFrame(animationFrame);
      sendResize();
    };
    observer?.observe(element);
    window.addEventListener('resize', scheduleResize);
    scheduleResize();
    return () => {
      disposed = true;
      pending = null;
      window.clearTimeout(retry);
      scheduleResizeRef.current = null;
      if (animationFrame) {
        window.cancelAnimationFrame(animationFrame);
      }
      observer?.disconnect();
      window.removeEventListener('resize', scheduleResize);
    };
  }, [viewerId, connection]);

  useEffect(() => {
    // Control and media both require the server to acknowledge a foreground viewer.
    setVisibilityReady(false);
    scheduleResizeRef.current?.();
  }, [viewerVisible]);
  useEffect(() => { scheduleResizeRef.current?.(); }, [props.layout]);

  useEffect(() => {
    if (!connection) return;
    if (mode === 'interactive' && viewerVisible) {
      if (!visibilityReady) return;
      let active = true;
      // The stream reports the grant. An earlier control reply can still describe a waiting viewer
      // after the stream has attached and delivered its first picture.
      void viewerApi(viewerId, '/api/v1/whatsapp-web/control', {
        method: 'POST',
        bodyJson: { viewerId, whatsAppSessionId: props.whatsAppSessionId, surface: props.surface, mode }
      }).catch((error) => {
        if (!active) return;
        setMode('view_only');
        toast.error(errorMessage(error));
      });
      return () => { active = false; };
    }
    void viewerApi(viewerId, '/api/v1/whatsapp-web/control', {
      method: 'POST',
      bodyJson: { viewerId, whatsAppSessionId: props.whatsAppSessionId, surface: props.surface, mode: viewerVisible ? mode : 'view_only' }
    }).catch(() => undefined);
  }, [connection, toast, mode, viewerVisible, visibilityReady, props.surface, props.whatsAppSessionId, viewerId]);

  useEffect(() => {
    pausedRef.current = Boolean(props.paused);
    if (!props.paused && pendingFrameRef.current) {
      setFrame(pendingFrameRef.current);
      setStreamError('');
      pendingFrameRef.current = null;
    }
  }, [props.paused]);

  useEffect(() => {
    if (canSendInput && !window.matchMedia?.('(pointer: coarse)').matches) {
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

  useEffect(() => {
    if (!canSendInput) {
      buttonDownRef.current = false;
      commands.pause();
      return;
    }
    commands.resume();
    const releaseOutside = (event: globalThis.MouseEvent) => {
      if (!buttonDownRef.current) return;
      const shell = frameBoxRef.current;
      if (shell && event.target instanceof Node && shell.contains(event.target)) return;
      buttonDownRef.current = false;
      const point = lastPointRef.current;
      if (!point) return;
      commands.enqueue([{ kind: 'mouse', type: 'up', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 }]);
    };
    window.addEventListener('mouseup', releaseOutside);
    const cancel = () => {
      if (touchRef.current) window.clearTimeout(touchRef.current.timer);
      touchRef.current = null;
      touchInput.cancel();
    };
    const onVisibility = () => { if (document.hidden) cancel(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', cancel);
    return () => {
      commands.pause();
      cancel();
      window.removeEventListener('mouseup', releaseOutside);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', cancel);
    };
  }, [canSendInput, touchInput, commands]);

  const setMode = (nextMode: WhatsAppWebControlMode) => {
    setModeState(nextMode);
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, nextMode);
    } catch {
      // Local storage may be unavailable.
    }
  };

  const controlledElsewhere = mode === 'interactive' && Boolean(status?.controllerViewerId) && !controlledHere;
  // The primary device's display (Waydroid) instead of WhatsApp Web: Android's Back, no Web tools.
  const onDevice = status?.display === 'primary-device';
  const deviceNotice = !onDevice ? null
    : status?.deviceState === 'opening' || status?.deviceState === 'showing' ? 'Bringing this account to the front on the primary device and checking it.'
    : status?.deviceState === 'busy' ? status.deviceDetail ?? 'The primary device is running another step.'
    : null;
  // Primary (the device's screen) or Web: the operator moves this window between them.
  const [switching, setSwitching] = useState(false);
  const switchDisplay = (place: NativeUiPlace) => {
    setSwitching(true);
    void viewerApi<WhatsAppWebStatus>(viewerId, '/api/v1/whatsapp-web/display', {
      method: 'POST', bodyJson: { viewerId, display: place }
    }).then(updateStatus).catch(error => toast.error(errorMessage(error))).finally(() => setSwitching(false));
  };
  // Another operator acts on Primary: watching stays allowed, interacting waits.
  const controlLock = status?.controlLock ?? null;
  const modeOptions = [
    { key: 'view_only', icon: <Eye size={15} />, label: 'View only', description: 'Watch without sending input', disabled: false },
    { key: 'interactive', icon: controlLock ? <Lock size={15} /> : <MousePointer2 size={15} />, label: 'Interact',
      description: controlLock ?? 'Click and type in WhatsApp', disabled: Boolean(controlLock) && mode !== 'interactive' },
    { key: 'locked', icon: <Lock size={15} />, label: 'Locked', description: 'Block input in this viewer', disabled: false }
  ];
  const currentMode = modeOptions.find(option => option.key === mode)!;
  const modeSwitch = (
    <div className="whatsapp-web-mode-group">
      <NativeUiPlacePicker status={status} busy={switching} onPick={switchDisplay} />
      {onDevice ? <Tooltip title="Back on the primary device"><Button variant="text" size="small" icon={<ArrowLeft size={16} />} aria-label="Back on the primary device" disabled={!canSendInput} onClick={() => sendInput({ kind: 'compactBack' })} /></Tooltip> : null}
      {status?.compactLayout === 'active' ? <>
        {status.navAvailable ? <Tooltip title="WhatsApp navigation"><Button variant="text" size="small" icon={<Menu size={16} />} aria-label="WhatsApp navigation" disabled={!canSendInput} onClick={() => void sendInput({kind:'compactNav'})} /></Tooltip> : null}
        {backAvailable ? <Tooltip title="Back in WhatsApp"><Button variant="text" size="small" icon={<ArrowLeft size={16} />} aria-label="Back in WhatsApp" disabled={!canSendInput} onClick={() => sendInput({ kind: 'compactBack' })} /></Tooltip> : null}
      </> : null}
      {props.compact ? <ActionMenu selectedActions={[mode]} onAction={(key) => setMode(key as WhatsAppWebControlMode)} actions={modeOptions.map(option => ({ key: option.key, icon: option.icon, disabled: option.disabled,
          label: <span className="whatsapp-web-mode-menu-item"><strong>{option.label}</strong><small>{option.description}</small></span> }))}>
        <Button className="whatsapp-web-mode-button" variant="text" size="small" icon={currentMode.icon} aria-label={`WhatsApp interaction mode: ${currentMode.label}`}>
          <span className="whatsapp-web-tool-label">{currentMode.label}</span><ChevronDown size={12} />
        </Button>
      </ActionMenu> : <Segmented className="whatsapp-web-mode-switch" size="small" value={mode}
        onChange={value => setMode(value as WhatsAppWebControlMode)}
        options={modeOptions.map(option => ({ value: option.key, icon: option.icon, label: option.label, disabled: option.disabled }))} />}
      {canSendInput ? <Tooltip title="Show keyboard"><Button variant="text" size="small" icon={<Keyboard size={16} />} aria-label="Show WhatsApp keyboard" onClick={() => focusKeyboardBridge(keyboardBridgeRef.current)} /></Tooltip> : null}
      {((capabilities.display && displayReady) || capabilities.sound || capabilities.microphone) && connection && viewerVisible && visibilityReady
        ? <WhatsAppWebMedia key={'media:' + viewerId + connection + status?.display} viewerId={viewerId} controller={canSendInput}
            capabilities={{ ...capabilities, display: capabilities.display && displayReady }} displayStopped={displayStopped}
            target={frameBoxRef.current} events={workspaceEvents} /> : null}
      {status?.running && connection && !props.paused && <WhatsAppWebTools key={'tools:' + viewerId + connection + status.display}
        viewerId={viewerId} controller={canSendInput} imageClipboard={capabilities.imageClipboard} android={onDevice}
        surface={frameBoxRef.current} />}
      <WhatsAppWebFileTransfer files={status?.files} viewerId={viewerId}
        enabled={canSendInput && (!onDevice || status?.deviceControl !== false)}
        android={onDevice && capabilities.fileDrop} />
      {controlLock && !controlledHere ? <Tooltip title={controlLock}><span className="whatsapp-web-control-elsewhere" role="status" aria-label={controlLock}><Lock size={14} /></span></Tooltip>
        : controlledElsewhere ? (
        props.compact
          ? <Tooltip title={`Controlled by ${status?.interactiveSurface ?? 'another surface'}`}><span className="whatsapp-web-control-elsewhere" role="status" aria-label={`Controlled by ${status?.interactiveSurface ?? 'another surface'}`}><TriangleAlert size={14} /></span></Tooltip>
          : <BodyText type="secondary">Controlled by {status?.interactiveSurface ?? 'another surface'}</BodyText>
      ) : null}
    </div>
  );
  const inlineToolbar = props.toolbarTarget === undefined;

  return (
    <div className={`whatsapp-web-remote layout-${props.layout ?? 'auto'} ${props.compact ? 'compact' : ''}`}>
      <DialogPanel title="Copy from WhatsApp" open={Boolean(copyText)} onDismiss={() => setCopyText('')}>
        <BodyParagraph>Select and copy this text, or use the Copy button.</BodyParagraph>
        <TextArea aria-label="Text copied from WhatsApp" readOnly value={copyText} autoSize={{ minRows: 2, maxRows: 8 }} />
        <Button onClick={() => { void navigator.clipboard?.writeText(copyText).then(() => setCopyText('')).catch(error => toast.error(errorMessage(error))); }}>Copy</Button>
      </DialogPanel>
      {blockedLink && <Alert tone="info" title="Your browser blocked a new tab."
        action={<a href={blockedLink} target="_blank" rel="noopener noreferrer" onClick={() => setBlockedLink('')}>Open link</a>}
        dismissible onDismiss={() => setBlockedLink('')} />}
      {inlineToolbar ? (
        <div className="whatsapp-web-toolbar">
          <div className="whatsapp-web-toolbar-main">
            <StatusTag value={status?.state ?? 'loading'} positive={['running']} negative={['stopped', 'failed']} />
            {modeSwitch}
          </div>
        </div>
      ) : props.toolbarTarget ? createPortal(modeSwitch, props.toolbarTarget) : null}
      {status?.compactLayout === 'unavailable' ? <Alert className="whatsapp-web-alert" tone="warning" withIcon title="Compact layout needs an update; showing desktop layout." /> : null}
      {props.handoff ? <div className="whatsapp-web-native-handoff">
        {onDevice && !capabilities.openChatPanel && (!capabilities.openPhoneChat || props.handoff.panel !== 'chat' ||
            !/^[1-9]\d{6,14}@(s\.whatsapp\.net|c\.us)$/.test(props.handoff.chatId))
          ? <BodyText type="secondary">This shortcut is unavailable on the Primary device. Choose Web to open it.</BodyText>
          : <>
        <Button size="small" variant="primary" busy={handoffBusy} disabled={!canSendInput || status?.identityStatus !== 'matched'}
          onClick={() => {
            if (!props.handoff) return;
            setHandoffBusy(true);
            void viewerApi<{ reached?: NativeChatPanel }>(viewerId, '/api/v1/whatsapp-web/integration', {
              method: 'POST', bodyJson: { action: 'open-chat-panel', viewerId, ...props.handoff }
            }).then(result => {
              if (result.reached === 'info' && props.handoff?.panel !== 'info') {
                void toast.info('Group or contact info is open. The requested control depends on the active WhatsApp app.');
              }
            }).catch(error => toast.error(errorMessage(error))).finally(() => setHandoffBusy(false));
          }}>Open requested WhatsApp panel</Button>
        {!canSendInput ? <BodyText type="secondary">Take control of this window to open the panel.</BodyText> : null}
          </>}
      </div> : null}
      {deviceNotice ? <Alert className="whatsapp-web-alert" tone="info" withIcon title={deviceNotice} /> : null}
      {status?.placementNotice ? <Alert className="whatsapp-web-alert" tone="info" withIcon title={status.placementNotice} /> : null}
      {status?.movedNotice && status.display === 'web' ? <Alert className="whatsapp-web-alert" tone="info" withIcon title={status.movedNotice} /> : null}
      {status?.lastError ? <Alert className="whatsapp-web-alert" tone="error" withIcon title={status.lastError}
        action={status.state === 'failed' ? <Button size="small" onClick={reconnect}>{onDevice ? 'Reopen Primary' : 'Reopen Web'}</Button> : undefined} /> : null}
      {streamError && streamError !== status?.lastError ? <Alert className="whatsapp-web-alert" tone="warning" withIcon title={streamError}
        action={streamDisconnected ? <Button size="small" onClick={reconnect}>Reconnect</Button> : undefined} /> : null}
      <div
        ref={frameBoxRef}
        className={`whatsapp-web-frame-shell ${canSendInput ? 'interactive' : ''}`}
        data-display={onDevice ? 'primary-device' : 'web'}
        tabIndex={0}
        onContextMenu={(event) => { if (canSendInput) event.preventDefault(); }}
        onPointerDown={(event) => {
          if (event.pointerType !== 'touch' || !canSendInput || touchRef.current) return;
          event.preventDefault();
          ignoreMouseUntilRef.current = Date.now() + 1000;
          const point = imagePointFromElement(event.currentTarget, event.clientX, event.clientY);
          if (!point || !touchInput.start(point)) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const touch = { id: event.pointerId, started: performance.now(), startX: event.clientX, startY: event.clientY, timer: 0 };
          touch.timer = window.setTimeout(() => {
            if (touchRef.current === touch) touchInput.context(point, performance.now() - touch.started);
          }, 550);
          touchRef.current = touch;
        }}
        onPointerMove={(event) => {
          const touch = touchRef.current;
          if (!touch || touch.id !== event.pointerId || !canSendInput) return;
          event.preventDefault();
          if (Math.hypot(event.clientX - touch.startX, event.clientY - touch.startY) >= 8) window.clearTimeout(touch.timer);
          const point = imagePointFromElement(event.currentTarget, event.clientX, event.clientY);
          if (point) touchInput.move(point, performance.now() - touch.started);
        }}
        onPointerUp={(event) => {
          const touch = touchRef.current;
          if (!touch || touch.id !== event.pointerId) return;
          window.clearTimeout(touch.timer);
          touchRef.current = null;
          ignoreMouseUntilRef.current = Date.now() + 1000;
          event.preventDefault();
          touchInput.end(performance.now() - touch.started);
        }}
        onPointerCancel={(event) => {
          if (touchRef.current?.id !== event.pointerId) return;
          window.clearTimeout(touchRef.current.timer);
          touchRef.current = null;
          touchInput.cancel();
        }}
        onLostPointerCapture={(event) => {
          if (touchRef.current?.id !== event.pointerId) return;
          window.clearTimeout(touchRef.current.timer);
          touchRef.current = null;
          touchInput.cancel();
        }}
        onMouseDown={(event) => {
          if (!canSendInput || Date.now() < ignoreMouseUntilRef.current || Date.now() < suppressDownUntilRef.current) return;
          focusKeyboardBridge(keyboardBridgeRef.current);
          event.preventDefault();
          event.stopPropagation();
          buttonDownRef.current = true;
          const command = mouseCommand(event, 'down');
          if (!command) return;
          lastPointRef.current = { x: command.x, y: command.y };
          sendInput(command);
        }}
        onMouseUp={(event) => {
          if (!canSendInput || Date.now() < ignoreMouseUntilRef.current) return;
          event.preventDefault();
          event.stopPropagation();
          const command = mouseCommand(event, 'up');
          if (!command) return;
          lastPointRef.current = { x: command.x, y: command.y };
          const release = { ...command, buttons: command.buttons & ~buttonBit(command.button) };
          if (!buttonDownRef.current) {
            // The press and release can be delivered together. Pair them, and
            // ignore the late press so the button cannot stay down.
            suppressDownUntilRef.current = Date.now() + 250;
            commands.enqueue([
              { ...release, type: 'down', button: release.button === 'none' ? 'left' : release.button, buttons: buttonBit(release.button) },
              release
            ]);
            return;
          }
          buttonDownRef.current = false;
          sendInput(release);
        }}
        onMouseMove={(event) => {
          if (!canSendInput || Date.now() < ignoreMouseUntilRef.current) return;
          // A hover after the press is delivered as "no buttons". Chromium then
          // releases the button, and WhatsApp only highlights the row.
          if (buttonDownRef.current && event.buttons === 0) return;
          event.preventDefault();
          event.stopPropagation();
          const command = mouseCommand(event, 'move');
          if (!command) return;
          lastPointRef.current = { x: command.x, y: command.y };
          sendInput(command);
        }}
        onKeyDown={(event) => {
          if (!canSendInput) return;
          event.stopPropagation();
          if (compositionRef.current || event.nativeEvent.isComposing || event.key === 'Process' || event.key === 'Unidentified') return;
          focusKeyboardBridge(keyboardBridgeRef.current);
          // A dead key starts a composed character (é, ã): the bridge's composition or the next key sends it.
          if (event.key === 'Dead') return;
          if (typedCharacter(event)) {
            event.preventDefault();
            sendInput({ kind: 'insertText', text: event.key });
            return;
          }
          if (!event.ctrlKey && !event.metaKey) {
            event.preventDefault();
          }
          sendInput({ kind: 'key', type: 'down', key: event.key, code: event.code, modifiers: keyModifiers(event) });
        }}
        onKeyUp={(event) => {
          if (!canSendInput) return;
          event.stopPropagation();
          if (event.key === 'Dead' || typedCharacter(event)) return;
          if (!event.ctrlKey && !event.metaKey) {
            event.preventDefault();
          }
          sendInput({ kind: 'key', type: 'up', key: event.key, code: event.code, modifiers: keyModifiers(event) });
        }}
        onDragOver={event => { if (canSendInput && capabilities.fileDrop && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
        onDrop={event => {
          if (!canSendInput || !capabilities.fileDrop || !event.dataTransfer.files.length) return;
          event.preventDefault();
          const point = imagePointFromElement(event.currentTarget, event.clientX, event.clientY);
          if (point) void dropViewerFiles(viewerId, [...event.dataTransfer.files], point)
            .then(() => { if (onDevice) void toast.info('Attach the file from WhatsApp Remote in the Android document picker.'); })
            .catch(error => toast.error(errorMessage(error)));
        }}
        onPaste={(event) => {
          if (!canSendInput) return;
          event.preventDefault();
          event.stopPropagation();
          const files = [...event.clipboardData.files];
          if (capabilities.fileDrop && files.length) {
            void dropViewerFiles(viewerId, files, { x: (frame?.width ?? 240) / 2, y: (frame?.height ?? 160) / 2 })
              .then(() => { if (onDevice) void toast.info('Attach the image from WhatsApp Remote in the Android document picker.'); })
              .catch(error => toast.error(errorMessage(error)));
            return;
          }
          clearKeyboardBridge(keyboardBridgeRef.current);
          const text = formatWhatsAppPaste(event.clipboardData.getData('text/html'), event.clipboardData.getData('text/plain'));
          const batch = pasteCommands(text);
          if (batch.length) commands.enqueue(batch);
        }}
        onCopy={(event) => {
          if (!canSendInput) return;
          event.preventDefault();
          event.stopPropagation();
          void copyRemoteSelection(viewerId, toast);
        }}
      >
        <textarea
          ref={keyboardBridgeRef}
          className="whatsapp-web-keyboard-bridge"
          aria-label="WhatsApp Remote keyboard input"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          tabIndex={-1}
          defaultValue={'\u200b'}
          onCompositionStart={() => { compositionRef.current = true; }}
          onCompositionEnd={(event) => {
            compositionRef.current = false;
            const text = event.currentTarget.value.replace(/\u200b/g, '');
            if (canSendInput && text) void sendInput({kind:'insertText', text});
            clearKeyboardBridge(event.currentTarget);
          }}
          onInput={(event) => {
            if (!canSendInput || compositionRef.current) return;
            const input = event.nativeEvent as InputEvent;
            if (input.isComposing) return;
            const text = event.currentTarget.value.replace(/\u200b/g, '');
            if (input.inputType === 'deleteContentBackward') pressKey('Backspace');
            else if (input.inputType === 'deleteContentForward') pressKey('Delete');
            else if (input.inputType === 'insertLineBreak') pressKey('Enter');
            else if (text) void sendInput({kind:'insertText', text});
            clearKeyboardBridge(event.currentTarget);
          }}
        />
        {frame ? (
          <img data-viewport-width={frame.width} data-viewport-height={frame.height} src={frame.dataUrl} alt={onDevice ? 'Primary device display' : 'WhatsApp Web remote browser'} className="whatsapp-web-frame" onLoad={() => setPreviewReady(true)} draggable={false} />
        ) : (
          <div className="whatsapp-web-frame-empty" role="status">
            {status?.state === 'stopped' || status?.state === 'failed' ? <MonitorOff size={28} /> : <LoadingIndicator />}
            <span>{status?.placementNotice ? 'Waiting for a free window'
              : onDevice
              ? status?.state === 'failed' ? 'Primary, the primary device\'s screen, failed to open' : 'Waiting for Primary, the primary device\'s screen'
              : status?.state === 'stopped' ? 'WhatsApp Remote is closed' : status?.state === 'failed' ? 'Web failed to start' : status?.starting ? 'Starting Web' : 'Waiting for Web'}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** The text of the console's `error` event: `{ message }`, or plain text. */
function streamErrorText(data: unknown): string {
  if (typeof data !== 'string' || !data) return 'The viewer window failed.';
  try {
    const parsed = JSON.parse(data) as { message?: unknown };
    if (typeof parsed?.message === 'string' && parsed.message) return parsed.message;
  } catch {
    // Plain text.
  }
  return data;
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
  // client dimensions exclude borders and entry-animation transforms. The
  // image fills precisely this box; intrinsic JPEG size must not size the box.
  if (!element || element.clientWidth <= 0 || element.clientHeight <= 0) {
    return null;
  }
  return {
    width: clamp(element.clientWidth, VIEWPORT_LIMITS.minWidth, VIEWPORT_LIMITS.maxWidth),
    height: clamp(element.clientHeight, VIEWPORT_LIMITS.minHeight, VIEWPORT_LIMITS.maxHeight)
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
  const result = await viewerInput<WhatsAppWebInputResponse>(viewerId, { kind: 'copySelection' }).catch((error) => {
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

function mouseCommand(event: MouseEvent<HTMLElement>, type: 'down' | 'up' | 'move'): { kind: 'mouse'; type: 'down' | 'up' | 'move'; x: number; y: number; button: 'left' | 'middle' | 'right' | 'none'; buttons: number; clickCount: number } | null {
  const point = imagePoint(event);
  if (!point) return null;
  return {
    kind: 'mouse',
    type,
    x: point.x,
    y: point.y,
    button: type === 'move' && event.buttons === 0 ? 'none' : mouseButton(event.button),
    buttons: event.buttons,
    clickCount: type === 'move' ? 0 : clamp(event.detail || 1, 1, 3)
  };
}

function buttonBit(button: 'left' | 'middle' | 'right' | 'none'): number {
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}

function postWheel(viewerId: string, element: HTMLElement, event: globalThis.WheelEvent): Promise<unknown> | void {
  const point = imagePointFromElement(element, event.clientX, event.clientY);
  if (!point) return;
  return viewerInput(viewerId, {
    kind: 'wheel', x: point.x, y: point.y, deltaX: event.deltaX, deltaY: event.deltaY
  }).catch(() => undefined);
}

function imagePoint(event: MouseEvent<HTMLElement>): { x: number; y: number } | null {
  return imagePointFromElement(event.currentTarget, event.clientX, event.clientY);
}

function imagePointFromElement(element: HTMLElement, clientX: number, clientY: number): { x: number; y: number } | null {
  const image = element.querySelector<HTMLImageElement>('img.whatsapp-web-frame');
  const previewViewport = image ? {
    width: Number(image.dataset.viewportWidth) || image.naturalWidth,
    height: Number(image.dataset.viewportHeight) || image.naturalHeight
  } : null;
  const client = { x: clientX, y: clientY };
  const video = element.querySelector<HTMLVideoElement>('video.whatsapp-web-media-video.decoded');
  if (video?.videoWidth && video.videoHeight) {
    const raster = { width: video.videoWidth, height: video.videoHeight };
    // Web reuses the CSS viewport reported in the JPEG preview. Primary's raw video tracks the device pixels.
    const viewport = element.dataset.display === 'web' && previewViewport ? previewViewport : raster;
    return remotePoint(video.getBoundingClientRect(), viewport, client, raster);
  }
  return image && previewViewport ? remotePoint(image.getBoundingClientRect(), previewViewport, client) : null;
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
    element.value = '\u200b';
    element.setSelectionRange(1, 1);
  }
}
