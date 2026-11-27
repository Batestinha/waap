import { useEffect, useRef, useState } from 'react';
import { Button, Modal, Alert } from 'antd';
import { Bell } from 'lucide-react';
import { viewerTool } from './WhatsAppWebTools';

export type WorkspaceEvent = { kind: 'external'; url: string } | { kind: 'location'; id: string }
  | { kind: 'notification'; id: string; action: 'show' | 'close' };
export function WhatsAppWebConnectedEvents({ viewerId, runtimeBindingId, controller, events }: {
  viewerId: string; runtimeBindingId: string; controller: boolean; events: EventTarget;
}) {
  const [prompt, setPrompt] = useState<Exclude<WorkspaceEvent, { kind: 'notification' }> | null>(null);
  const [enabled, setEnabled] = useState(false);
  const subscribed = useRef(false);
  const [error, setError] = useState('');
  const registration = useRef<ServiceWorkerRegistration | null>(null);
  const alive = useRef(true);
  const pending = useRef(0);
  const visible = useRef(new Map<string, Notification>());
  const tags = useRef(new Set<string>());

  function clear() {
    for (const alert of visible.current.values()) alert.close();
    visible.current.clear();
    const previous = new Set(tags.current); tags.current.clear();
    void registration.current?.getNotifications().then(alerts => alerts.forEach(alert => { if (previous.has(alert.tag)) alert.close(); }));
  }
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; pending.current++; clear(); };
  }, []);
  useEffect(() => {
    if (!controller) { pending.current++; setPrompt(null); }
  }, [controller]);
  useEffect(() => {
    const receive = (e: Event) => {
      const data = (e as CustomEvent<WorkspaceEvent>).detail;
      if (data.kind !== 'notification') { if (controller) setPrompt(data); return; }
      if (!subscribed.current) return;
      const tag = 'wabp-' + viewerId + '-' + data.id;
      if (data.action === 'close') {
        visible.current.get(tag)?.close(); visible.current.delete(tag); tags.current.delete(tag);
        void registration.current?.getNotifications({ tag }).then(alerts => alerts.forEach(alert => alert.close()));
        return;
      }
      if (tags.current.has(tag) || tags.current.size >= 100) return;
      tags.current.add(tag);
      const options = { body: 'New activity in the connected WhatsApp workspace.', tag, data: { runtimeBindingId } };
      if (registration.current) {
        void registration.current.showNotification('WhatsApp', options).catch(() => setError('Notification delivery unavailable.'));
      } else {
        const alert = new Notification('WhatsApp', options);
        visible.current.set(tag, alert);
        alert.onclick = () => { alert.close(); window.focus(); location.assign('/platform/whatsapp-web?' + new URLSearchParams({ runtimeBindingId })); };
        alert.onclose = () => visible.current.delete(tag);
      }
    };
    events.addEventListener('event', receive);
    return () => events.removeEventListener('event', receive);
  }, [events, controller, runtimeBindingId, viewerId]);

  async function toggle() {
    setError('');
    const on = !enabled;
    if (on) {
      if (!('Notification' in window) || await Notification.requestPermission() !== 'granted') throw new Error('Notifications are unavailable or permission was declined.');
      if ('serviceWorker' in navigator) {
        const sw = await navigator.serviceWorker.register('/whatsapp-web-notification-worker.js', { scope: '/whatsapp-web-alerts/' });
        if (!sw.active && sw.installing) {
          const worker = sw.installing;
          await new Promise<void>((resolve, reject) => {
            const changed = () => {
              if (worker.state === 'activated' || worker.state === 'redundant') {
                worker.removeEventListener('statechange', changed);
                if (worker.state === 'activated') resolve(); else reject(new Error('Notification worker unavailable.'));
              }
            };
            worker.addEventListener('statechange', changed); changed();
          });
        }
        registration.current = sw;
      }
    }
    if (!alive.current) return;
    subscribed.current = on;
    try {
      await viewerTool(viewerId, 'notifications', { enabled: on });
    } catch (error) {
      subscribed.current = enabled;
      throw error;
    }
    if (!on) clear();
    if (alive.current) setEnabled(on);
  }
  function giveLocation(id: string) {
    const generation = ++pending.current;
    const finish = (point: { latitude: number; longitude: number; accuracy: number } | null) => {
      if (alive.current && generation === pending.current) {
        void viewerTool(viewerId, 'location', { id, point }).catch(e => setError(e.message));
        setPrompt(null);
      }
    };
    navigator.geolocation.getCurrentPosition(({ coords }) => finish({ latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy }),
      () => finish(null), { maximumAge: 0, timeout: 15000 });
  }
  return <>
    <Button type="text" size="small" aria-label="Connected WhatsApp notifications" aria-pressed={enabled}
      icon={<Bell size={16}/>} onClick={() => void toggle().catch(e => setError(e.message))}/>
    {error && <Modal title="WhatsApp notifications" open onCancel={() => setError('')} footer={null}><Alert type="info" message={error}/></Modal>}
    <Modal title={prompt?.kind === 'location' ? 'Share location once' : 'Open link'} open={Boolean(prompt && controller)}
      onCancel={() => { pending.current++; if (prompt?.kind === 'location') void viewerTool(viewerId, 'location', { id: prompt.id, point: null }).catch(() => undefined); setPrompt(null); }} footer={null}>
      {prompt?.kind === 'external' && /^https?:\/\//i.test(prompt.url) && <a href={prompt.url} target="_blank" rel="noopener noreferrer" onClick={() => setPrompt(null)}>{prompt.url}</a>}
      {prompt?.kind === 'location' && <Button onClick={() => giveLocation(prompt.id)}>Share this device’s location once</Button>}
    </Modal>
  </>;
}
