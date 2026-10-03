import type { DownloadedMedia } from './transportTypes';

const MAX_PROFILE_PICTURE_BYTES = 2 * 1024 * 1024;

export async function downloadProfilePictureUrl(url: string | undefined): Promise<DownloadedMedia | null> {
  if (!url?.trim()) {
    return null;
  }
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) {
    return null;
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PROFILE_PICTURE_BYTES) {
    return null;
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0 || buffer.length > MAX_PROFILE_PICTURE_BYTES) {
    return null;
  }
  return {
    mimeType: response.headers.get('content-type')?.split(';', 1)[0]?.trim() || 'image/jpeg',
    buffer
  };
}
