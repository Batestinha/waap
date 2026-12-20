import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Alert, Button, Popover, Space } from '#ui';
import { AudioLines } from '../../components/ActionSymbols';
import { viewerApi } from './viewerConnection';
import { gatherViewerOffer } from './viewerIce';

type Kind = 'sound' | 'microphone' | 'display';
const labels: Record<Kind, string> = { sound: 'Sound', microphone: 'Microphone for voice notes', display: 'WebRTC video' };
const route = '/api/v1/whatsapp-web/media/sessions';
type Channel = { kind: Kind; lifetime: AbortController; source?: MediaStream; pc?: RTCPeerConnection;
  id?: string; renewal?: number; watch?: number; deadline?: number; active?: boolean; frameAt?: number };
type Session = { id: string; iceServers: RTCIceServer[]; renewIceAfterMs: number; relayOnly: boolean };

export function WhatsAppWebMedia({ viewerId, controller, target, events, capabilities, displayStopped }: {
  viewerId: string;
  capabilities: { display: boolean; sound: boolean; microphone: boolean }; controller: boolean; target: HTMLElement | null; events: EventTarget;
  displayStopped: RefObject<boolean>;
}) {
  const channels = useRef(new Map<Kind, Channel>()).current;
  const displayRecovery = useRef<number | undefined>(undefined);
  const lastDisplayRecovery = useRef<number | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [, revision] = useState(0);
  const [error, setError] = useState('');
  const [videoVisible, showVideo] = useState(false);
  const changed = () => revision(value => value + 1);
  const request = <T,>(path: string, method: string, body: object = {}, signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(path.endsWith('/answer') ? 24_000 : 9_000);
    return viewerApi<T>(viewerId, path, { method, bodyJson: { viewerId, ...body },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  };

  function disconnectTransport(channel: Channel) {
    window.clearInterval(channel.watch);
    window.clearTimeout(channel.renewal);
    window.clearTimeout(channel.deadline);
    if (channel.pc) {
      channel.pc.onconnectionstatechange = null;
      channel.pc.ontrack = null;
      channel.pc.close();
    }
    if (channel.kind === 'display') { showVideo(false); if (video.current) video.current.srcObject = null; }
    if (channel.kind === 'sound' && audio.current) audio.current.srcObject = null;
    delete channel.pc;
    delete channel.frameAt;
    channel.active = false;
  }
  function close(channel: Channel) {
    if (channels.get(channel.kind) !== channel) return;
    channels.delete(channel.kind);
    channel.lifetime.abort();
    channel.source?.getTracks().forEach(track => track.stop());
    disconnectTransport(channel);
    if (channel.id) void request(route + '/' + channel.id, 'DELETE').catch(() => undefined);
    changed();
  }
  function failure(channel: Channel, reason: string) {
    if (channels.get(channel.kind) !== channel) return;
    close(channel);
    setError(reason);
    if (channel.kind !== 'display' || displayStopped.current || document.hidden) return;
    const now = performance.now();
    const wait = lastDisplayRecovery.current === null ? 1_000 : Math.max(1_000, 60_000 - (now - lastDisplayRecovery.current));
    displayRecovery.current = window.setTimeout(() => {
      lastDisplayRecovery.current = performance.now();
      startDisplay();
    }, wait);
  }

  function startDisplay() {
    window.clearTimeout(displayRecovery.current);
    if (capabilities.display && !displayStopped.current && !document.hidden && !channels.has('display')) {
      void toggle('display');
    }
  }

  useLayoutEffect(() => {
    if (!controller) for (const channel of channels.values()) if (channel.kind !== 'display') close(channel);
  }, [controller, channels]);
  useEffect(() => {
    const clear = () => {
      window.clearTimeout(displayRecovery.current);
      for (const channel of channels.values()) close(channel);
    };
    const visibility = () => {
      if (document.hidden) clear();
      else startDisplay();
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) visibility(); };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', clear);
    window.addEventListener('pageshow', restored);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('pageshow', restored);
      clear();
    };
  }, [channels, capabilities.display]);

  useEffect(() => {
    let restart: number | undefined;
    const resize = (event: Event) => {
      const display = channels.get('display');
      if (display?.id && display.id === (event as CustomEvent<{ id: string }>).detail.id) {
        close(display);
        window.clearTimeout(restart);
        // Keep the JPEG preview during resize. Giving the new size time to settle
        // avoids spawning and cancelling encoders on every resize observation.
        restart = window.setTimeout(startDisplay, 500);
      }
    };
    events.addEventListener('display', resize);
    return () => { window.clearTimeout(restart); events.removeEventListener('display', resize); };
  }, [events, channels, capabilities.display]);

  async function negotiate(channel: Channel) {
    const signal = channel.lifetime.signal;
    const kind = channel.kind;
    const session = channel.id
      ? await request<Session>(route + '/' + channel.id + '/restart', 'POST', {}, signal)
      : await request<Session>(route, 'POST', { kind });
    if (signal.aborted) { await request(route + '/' + session.id, 'DELETE'); return; }
    channel.id = session.id;
    const pc = new RTCPeerConnection({ iceServers: session.iceServers, iceTransportPolicy: session.relayOnly ? 'relay' : 'all' });
    channel.pc = pc;
    const receiving = kind === 'sound' || kind === 'display';
    const mediaKind = kind === 'sound' || kind === 'microphone' ? 'audio' : 'video';
    const transceiver = pc.addTransceiver(channel.source?.getTracks()[0] ?? mediaKind, {
      direction: receiving ? 'recvonly' : 'sendonly'
    });
    const codecs = RTCRtpReceiver.getCapabilities(mediaKind)?.codecs.filter(codec =>
      codec.mimeType.toLowerCase() === (mediaKind === 'audio' ? 'audio/opus' : 'video/vp8'));
    if (codecs?.length && transceiver.setCodecPreferences) transceiver.setCodecPreferences(codecs);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') failure(channel, labels[kind] + ' disconnected.');
      if (pc.connectionState === 'connected' && kind !== 'display') { channel.active = true; changed(); }
    };
    pc.ontrack = event => {
      const element = kind === 'sound' ? audio.current : video.current;
      if (!element || signal.aborted || pc !== channel.pc) return;
      if (kind === 'display' && 'jitterBufferTarget' in event.receiver) {
        try { event.receiver.jitterBufferTarget = 0; } catch { /* The browser's default still plays the stream. */ }
      }
      element.srcObject = new MediaStream([event.track]);
      void element.play().catch(() => { if (kind === 'sound') setError('Press Play to listen.'); });
      if (kind === 'display' && video.current) {
        const surface = video.current;
        const decoded = () => {
          if (signal.aborted || channel.pc !== pc) return;
          channel.frameAt = performance.now();
          if (!channel.active) {
            channel.active = true;
            showVideo(true);
            void request(route + '/' + session.id, 'PATCH', { decoded: true }).catch(() => failure(channel, 'Using JPEG video.'));
            changed();
          }
          surface.requestVideoFrameCallback(decoded);
        };
        surface.requestVideoFrameCallback(decoded);
      }
    };
    await pc.setLocalDescription(await pc.createOffer());
    const offer = await gatherViewerOffer(pc, signal, session.relayOnly);
    const { answer } = await request<{ answer: string }>(route + '/' + session.id + '/answer', 'POST', { offer }, signal);
    signal.throwIfAborted();
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    channel.deadline = window.setTimeout(() => { if (!channel.active) failure(channel, labels[kind] + ' did not connect.'); }, 12000);
    let nextLease = performance.now() + 14000;
    channel.watch = window.setInterval(() => {
      if (channel.frameAt && performance.now() - channel.frameAt > 5000) { failure(channel, 'Video stalled. Using JPEG video.'); return; }
      if (performance.now() >= nextLease) {
        nextLease = performance.now() + 14000;
        void request(route + '/' + session.id, 'PATCH', { decoded: kind === 'display' && channel.active }, signal)
          .catch(() => failure(channel, labels[kind] + ' expired.'));
      }
    }, 2500);
    channel.renewal = window.setTimeout(() => {
      disconnectTransport(channel);
      void negotiate(channel).catch(() => failure(channel, labels[kind] + ' could not renew.'));
    }, session.renewIceAfterMs);
  }
  async function toggle(kind: Kind) {
    const existing = channels.get(kind);
    if (existing) { close(existing); return; }
    if (kind !== 'display' && !controller) return;
    const channel: Channel = { kind, lifetime: new AbortController() };
    channels.set(kind, channel);
    setError('');
    changed();
    try {
      // Acquire only the selected local device, directly from the button gesture.
      if (kind === 'microphone') {
        const source = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (channel.lifetime.signal.aborted) { source.getTracks().forEach(track => track.stop()); return; }
        channel.source = source;
        source.getTracks().forEach(track => track.addEventListener('ended', () => close(channel), { once: true }));
      }
      await negotiate(channel);
    } catch (problem) {
      failure(channel, problem instanceof DOMException && problem.name === 'NotAllowedError'
        ? labels[kind] + ' permission was declined.' : labels[kind] + ' is unavailable.');
    }
  }
  const active = [...channels.values()].filter(channel => channel.kind !== 'display').map(channel =>
    channel.kind === 'microphone' ? (channel.active ? 'Microphone on' : 'Microphone connecting') : labels[channel.kind]);
  function toggleDisplay() {
    displayStopped.current = !displayStopped.current;
    if (!displayStopped.current) { startDisplay(); return; }
    window.clearTimeout(displayRecovery.current);
    const channel = channels.get('display');
    if (channel) close(channel);
    else changed();
    setError('');
  }
  return <>
    <Popover trigger="click" title="Viewer media" content={<Space direction="vertical">
      {(['sound', 'microphone', 'display'] as const).filter(kind => capabilities[kind]).map(kind => {
        const enabled = kind === 'display' ? !displayStopped.current : channels.has(kind);
        const label = (enabled ? 'Stop ' : 'Start ') + labels[kind];
        return <Button key={kind} aria-label={label} disabled={kind !== 'display' && !controller}
          aria-pressed={enabled} onClick={() => kind === 'display' ? toggleDisplay() : void toggle(kind)}>{label}</Button>;
      })}
      {channels.has('sound') && <Button onClick={() => void audio.current?.play().then(() => setError('')).catch(() => setError('Playback is unavailable.'))}>Play sound</Button>}
      {error && <Alert tone="warning" title={error} />}
    </Space>}><Button size="small" variant="text" icon={<AudioLines size={16}/>} aria-label="Viewer media">
      <span className="whatsapp-web-tool-label">{active.length ? active.join(', ') : 'Media'}</span></Button></Popover>
    <audio ref={audio} autoPlay />
    {target && createPortal(<video ref={video} autoPlay muted playsInline aria-hidden="true"
      className={'whatsapp-web-media-video' + (videoVisible ? ' decoded' : '')} />, target)}
  </>;
}
