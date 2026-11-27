import { useEffect, useState } from 'react';
import { Alert, Button, Input, Modal, Popover, Space } from 'antd';
import { Accessibility, Maximize, ClipboardCopy, Camera } from 'lucide-react';
import { viewerApi, viewerHeaders } from './viewerConnection';
import { withQueryParams } from '../../api/client';

const route = '/api/v1/whatsapp-web/integration';
export function viewerTool<T>(viewerId: string, action: string, data = {}) {
  return viewerApi<T>(viewerId, route, { method: 'POST', bodyJson: { viewerId, action, ...data } });
}
export async function dropViewerFiles(viewerId: string, files: File[], point: { x: number; y: number }) {
  if (!files.length) return;
  if (files.length > 10 || files.some(file => file.size > 100 * 1024 ** 2) || files.reduce((n, file) => n + file.size, 0) > 200 * 1024 ** 2) throw new Error('Choose up to 10 files and 200 MB in total.');
  const { id } = await viewerTool<{ id: string }>(viewerId, 'drop', point);
  const complete = (cancel: boolean) => viewerApi(viewerId, '/api/v1/whatsapp-web/files/complete', {
    method: 'POST', bodyJson: { viewerId, requestId: id, cancel }
  });
  try {
    for (const file of files) await viewerApi(viewerId, withQueryParams('/api/v1/whatsapp-web/files', { viewerId, requestId: id, filename: file.name }), {
      method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' }
    });
    await complete(false);
  } catch (error) { await complete(true).catch(() => undefined); throw error; }
}
type NodeItem = { id: string; role: string; name: string; states: Record<string, string | boolean>; actionable: boolean };

export function WhatsAppWebTools({ viewerId, controller, surface }: { viewerId: string; controller: boolean; surface: HTMLElement | null }) {
  const [tree, setTree] = useState<NodeItem[] | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const run = (action: () => Promise<unknown>) => { setError(''); void action().catch(e => setError(e instanceof Error ? e.message : 'Viewer action failed.')); };
  const refresh = async () => { const result = await viewerTool<{ items: NodeItem[] }>(viewerId, 'tree'); setTree(result.items); };
  useEffect(() => { setText(''); setTree(null); }, [viewerId, controller]);
  async function copy() {
    const payload = viewerTool<{ text: string; html: string }>(viewerId, 'copy');
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      await navigator.clipboard.writeText((await payload).text);
      return;
    }
    await navigator.clipboard.write([new ClipboardItem({
      'text/plain': payload.then(p => new Blob([p.text], { type: 'text/plain' })),
      'text/html': payload.then(p => new Blob([p.html], { type: 'text/html' }))
    })]);
  }
  async function image(action: 'screenshot' | 'image') {
    const headers = viewerHeaders(viewerId, { 'content-type': 'application/json' });
    const csrf = document.cookie.split('; ').find(c => c.startsWith('__Host-topomare-csrf='))?.split('=')[1];
    if (csrf) headers.set('x-topomare-csrf', csrf);
    const png = fetch(route, { method: 'POST', headers, credentials: 'same-origin', cache: 'no-store',
      body: JSON.stringify({ viewerId, action }) }).then(async response => {
      if (!response.ok) throw new Error(action === 'image' ? 'Copy an image in WhatsApp first.' : 'Screenshot unavailable.');
      return response.blob();
    });
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); return; } catch { /* Download with the same selected image. */ }
    }
    const href = URL.createObjectURL(await png);
    const link = document.createElement('a'); link.href = href; link.download = action === 'image' ? 'whatsapp-image.png' : 'whatsapp-viewer.png'; link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 30000);
  }
  return <>
    <Popover trigger="click" title="Viewer tools" content={<Space direction="vertical">
      <Button icon={<Accessibility size={16}/>} onClick={() => run(refresh)}>Semantic view</Button>
      <Button disabled={!controller} icon={<ClipboardCopy size={16}/>} onClick={() => run(copy)}>Copy formatted selection</Button>
      <Button disabled={!controller} icon={<Camera size={16}/>} onClick={() => run(() => image('screenshot'))}>Copy screenshot</Button>
      <Button disabled={!controller} onClick={() => run(() => image('image'))}>Copy image from WhatsApp</Button>
      {document.fullscreenEnabled && <Button icon={<Maximize size={16}/>} onClick={() => run(async () => {
        if (document.fullscreenElement) await document.exitFullscreen(); else await surface?.requestFullscreen();
      })}>Fullscreen</Button>}
      {error && <Alert type="warning" message={error}/>}
    </Space>}><Button type="text" size="small" aria-label="Viewer tools" icon={<Accessibility size={16}/>} /></Popover>
    <Modal title="WhatsApp semantic view" open={tree !== null} onCancel={() => setTree(null)} footer={null}>
      <Button onClick={() => run(refresh)}>Refresh controls</Button>
      <ul>{tree?.map(n => <li key={n.id}>{n.role} · {n.name} {Object.entries(n.states).filter(([k,v]) => k !== 'focusable' && v === true).map(([k]) => k).join(', ')}
        {controller && n.actionable && <Button size="small" onClick={() => run(async () => {
          await viewerTool(viewerId, n.role === 'textbox' ? 'focus' : 'activate', { id: n.id }); await refresh();
        })}>{n.role === 'textbox' ? 'Focus' : 'Activate'} {n.name}</Button>}</li>)}</ul>
      {controller && <Space.Compact><Input aria-label="Text for focused WhatsApp control" value={text} onChange={e => setText(e.target.value)}/>
        <Button onClick={() => run(async () => {
          await viewerApi(viewerId, '/api/v1/whatsapp-web/input', { method: 'POST', bodyJson: { viewerId, kind: 'insertText', text } }); setText('');
        })}>Insert text</Button></Space.Compact>}
      {error && <Alert type="warning" message={error}/>}
    </Modal>
  </>;
}
