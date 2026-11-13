export interface RemotePoint { x: number; y: number }

/** object-fit:contain can letterbox the frame; CDP expects CSS pixels, not JPEG pixels. */
export function remotePoint(
  box: { left: number; top: number; width: number; height: number },
  viewport: { width: number; height: number },
  client: RemotePoint
): RemotePoint | null {
  if (box.width <= 0 || box.height <= 0 || viewport.width <= 0 || viewport.height <= 0) return null;
  const scale = Math.min(box.width / viewport.width, box.height / viewport.height);
  const x = (client.x - box.left - (box.width - viewport.width * scale) / 2) / scale;
  const y = (client.y - box.top - (box.height - viewport.height * scale) / 2) / scale;
  if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) return null;
  return { x, y };
}
