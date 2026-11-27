import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert, Button, Popover, Space } from 'antd';
import { AudioLines } from 'lucide-react';
import { viewerApi } from './viewerConnection';

type Kind = 'sound' | 'microphone' | 'camera' | 'share' | 'display';
const labels: Record<Kind, string> = { sound: 'Sound', microphone: 'Microphone', camera: 'Camera', share: 'Share screen', display: 'WebRTC video' };
const route = '/api/v1/whatsapp-web/media/sessions';
type Channel = { kind: Kind; lifetime: AbortController; source?: MediaStream; pc?: RTCPeerConnection;
  id?: string; renewal?: number; watch?: number; deadline?: number; active?: boolean; frameAt?: number };
type Session = { id: string; iceServers: RTCIceServer[]; renewIceAfterMs: number; relayOnly: boolean };

function waitForIce(pc: RTCPeerConnection, signal: AbortSignal) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      pc.removeEventListener('icegatheringstatechange', change);
    };
    const abort = () => { cleanup(); reject(new Error('Media negotiation ended.')); };
    const change = () => { if (pc.iceGatheringState === 'complete') { cleanup(); resolve(); } };
    const timer = window.setTimeout(abort, 12000);
    pc.addEventListener('icegatheringstatechange', change);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort(); else change();
  });
}

export function WhatsAppWebMedia({ viewerId, controller, target, events }: {
  viewerId: string; controller: boolean; target: HTMLElement | null; events: EventTarget;
}) {
  const channels = useRef(new Map<Kind, Channel>()).current;
  const audio = useRef<HTMLAudioElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [, revision] = useState(0);
  const [error, setError] = useState('');
  const [videoVisible, showVideo] = useState(false);
  const changed = () => revision(value => value + 1);
  const request = <T,>(path: string, method: string, body: object = {}, signal?: AbortSignal) =>
    viewerApi<T>(viewerId, path, { method, bodyJson: { viewerId, ...body }, ...(signal ? { signal } : {}) });

  function disconnect(channel: Channel) {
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
    const id = channel.id;
    delete channel.id;
    delete channel.pc;
    channel.active = false;
    return id ? request(route + '/' + id, 'DELETE').catch(() => undefined) : Promise.resolve();
  }
  function close(channel: Channel) {
    if (channels.get(channel.kind) !== channel) return;
    channels.delete(channel.kind);
    channel.lifetime.abort();
    channel.source?.getTracks().forEach(track => track.stop());
    void disconnect(channel);
    changed();
  }
  function failure(channel: Channel, reason: string) {
    if (channels.get(channel.kind) !== channel) return;
    close(channel);
    setError(reason);
  }

  useLayoutEffect(() => {
    if (!controller) for (const channel of channels.values()) if (channel.kind !== 'display') close(channel);
  }, [controller, channels]);
  useEffect(() => {
    const clear = () => { for (const channel of channels.values()) close(channel); };
    const visibility = () => { if (document.hidden) clear(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', clear);
    return () => { document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pagehide', clear); clear(); };
  }, [channels]);

  useEffect(() => {
    const resize = (event: Event) => {
      const display = channels.get('display');
      if (display?.id && display.id === (event as CustomEvent<{ id: string }>).detail.id) {
        close(display);
        void toggle('display');
      }
    };
    events.addEventListener('display', resize);
    return () => events.removeEventListener('display', resize);
  }, [events, channels]);

  async function negotiate(channel: Channel) {
    const signal = channel.lifetime.signal;
    const kind = channel.kind;
    const session = await request<Session>(route, 'POST', { kind }, signal);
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
      if (kind === 'display' && 'jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = 0;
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
    await waitForIce(pc, signal);
    const { answer } = await request<{ answer: string }>(route + '/' + session.id + '/answer', 'POST', { offer: pc.localDescription!.sdp }, signal);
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
      void disconnect(channel).then(() => { signal.throwIfAborted(); delete channel.frameAt; return negotiate(channel); })
        .catch(() => failure(channel, labels[kind] + ' could not renew.'));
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
      if (kind === 'microphone' || kind === 'camera' || kind === 'share') {
        const source = kind === 'share' ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
          : await navigator.mediaDevices.getUserMedia({ audio: kind === 'microphone', video: kind === 'camera' });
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
  const active = [...channels.values()].map(channel => labels[channel.kind]);
  return <>
    <Popover trigger="click" title="Viewer media" content={<Space direction="vertical">
      {(Object.keys(labels) as Kind[]).map(kind => <Button key={kind} aria-label={(channels.has(kind) ? 'Stop ' : 'Start ') + labels[kind]} disabled={kind !== 'display' && !controller}
        aria-pressed={channels.has(kind)} onClick={() => void toggle(kind)}>
        {channels.has(kind) ? 'Stop ' : 'Start '}{labels[kind]}</Button>)}
      {channels.has('sound') && <Button onClick={() => void audio.current?.play().then(() => setError('')).catch(() => setError('Playback is unavailable.'))}>Play sound</Button>}
      {error && <Alert type="warning" message={error} />}
    </Space>}><Button size="small" type="text" icon={<AudioLines size={16}/>} aria-label="Viewer media">
      {active.length ? active.join(', ') : 'Media'}</Button></Popover>
    <audio ref={audio} autoPlay />
    {target && createPortal(<video ref={video} autoPlay muted playsInline aria-hidden="true"
      className={'whatsapp-web-media-video' + (videoVisible ? ' decoded' : '')} />, target)}
  </>;
}
