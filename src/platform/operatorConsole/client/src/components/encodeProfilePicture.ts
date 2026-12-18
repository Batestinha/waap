// The account bridge accepts at most 375,000 decoded bytes (500,000 base64 characters).
export function encodeProfilePicture(canvas: Pick<HTMLCanvasElement, "toDataURL">) {
  const prefix = 'data:image/jpeg;base64,';
  for (const quality of [0.92, 0.86, 0.8, 0.7, 0.55, 0.4]) {
    const url = canvas.toDataURL('image/jpeg', quality);
    if (url.startsWith(prefix) && url.length > prefix.length && url.length <= prefix.length + 500_000) return url;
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
