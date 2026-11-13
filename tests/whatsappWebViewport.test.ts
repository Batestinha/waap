import { describe, expect, it } from 'vitest';
import { browserViewportForDisplay } from '../src/platform/operatorConsole/whatsappWebViewport';
import { remotePoint } from '../src/platform/operatorConsole/client/src/pages/whatsappWeb/remoteInput';

describe('WhatsApp Web viewport and input coordinates', () => {
  it('uses native phone dimensions, with an explicit desktop override and fallback', () => {
    expect(browserViewportForDisplay({width:380,height:780})).toEqual({width:380,height:780,deviceScaleFactor:2});
    expect(browserViewportForDisplay({width:380,height:780,layout:'desktop'})).toEqual({width:1280,height:2160,deviceScaleFactor:1});
    expect(browserViewportForDisplay({width:380,height:780}, true)).toEqual({width:1280,height:2160,deviceScaleFactor:1});
    expect(browserViewportForDisplay({width:1600,height:900})).toEqual({width:1600,height:900,deviceScaleFactor:1});
    expect(browserViewportForDisplay({width:1000,height:700,layout:'phone'})).toEqual({width:760,height:700,deviceScaleFactor:2});
  });

  it('maps a high-density image to CSS coordinates and ignores the letterbox', () => {
    const box = {left:10,top:20,width:400,height:400};
    const viewport = {width:380,height:760};
    expect(remotePoint(box,viewport,{x:210,y:220})).toEqual({x:190,y:380});
    expect(remotePoint(box,viewport,{x:15,y:220})).toBeNull();
    expect(remotePoint(box,viewport,{x:210,y:430})).toBeNull();
    expect(remotePoint({...box,width:0},viewport,{x:210,y:220})).toBeNull();
  });
});
