import { describe, expect, it } from 'vitest';
import { centeredSquare, squareCrop } from '../src/platform/operatorConsole/client/src/pages/whatsapp/photoGeometry';

describe('sticker crop', () => {
  it('centres the square and limits it to image bounds in both drag directions', () => {
    expect(centeredSquare(480, 280)).toEqual({ x: 100, y: 0, width: 280, height: 280 });
    expect(centeredSquare(280, 480)).toEqual({ x: 0, y: 100, width: 280, height: 280 });
    expect(squareCrop({ x: 100, y: 100 }, { x: 400, y: 350 }, 480, 280)).toEqual({ x: 100, y: 100, width: 180, height: 180 });
    expect(squareCrop({ x: 100, y: 230 }, { x: -40, y: 50 }, 480, 280)).toEqual({ x: 0, y: 130, width: 100, height: 100 });
  });
});
