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


export function squareCrop(start: Point, end: Point, width: number, height: number): CropRect {
  const x = Math.max(0, Math.min(width, Math.round(start.x)));
  const y = Math.max(0, Math.min(height, Math.round(start.y)));
  const left = end.x < x || x === width;
  const up = end.y < y || y === height;
  const side = Math.max(1, Math.min(left ? x : width - x, up ? y : height - y,
    Math.round(Math.max(Math.abs(end.x - x), Math.abs(end.y - y)))));
  return { x: Math.max(0, x - (left ? side : 0)), y: Math.max(0, y - (up ? side : 0)), width: side, height: side };
}

export function centeredSquare(width: number, height: number): CropRect {
  const side = Math.min(width, height);
  return { x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), width: side, height: side };
}
