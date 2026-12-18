import { describe, expect, it } from 'vitest';
import { browserViewportForDisplay } from '../src/platform/operatorConsole/whatsappWebViewport';
import { remotePoint } from '../src/platform/operatorConsole/client/src/pages/whatsappWeb/remoteInput';

describe('WhatsApp Web viewport and input coordinates', () => {
  it.each([
    [284, 234, 'phone'], [338, 288, 'phone'], [378, 738, 'phone'],
    [758, 872, 'phone'], [638, 358, 'desktop'], [962, 568, 'desktop'],
    [1404, 914, 'desktop'], [1000, 700, 'phone'], [1600, 900, 'auto']
  ] as const)('renders %s × %s (%s) without scaling or changing its aspect ratio', (width, height, layout) => {
    expect(browserViewportForDisplay({width,height,layout})).toEqual({width,height,deviceScaleFactor:width <= 760 ? 2 : 1});
    expect(browserViewportForDisplay({width,height,layout}, true)).toEqual({width,height,deviceScaleFactor:1});
  });

  it('maps a high-density image to CSS coordinates and ignores the letterbox', () => {
    const box = {left:10,top:20,width:400,height:400};
    const viewport = {width:380,height:760};
    expect(remotePoint(box,viewport,{x:210,y:220})).toEqual({x:190,y:380});
    expect(remotePoint(box,viewport,{x:15,y:220})).toBeNull();
    expect(remotePoint(box,viewport,{x:210,y:430})).toBeNull();
    expect(remotePoint({...box,width:0},viewport,{x:210,y:220})).toBeNull();
  });

  it('uses the same Web input coordinates before and after the high-density video starts', () => {
    const box = { left: 10, top: 20, width: 400, height: 400 };
    const viewport = { width: 380, height: 760 };
    const video = { width: 760, height: 1520 };
    expect(remotePoint(box, viewport, { x: 210, y: 220 }, video)).toEqual({ x: 190, y: 380 });
    expect(remotePoint(box, viewport, { x: 15, y: 220 }, video)).toBeNull();
  });

  it('maps a scaled video to the unscaled Web viewport using the decoded letterbox', () => {
    const box = { left: 10, top: 20, width: 600, height: 600 };
    const viewport = { width: 1482, height: 1176 };
    const video = { width: 1002, height: 794 };
    const point = remotePoint(box, viewport, { x: 310, y: 320 }, video);
    expect(point?.x).toBeCloseTo(741);
    expect(point?.y).toBeCloseTo(588);
    expect(remotePoint(box, viewport, { x: 310, y: 44 }, video)).toBeNull();
  });
});
