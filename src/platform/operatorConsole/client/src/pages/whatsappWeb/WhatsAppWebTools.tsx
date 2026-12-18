import { useState } from 'react';
import { Alert, Button, Popover, Space } from '#ui';
import { Maximize, Camera } from "../../components/ActionSymbols";
import { Settings } from "#ui/icons";
import { viewerApi, viewerHeaders } from './viewerConnection';
import { downloadViewerFile, isViewerImage, listAndroidViewerFiles, viewerImageAsPng } from './viewerFiles';
import { applyCsrfHeader, withQueryParams } from '../../api/client';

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

export function WhatsAppWebTools({ viewerId, controller, imageClipboard, android, surface }: {
  viewerId: string;
  controller: boolean;
  imageClipboard: boolean;
  android: boolean;
  surface: HTMLElement | null;
}) {
  const [error, setError] = useState('');
  function run(action: () => Promise<unknown>) {
    setError('');
    void action().catch(problem => setError(problem instanceof Error ? problem.message : 'Viewer action failed.'));
  }

  async function copyImage(action: 'screenshot' | 'image') {
    const png = action === 'screenshot' ? screenshot(surface) : fetchImage(viewerId, android);
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        return;
      } catch {
        // Download the same image if the browser declined clipboard access.
      }
    }
    const href = URL.createObjectURL(await png);
    const link = document.createElement('a');
    link.href = href;
    link.download = action === 'image' ? 'whatsapp-image.png' : 'whatsapp-viewer.png';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 30_000);
  }

  return <Popover trigger="click" title="Viewer tools" content={<Space direction="vertical">
    <Button disabled={!controller} icon={<Camera size={16} />} onClick={() => run(() => copyImage('screenshot'))}>Copy screenshot</Button>
    {imageClipboard && <Button disabled={!controller} onClick={() => run(() => copyImage('image'))}>Copy image from WhatsApp</Button>}
    {document.fullscreenEnabled && <Button icon={<Maximize size={16} />} onClick={() => run(async () => {
      if (document.fullscreenElement === surface) await document.exitFullscreen();
      else await surface?.requestFullscreen();
    })}>Fullscreen</Button>}
    {error && <Alert tone="warning" title={error} />}
  </Space>}><Button variant="text" size="small" aria-label="Viewer tools" icon={<Settings size={16} />} /></Popover>;
}

async function fetchImage(viewerId: string, android: boolean): Promise<Blob> {
  if (android) {
    const { downloads } = await listAndroidViewerFiles(viewerId);
    const image = downloads.find(file => file.viewerId === viewerId && file.ready && isViewerImage(file.name));
    if (!image) throw new Error('Share an image to WhatsApp Remote from Android first.');
    return viewerImageAsPng(await downloadViewerFile(viewerId, image.id));
  }
  const headers = viewerHeaders(viewerId, { 'content-type': 'application/json' });
  applyCsrfHeader(headers);
  const response = await fetch(route, {
    method: 'POST', headers, credentials: 'same-origin', cache: 'no-store',
    body: JSON.stringify({ viewerId, action: 'image' })
  });
  if (!response.ok) throw new Error('Copy an image in WhatsApp first.');
  return response.blob();
}

async function screenshot(surface: HTMLElement | null): Promise<Blob> {
  const video = surface?.querySelector<HTMLVideoElement>('video.decoded');
  const image = surface?.querySelector<HTMLImageElement>('img.whatsapp-web-frame');
  const source = video?.videoWidth ? video : image;
  if (!source) throw new Error('Wait for a viewer frame before taking a screenshot.');
  const canvas = document.createElement('canvas');
  canvas.width = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
  canvas.height = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context || !canvas.width || !canvas.height) throw new Error('Screenshot unavailable.');
  context.drawImage(source, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Screenshot unavailable.')), 'image/png');
  });
}
