export interface RemotePoint { x: number; y: number }

/** object-fit:contain can letterbox the frame; CDP expects CSS pixels, not JPEG pixels. */
export function remotePoint(
  box: { left: number; top: number; width: number; height: number },
  viewport: { width: number; height: number },
  client: RemotePoint,
  raster = viewport
): RemotePoint | null {
  if (box.width <= 0 || box.height <= 0 || viewport.width <= 0 || viewport.height <= 0 || raster.width <= 0 || raster.height <= 0) return null;
  const scale = Math.min(box.width / raster.width, box.height / raster.height);
  const x = (client.x - box.left - (box.width - raster.width * scale) / 2) / scale;
  const y = (client.y - box.top - (box.height - raster.height * scale) / 2) / scale;
  if (x < 0 || y < 0 || x >= raster.width || y >= raster.height) return null;
  return { x: x * viewport.width / raster.width, y: y * viewport.height / raster.height };
}
