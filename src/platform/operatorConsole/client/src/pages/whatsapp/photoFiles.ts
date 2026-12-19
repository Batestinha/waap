import type { CropRect } from './photoGeometry';

export const standardPhotoSide = 1600;
export const hdPhotoSide = 4096;
export const albumMemberBytes = 8 * 1024 * 1024;

export function photoSize(width: number, height: number, longestSide: number) {
  const scale = Math.min(1, longestSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export function photoCanvas(width: number, height: number, willReadFrequently = false) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently });
  if (!context) throw new Error('Canvas is unavailable.');
  return { canvas, context };
}

export function freeCanvas(canvas: HTMLCanvasElement) {
  canvas.width = canvas.height = 0;
}

function drawPhoto(source: CanvasImageSource, width: number, height: number, longestSide: number, willReadFrequently: boolean) {
  const size = photoSize(width, height, longestSide);
  const { canvas, context } = photoCanvas(size.width, size.height, willReadFrequently);
  try {
    context.drawImage(source, 0, 0, size.width, size.height);
    return canvas;
  } catch (error) {
    freeCanvas(canvas);
    throw error;
  }
}

export async function decodePhoto(file: File, longestSide: number, willReadFrequently = false) {
  const bitmap = typeof createImageBitmap === 'function'
    ? await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => undefined)
    : undefined;
  if (bitmap) {
    try {
      return drawPhoto(bitmap, bitmap.width, bitmap.height, longestSide, willReadFrequently);
    } finally {
      bitmap.close();
    }
  }
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    image.src = url;
    await image.decode();
    return drawPhoto(image, image.naturalWidth, image.naturalHeight, longestSide, willReadFrequently);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function encodePhoto(canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg', quality?: number) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not encode photo.')), type, quality);
  });
}

function hasTransparency(canvas: HTMLCanvasElement) {
  const context = canvas.getContext('2d')!;
  for (let y = 0; y < canvas.height; y += 32) {
    const { data } = context.getImageData(0, y, canvas.width, Math.min(32, canvas.height - y));
    for (let index = 3; index < data.length; index += 4) {
      if (data[index] !== 255) return true;
    }
  }
  return false;
}

export async function preparePhoto(file: File, hd: boolean) {
  const pngInput = file.type === 'image/png';
  // Scan the output at full size so an extra downscale cannot erase a lone transparent pixel.
  const canvas = await decodePhoto(file, hd ? hdPhotoSide : standardPhotoSide, pngInput);
  try {
    const name = file.name.replace(/\.[^.]+$/, '') || 'photo';
    if (pngInput && hasTransparency(canvas)) {
      const png = await encodePhoto(canvas, 'image/png');
      if (png.size <= albumMemberBytes) return new File([png], name + '.png', { type: png.type });
    }
    const context = canvas.getContext('2d')!;
    context.globalCompositeOperation = 'destination-over';
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    let jpeg = await encodePhoto(canvas, 'image/jpeg', hd ? 0.9 : 0.82);
    for (const quality of [0.72, 0.55, 0.4]) {
      if (jpeg.size <= albumMemberBytes) break;
      jpeg = await encodePhoto(canvas, 'image/jpeg', quality);
    }
    return new File([jpeg], name + '.jpg', { type: jpeg.type });
  } finally {
    freeCanvas(canvas);
  }
}

export function paintStickerPreview(canvas: HTMLCanvasElement, source: HTMLCanvasElement, crop: CropRect, outline: boolean) {
  const side = 512;
  canvas.width = canvas.height = side;
  const context = canvas.getContext('2d')!;
  const sticker = photoCanvas(side, side);
  try {
    sticker.context.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, side, side);
    if (outline) {
      for (let angle = 0; angle < 16; angle++) {
        const radians = angle * Math.PI / 8;
        context.drawImage(sticker.canvas, Math.round(6 * Math.cos(radians)), Math.round(6 * Math.sin(radians)));
      }
      context.globalCompositeOperation = 'source-in';
      context.fillStyle = '#fff';
      context.fillRect(0, 0, side, side);
      context.globalCompositeOperation = 'source-over';
    }
    context.drawImage(sticker.canvas, 0, 0);
  } finally {
    freeCanvas(sticker.canvas);
  }
}
