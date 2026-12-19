export type Point = { x: number; y: number };
export type CropRect = Point & { width: number; height: number };

export function cropRectangle(start: Point, end: Point, width: number, height: number): CropRect {
  const x = Math.min(width - 1, Math.max(0, Math.round(Math.min(start.x, end.x))));
  const y = Math.min(height - 1, Math.max(0, Math.round(Math.min(start.y, end.y))));
  return { x, y, width: Math.min(width - x, Math.max(1, Math.round(Math.max(start.x, end.x)) - x)),
    height: Math.min(height - y, Math.max(1, Math.round(Math.max(start.y, end.y)) - y)) };
}

export function rotateClockwise(width: number, height: number) {
  return { width: height, height: width, transform: [0, 1, -1, 0, height, 0] as const };
}
