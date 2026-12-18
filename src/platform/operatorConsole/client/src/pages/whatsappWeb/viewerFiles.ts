import { withQueryParams } from '../../api/client';
import type { WhatsAppWebStatus } from '../../types';
import { viewerApi, viewerHeaders } from './viewerConnection';

export function listAndroidViewerFiles(viewerId: string) {
  return viewerApi<NonNullable<WhatsAppWebStatus['files']>>(viewerId,
    withQueryParams('/api/v1/whatsapp-web/files/android', { viewerId }), { method: 'GET' });
}

export function isViewerImage(name: string): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(name);
}

export async function downloadViewerFile(viewerId: string, id: string): Promise<Blob> {
  const response = await fetch(withQueryParams('/api/v1/whatsapp-web/files/download', { viewerId, id }), {
    headers: viewerHeaders(viewerId), credentials: 'same-origin', cache: 'no-store'
  });
  if (!response.ok) throw new Error('This download is unavailable.');
  return response.blob();
}

export async function viewerImageAsPng(blob: Blob): Promise<Blob> {
  const image = await createImageBitmap(blob);
  try {
    if (image.width * image.height > 16_000_000) throw new Error('Image is too large to copy.');
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image could not be copied.');
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(png =>
      png ? resolve(png) : reject(new Error('Image could not be copied.')), 'image/png'));
  } finally { image.close(); }
}
