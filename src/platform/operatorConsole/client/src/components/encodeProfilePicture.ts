// Leave room for the JSON envelope on standard 64 KiB console routes.
export const compactPictureLimit = 60_000;
export const accountPictureLimit = 500_000;
const prefix = 'data:image/jpeg;base64,';

export function encodeProfilePicture(canvas: Pick<HTMLCanvasElement, 'toDataURL'>, maxBase64: number) {
  for (const quality of [0.92, 0.86, 0.8, 0.7, 0.55, 0.4]) {
    const url = canvas.toDataURL('image/jpeg', quality);
    if (!url.startsWith(prefix) || url.length === prefix.length) throw new Error('Invalid JPEG output.');
    if (url.length <= prefix.length + maxBase64) return url;
  }
  return null;
}

export function preparePicture(source: HTMLCanvasElement, maxBase64: number) {
  // Always downsample from the original preview so retries never compound JPEG losses.
  for (const size of [source.width, 480, 360, 256, 192]) {
    const canvas = size === source.width ? source : document.createElement('canvas');
    if (canvas !== source) {
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, 0, 0, size, size);
    }
    const url = encodeProfilePicture(canvas, maxBase64);
    if (url) return { url, base64: url.slice(prefix.length) };
  }
  throw new Error('Could not prepare this picture.');
}

// At minimum zoom the diagonal fits inside the circular mask with a small safety margin.
// The midpoint fills the square. Above it, allow up to 3x magnification.
export function pictureFrame(image: { width: number; height: number }, size: number, zoom: number, x: number, y: number) {
  const fit = size * 0.96 / Math.hypot(image.width, image.height);
  const fill = size / Math.min(image.width, image.height);
  const scale = zoom < 50 ? fit * Math.pow(fill / fit, zoom / 50) : fill * Math.pow(3, (zoom - 50) / 50);
  const width = image.width * scale;
  const height = image.height * scale;
  const offset = (length: number, position: number) =>
    (size - length) / 2 + Math.abs(size - length) * (position - 50) / 100;
  return { left: offset(width, x), top: offset(height, y), width, height };
}
