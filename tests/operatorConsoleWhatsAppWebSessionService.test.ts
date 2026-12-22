import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperatorConsoleWhatsAppWebSessionService, type WhatsAppWebStatus } from '../src/platform/operatorConsole/whatsappWebSessionService';
import { readWhatsAppWebWid, StaleControlError } from '../src/platform/operatorConsole/whatsappWebEngine';
import { browserViewportForDisplay } from '../src/platform/operatorConsole/whatsappWebViewport';

describe('OperatorConsoleWhatsAppWebSessionService', () => {
  const temporaryRoots: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of temporaryRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function browserFixture() {
    const root = mkdtempSync(path.join(tmpdir(), 'wabp-browser-test-'));
    temporaryRoots.push(root);
    const db = whatsappWebDbFixture({ localAuthPaths: { 'session-a': root } });
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);
    const cdp = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method?: string) => method === 'Page.getFrameTree' ? {frameTree:{frame:{id:'main-frame'}}} : undefined),
      detach: vi.fn(async () => undefined)
    });
    const page = Object.assign(new EventEmitter(), {
      setViewport: vi.fn(async () => undefined),
      goto: vi.fn(async (): Promise<void> => undefined),
      url: vi.fn(() => 'https://web.whatsapp.com/'),
      createCDPSession: vi.fn(async () => cdp),
      mouse: {
        move: vi.fn(async () => undefined),
        down: vi.fn(async () => undefined),
        up: vi.fn(async () => undefined),
        click: vi.fn(async () => undefined)
      }
    });
    const browser = Object.assign(new EventEmitter(), {
      pages: vi.fn(async () => [page]),
      userAgent: vi.fn(async () => 'Chrome/151.0.0.0'),
      version: vi.fn(async () => 'Chrome/151.0.0.0'),
      close: vi.fn(async () => { browser.emit('disconnected'); }),
      defaultBrowserContext: vi.fn(() => ({ overridePermissions: vi.fn(async () => undefined) }))
    });
    const launch = vi.spyOn(puppeteer, 'launch').mockResolvedValue(browser as never);
    return { service, db, page, browser, cdp, launch, root };
  }

  it('seeds the JPEG preview when the newly opened page has no screencast frame', async () => {
    const { service, cdp } = browserFixture();
    const original = cdp.send.getMockImplementation();
    cdp.send.mockImplementation(async (method?: string) =>
      method === 'Page.captureScreenshot' ? { data: 'cHJldmlldw==' } as never : original?.(method));
    await service.start({ whatsAppSessionId: 'session-a' });
    expect(laneOf(service).lastFrame?.dataUrl).toBe('data:image/jpeg;base64,cHJldmlldw==');
    await service.shutdown();
  });

  it.each(['engine resize', 'viewer resize'])('keeps Web startup to one screencast while handling an overlapping %s', async resizeKind => {
    const { service, cdp, page } = browserFixture();
    let finishSetup!: () => void;
    let active = false;
    const original = cdp.send.getMockImplementation();
    cdp.send.mockImplementation(async (method?: string) => {
      if (method === 'Page.setInterceptFileChooserDialog') {
        return new Promise<undefined>(resolve => { finishSetup = () => resolve(undefined); });
      }
      if (method === 'Page.startScreencast') {
        if (active) throw new Error('Protocol error (Page.startScreencast): Screencast is already active');
        active = true;
      }
      if (method === 'Page.stopScreencast') active = false;
      return original?.(method);
    });

    const opening = service.start({ whatsAppSessionId: 'session-a', display: 'web' }, 'manual', { width: 900, height: 640 });
    const settled = opening.then(() => null, error => error);
    try {
      await vi.waitFor(() => expect(finishSetup).toBeTypeOf('function'));
      const viewport = { width: 1000, height: 700, layout: 'desktop' };
      let resizing: Promise<unknown>;
      if (resizeKind === 'engine resize') {
        resizing = laneOf(service).engine.setViewport(viewport);
        await resizing;
      } else {
        (service as any).viewers.set('desktop', { viewerId: 'desktop', display: 'web', whatsAppSessionId: 'session-a', surface: 'page', viewport: {}, send: vi.fn() });
        resizing = service.dispatchInput({ viewerId: 'desktop', kind: 'resize', ...viewport });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      finishSetup();
      expect(await settled).toBeNull();
      await resizing;
      const commands = cdp.send.mock.calls.map(([method]) => method).filter(method => method?.endsWith('Screencast'));
      expect(commands).toEqual(resizeKind === 'engine resize'
        ? ['Page.startScreencast'] : ['Page.startScreencast', 'Page.stopScreencast', 'Page.startScreencast']);
      expect(page.setViewport).toHaveBeenLastCalledWith({ width: 1000, height: 700, deviceScaleFactor: 1 });
    } finally {
      finishSetup?.();
      await settled;
      await service.shutdown();
    }
  });

  it.each([
    ['Backspace', 'Backspace', 8, 0], ['a', 'KeyA', 65, 2],
    ['ArrowLeft', 'ArrowLeft', 37, 0], ['Tab', 'Tab', 9, 0]
  ])('forwards editing key %s with its Chromium virtual key', async (key, code, virtualKey, modifiers) => {
    const { service, cdp } = browserFixture();
    await service.start({ whatsAppSessionId: 'session-a' });
    await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'desktop', mode: 'interactive' });
    for (const type of ['down', 'up']) {
      await service.dispatchInput({ viewerId: 'desktop', kind: 'key', type, key, code, modifiers });
      expect(cdp.send).toHaveBeenLastCalledWith('Input.dispatchKeyEvent', {
        type: type === 'up' ? 'keyUp' : 'keyDown', key, code, modifiers, windowsVirtualKeyCode: virtualKey
      });
    }
    await service.shutdown();
  });

  it('dispatches native touch with finger timing and cancels it on controller handoff', async () => {
    const { service, cdp } = browserFixture();
    await service.start({ whatsAppSessionId: 'session-a' });
    await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'phone', mode: 'interactive' });
    await expect(service.dispatchInput({viewerId:'other',kind:'touch',type:'start',x:10,y:20,elapsed:0})).resolves.toEqual({accepted:false});
    await service.dispatchInput({viewerId:'phone',kind:'touch',type:'start',x:100,y:600,elapsed:0});
    await service.dispatchInput({viewerId:'phone',kind:'touch',type:'move',x:100,y:300,elapsed:150});
    const events = cdp.send.mock.calls.filter(c => c[0] === 'Input.dispatchTouchEvent') as any[];
    expect(events[0][1]).toMatchObject({type:'touchStart',touchPoints:[{x:100,y:600,id:0}]});
    expect(events[1][1]).toMatchObject({type:'touchMove',touchPoints:[{x:100,y:300,id:0}]});
    await service.dispatchInput({viewerId:'phone',kind:'touch',type:'end',elapsed:180,samples:[{x:100,y:280,elapsed:160},{x:100,y:260,elapsed:175}]});
    const ending = cdp.send.mock.calls.filter(c => c[0] === 'Input.dispatchTouchEvent').slice(-3) as any[];
    expect(ending.map(c=>c[1].type)).toEqual(['touchMove','touchMove','touchEnd']);
    expect(ending[1][1].timestamp - ending[0][1].timestamp).toBeCloseTo(0.015,4);
    expect(ending[2][1].timestamp - ending[1][1].timestamp).toBeCloseTo(0.005,4);
    await expect(service.dispatchInput({viewerId:'phone',kind:'touch',type:'move',x:100,y:290,elapsed:100})).resolves.toEqual({accepted:false});
    await service.dispatchInput({viewerId:'phone',kind:'touch',type:'start',x:100,y:600,elapsed:0});
    await service.setControl({ whatsAppSessionId:'session-a',viewerId:'desktop',mode:'interactive' });
    expect(cdp.send).toHaveBeenLastCalledWith('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
    await expect(service.dispatchInput({viewerId:'phone',kind:'touch',type:'end',elapsed:160})).resolves.toEqual({accepted:false});
    await expect(service.dispatchInput({viewerId:'desktop',kind:'touch',type:'move',x:50,y:50,elapsed:10})).resolves.toEqual({accepted:false});
    await service.shutdown();
  });

  it('releases a drag held by the old controller and drops its late release', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { service, cdp } = browserFixture();
      await service.start({ whatsAppSessionId: 'session-a' });
      await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'phone', mode: 'interactive' });
      await service.dispatchInput({ viewerId: 'phone', kind: 'mouse', type: 'down', x: 10, y: 10, button: 'left', buttons: 1, clickCount: 1 });
      await service.dispatchInput({ viewerId: 'phone', kind: 'mouse', type: 'move', x: 40, y: 10, button: 'left', buttons: 1 });
      // The release waits for a minimum hold; control moves during that wait.
      const up = service.dispatchInput({ viewerId: 'phone', kind: 'mouse', type: 'up', x: 90, y: 10, button: 'left', buttons: 0, clickCount: 1 });
      await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'desktop', mode: 'interactive' });
      const mouse = () => cdp.send.mock.calls.filter(call => call[0] === 'Input.dispatchMouseEvent').map(call => (call as unknown[])[1] as { type: string; x: number });
      expect(mouse().map(event => event.type)).toEqual(['mousePressed', 'mouseMoved', 'mouseReleased']);
      expect(mouse()[2]).toMatchObject({ x: 40, buttons: 0 });
      await up;
      expect(mouse()).toHaveLength(3);
      await expect(service.dispatchInput({ viewerId: 'phone', kind: 'mouse', type: 'move', x: 60, y: 10, button: 'left', buttons: 1 })).resolves.toEqual({ accepted: false });
      expect(mouse()).toHaveLength(3);
      await service.shutdown();
    } finally { vi.useRealTimers(); }
  });

  it('rejects a screenshot that finishes after control changes', async () => {
    const { service, cdp, page } = browserFixture();
    await service.start({ whatsAppSessionId: 'session-a' });
    // As if the viewer sidecar's browser had media devices.
    Object.assign(laneOf(service).engine, { media: true, instance: 'fixture' });
    cdp.send.mockImplementation(async (method?: string) => method === 'Browser.getWindowForTarget' ? { windowId: 1 } as never : undefined);
    for (const viewerId of ['desktop', 'phone']) {
      (service as any).viewers.set(viewerId, { viewerId, display: 'web', whatsAppSessionId: 'session-a', surface: 'page',
        viewport: { width: 1280, height: 900, layout: 'desktop' }, send: vi.fn() });
    }
    await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'desktop', mode: 'interactive' });
    const earlier = laneOf(service).epoch as number;
    let finish!: (image: Uint8Array) => void;
    const screenshot = vi.fn(() => new Promise<Uint8Array>(resolve => { finish = resolve; }));
    Object.assign(page, { screenshot });
    const capture = service.integration('desktop', { action: 'screenshot' });
    const rejected = expect(capture).rejects.toMatchObject({ statusCode: 403 });
    await vi.waitFor(() => expect(screenshot).toHaveBeenCalled());
    await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'phone', mode: 'interactive' });
    finish(new Uint8Array([0]));
    await rejected;
    const engine = laneOf(service).engine;
    await expect(engine.action(earlier, 'desktop', { action: 'screenshot' })).rejects.toBeInstanceOf(StaleControlError);
    await expect(engine.input(earlier, { kind: 'key', type: 'down', key: 'a', code: 'KeyA' })).resolves.toEqual({ accepted: false });
    expect(screenshot).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });

  it('preserves the distinction between hover and a held mouse button', async () => {
    const { service, cdp } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'});
    await service.setControl({whatsAppSessionId:'session-a',viewerId:'desktop',mode:'interactive'});
    for (const [button,buttons] of [['none',0],['left',1],['right',2]] as const) {
      await service.dispatchInput({viewerId:'desktop',kind:'mouse',type:'move',x:30,y:40,button,buttons});
      expect(cdp.send).toHaveBeenLastCalledWith('Input.dispatchMouseEvent', expect.objectContaining({
        type: 'mouseMoved', x: 30, y: 40, button, buttons, modifiers: 0
      }));
    }
    await service.shutdown();
  });

  it('keeps a stale hover from cancelling the click and holds a fast release', async () => {
    const { service, cdp, page } = browserFixture();
    await service.start({ whatsAppSessionId: 'session-a' });
    await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'desktop', mode: 'interactive' });
    await service.dispatchInput({ viewerId: 'desktop', kind: 'mouse', type: 'down', x: 180, y: 274, button: 'left', buttons: 1, clickCount: 1 });
    await service.dispatchInput({ viewerId: 'desktop', kind: 'mouse', type: 'move', x: 181, y: 274, button: 'none', buttons: 0, clickCount: 0 });
    await service.dispatchInput({ viewerId: 'desktop', kind: 'mouse', type: 'up', x: 180, y: 274, button: 'left', buttons: 0, clickCount: 1 });
    const events = cdp.send.mock.calls.filter(call => call[0] === 'Input.dispatchMouseEvent').map(call => (call as unknown[])[1]);
    expect(events).toEqual([]);
    expect(page.mouse.move).toHaveBeenCalledWith(180, 274);
    expect(page.mouse.click).toHaveBeenCalledWith(180, 274, { delay: 40, button: 'left', clickCount: 1 });
    await service.shutdown();
  });

  it.each(['close', 'error'])('detaches a viewer and stream listeners on response %s', async (event) => {
    const { service } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'});
    const request = {query:{viewerId:'phone',whatsAppSessionId:'session-a'},raw:new EventEmitter()};
    const raw = Object.assign(new EventEmitter(), {writeHead:vi.fn(),write:vi.fn().mockReturnValue(false),destroyed:false,writableEnded:false});
    await service.stream(request as never, {hijack:vi.fn(),raw} as never);
    expect((service as any).viewers.size).toBe(1);
    raw.emit(event);
    expect((service as any).viewers.size).toBe(0);
    expect(raw.listenerCount('drain')).toBe(0);
    expect(raw.listenerCount('close')).toBe(0);
    expect(raw.listenerCount('error')).toBe(0);
    expect(request.raw.listenerCount('close')).toBe(0);
    await service.shutdown();
  });

  it('cleans up a hijacked stream when its initial status fails', async () => {
    const { service } = browserFixture();
    vi.spyOn(service,'getSettings').mockRejectedValueOnce(new Error('database unavailable'));
    const request = {query:{viewerId:'phone',whatsAppSessionId:'session-a'},raw:new EventEmitter()};
    const raw = Object.assign(new EventEmitter(), {writeHead:vi.fn(),write:vi.fn(),end:vi.fn(),destroyed:false,writableEnded:false});
    await expect(service.stream(request as never,{hijack:vi.fn(),raw} as never)).rejects.toThrow('database unavailable');
    expect((service as any).viewers.size).toBe(0);
    expect(raw.end).toHaveBeenCalledOnce();
    expect(raw.listenerCount('drain')).toBe(0);
    expect(raw.listenerCount('close')).toBe(0);
    expect(request.raw.listenerCount('close')).toBe(0);
    await service.shutdown();
  });

  it('does not send an older stopped status after a running status on the same stream', async () => {
    const { service } = browserFixture();
    const running = await service.start({ whatsAppSessionId: 'session-a' });
    const internal = service as unknown as {
      viewerStatus(): Promise<WhatsAppWebStatus>;
      broadcastStatus(): void;
    };
    let finishInitial!: (status: WhatsAppWebStatus) => void;
    const oldStatus = new Promise<WhatsAppWebStatus>(resolve => { finishInitial = resolve; });
    const status = vi.spyOn(internal, 'viewerStatus').mockReturnValueOnce(oldStatus).mockResolvedValue(running);
    const request = { query: { viewerId: 'phone', whatsAppSessionId: 'session-a' }, raw: new EventEmitter() };
    const raw = Object.assign(new EventEmitter(), { writeHead: vi.fn(), write: vi.fn().mockReturnValue(true) });
    const stream = service.stream(request as never, { hijack: vi.fn(), raw } as never);
    try {
      await vi.waitFor(() => expect(status).toHaveBeenCalledOnce());
      internal.broadcastStatus();
      const sent = () => raw.write.mock.calls.map(([message]) => message as string).filter(message => message.startsWith('event: status'));
      await vi.waitFor(() => expect(sent()).toHaveLength(1));
      expect(sent()[0]).toContain('"state":"running"');
      finishInitial({ ...running, state: 'stopped', running: false });
      await stream;
      expect(sent().some(message => message.includes('"state":"stopped"'))).toBe(false);
    } finally {
      finishInitial(running);
      await stream;
      request.raw.emit('close');
      await service.shutdown();
    }
  });

  it('uses the controller viewport and restores the largest viewer on release', async () => {
    const { service, page } = browserFixture();
    await service.start({ whatsAppSessionId: 'session-a' });
    const viewers = (service as any).viewers;
    viewers.set('large', { viewerId:'large', display: 'web', whatsAppSessionId:'session-a', surface:'page', viewport:{width:1600,height:900}, send:vi.fn() });
    viewers.set('phone', { viewerId:'phone', display: 'web', whatsAppSessionId:'session-a', surface:'overlay', viewport:{width:380,height:780,layout:'phone'}, send:vi.fn() });
    await service.setControl({whatsAppSessionId:'session-a', viewerId:'phone', mode:'interactive'});
    expect(page.setViewport).toHaveBeenLastCalledWith({width:380,height:780,deviceScaleFactor:2});
    await service.dispatchInput({viewerId:'large',kind:'resize',width:1800,height:1000});
    expect(page.setViewport).toHaveBeenLastCalledWith({width:380,height:780,deviceScaleFactor:2});
    await service.setControl({whatsAppSessionId:'session-a', viewerId:'phone', mode:'view_only'});
    expect(page.setViewport).toHaveBeenLastCalledWith({width:1800,height:1000,deviceScaleFactor:1});
    await service.shutdown();
  });

  it('uses WhatsApp Back only for the controller and closes the navigation rail before Escape', async () => {
    const { service, cdp } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'});
    await service.setControl({whatsAppSessionId:'session-a',viewerId:'phone',mode:'interactive'});
    const closeNavigation = vi.spyOn(laneOf(service).engine.compactAdapter,'closeNavigation').mockResolvedValue(true);
    await expect(service.dispatchInput({viewerId:'outsider',kind:'compactBack'})).resolves.toEqual({accepted:false});
    expect(closeNavigation).not.toHaveBeenCalled();
    cdp.send.mockClear();
    await expect(service.dispatchInput({viewerId:'phone',kind:'compactBack'})).resolves.toEqual({accepted:true});
    expect(cdp.send).not.toHaveBeenCalledWith('Input.dispatchKeyEvent',expect.anything());
    closeNavigation.mockResolvedValue(false);
    await service.dispatchInput({viewerId:'phone',kind:'compactBack'});
    expect(cdp.send).toHaveBeenCalledWith('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
    expect(cdp.send).toHaveBeenLastCalledWith('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
    await service.shutdown();
  });

  it('isolates the compact beacon, falls back on anchor loss, and rejects navigation from non-controllers', async () => {
    const { service, cdp, page } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'}, 'manual', {width:380,height:780});
    expect(cdp.send).toHaveBeenCalledWith('Page.addScriptToEvaluateOnNewDocument', expect.objectContaining({worldName:'wabp-whatsapp-compact-v1'}));
    cdp.emit('Runtime.executionContextCreated', {context:{id:7,name:'wabp-whatsapp-compact-v1',auxData:{isDefault:false,frameId:'main-frame'}}});
    const beacon = (context: number, state: string) => cdp.emit('Runtime.bindingCalled', {name:'__wabpCompactHealth',executionContextId:context,payload:JSON.stringify({state,chatOpen:true,navAvailable:true})});
    beacon(99, 'unavailable');
    expect((await service.status()).compactLayout).toBe('loading');
    beacon(7, 'ready');
    expect((await service.status()).compactLayout).toBe('active');
    await expect(service.dispatchInput({viewerId:'outsider',kind:'compactNav'})).resolves.toEqual({accepted:false});
    beacon(7, 'unavailable');
    await vi.waitFor(() => expect(page.setViewport).toHaveBeenLastCalledWith({width:380,height:780,deviceScaleFactor:1}));
    expect((await service.status()).compactLayout).toBe('unavailable');
    await service.shutdown();
  });

  it('keeps a minimized browser connected without letting it size the visible page', async () => {
    const { service, page } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'}, 'manual', {width:380,height:780});
    const viewers = (service as any).viewers;
    viewers.set('page', {viewerId:'page',display: 'web', whatsAppSessionId:'session-a',surface:'page',viewport:{width:960,height:600},send:vi.fn()});
    viewers.set('overlay', {viewerId:'overlay',display: 'web', whatsAppSessionId:'session-a',surface:'overlay',viewport:{width:1400,height:900},send:vi.fn()});
    await service.setControl({viewerId:'overlay',whatsAppSessionId:'session-a',surface:'overlay',mode:'interactive'});
    await service.dispatchInput({viewerId:'overlay',kind:'resize',visible:false});
    expect(page.setViewport).toHaveBeenLastCalledWith({width:960,height:600,deviceScaleFactor:1});
    expect(viewers.has('overlay')).toBe(true);
    await service.dispatchInput({viewerId:'overlay',kind:'resize',visible:true});
    expect(page.setViewport).toHaveBeenLastCalledWith({width:1400,height:900,deviceScaleFactor:1});
    await service.shutdown();
  });

  it('reports frame dimensions in CSS pixels even when the JPEG has twice as many pixels', async () => {
    const { service, cdp } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'}, 'manual', {width:380,height:780});
    cdp.emit('Page.screencastFrame', {data:'AA==',sessionId:1,metadata:{deviceWidth:760,deviceHeight:1560}});
    expect(laneOf(service).lastFrame).toMatchObject({width:380,height:780});
    await service.shutdown();
  });

  it('notifies viewers when a layout toggle changes the remote controls', async () => {
    const { service } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'}, 'manual', {width:380,height:780});
    const send = vi.fn();
    (service as any).viewers.set('phone', {viewerId:'phone',display: 'web', whatsAppSessionId:'session-a',surface:'overlay',viewport:{width:380,height:780,layout:'phone'},send});
    await service.dispatchInput({viewerId:'phone',kind:'resize',width:960,height:600,layout:'desktop'});
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('status', expect.objectContaining({compactLayout:'desktop'})));
    send.mockClear();
    await service.dispatchInput({viewerId:'phone',kind:'resize',width:380,height:780,layout:'phone'});
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('status', expect.objectContaining({compactLayout:'loading'})));
    await service.shutdown();
  });

  it('coalesces a resize burst into one active browser operation and the latest size', async () => {
    const { service, page } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'}, 'manual', {width:380,height:780});
    (service as any).viewers.set('phone', {viewerId:'phone',display: 'web', whatsAppSessionId:'session-a',surface:'overlay',viewport:{width:380,height:780,layout:'phone'},send:vi.fn()});
    await service.setControl({whatsAppSessionId:'session-a',viewerId:'phone',mode:'interactive'});
    page.setViewport.mockClear();
    let release!: () => void;
    page.setViewport.mockImplementationOnce(() => new Promise<undefined>(resolve => { release = () => resolve(undefined); }));
    const first = service.dispatchInput({viewerId:'phone',kind:'resize',width:400,height:700});
    await vi.waitFor(() => expect(page.setViewport).toHaveBeenCalledTimes(1));
    const burst = Array.from({length:100}, (_, i) => service.dispatchInput({viewerId:'phone',kind:'resize',width:410+i,height:710+i}));
    const last = service.dispatchInput({viewerId:'phone',kind:'resize',width:600,height:850});
    expect(page.setViewport).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, ...burst, last]);
    expect(page.setViewport).toHaveBeenCalledTimes(2);
    expect(page.setViewport).toHaveBeenLastCalledWith({width:600,height:850,deviceScaleFactor:2});
    await service.shutdown();
  });

  it('replaces an idle pre-resize frame and keeps the existing input session working', async () => {
    const { service, cdp, launch } = browserFixture();
    await service.start({ whatsAppSessionId: 'session-a' }, 'manual', { width: 380, height: 780 });
    const send = vi.fn();
    (service as any).viewers.set('phone', { viewerId: 'phone', display: 'web', whatsAppSessionId: 'session-a', surface: 'overlay', viewport: { width: 380, height: 780, layout: 'phone' }, send });
    cdp.emit('Page.screencastFrame', { data: 'old-frame', sessionId: 1 });
    send.mockClear();
    // An idle Chromium surface emits no further damage frames until streaming
    // is resumed. A resize must deliver its new image without a user click.
    cdp.send.mockImplementation(async (method) => {
      if (method === 'Page.startScreencast') cdp.emit('Page.screencastFrame', { data: 'resized-frame', sessionId: 2 });
      return undefined;
    });
    await service.dispatchInput({ viewerId: 'phone', kind: 'resize', width: 376, height: 803 });
    expect(send).toHaveBeenCalledWith('frame', expect.objectContaining({
      dataUrl: 'data:image/jpeg;base64,resized-frame', width: 376, height: 803
    }));
    await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'phone', mode: 'interactive' });
    await expect(service.dispatchInput({ viewerId: 'phone', kind: 'insertText', text: 'after resize' })).resolves.toEqual({ accepted: true });
    expect(cdp.send).toHaveBeenLastCalledWith('Input.insertText', { text: 'after resize' });
    expect(launch).toHaveBeenCalledOnce();
    expect(cdp.detach).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('uses the new controller when control changes during an active resize', async () => {
    const { service, page } = browserFixture();
    await service.start({whatsAppSessionId:'session-a'});
    const viewers = (service as any).viewers;
    viewers.set('phone', {viewerId:'phone',display: 'web', whatsAppSessionId:'session-a',surface:'overlay',viewport:{width:380,height:780,layout:'phone'},send:vi.fn()});
    viewers.set('desktop', {viewerId:'desktop',display: 'web', whatsAppSessionId:'session-a',surface:'page',viewport:{width:1600,height:900},send:vi.fn()});
    await service.setControl({whatsAppSessionId:'session-a',viewerId:'phone',mode:'interactive'});
    page.setViewport.mockClear();
    let release!: () => void;
    page.setViewport.mockImplementationOnce(() => new Promise<undefined>(resolve => { release = () => resolve(undefined); }));
    const first = service.dispatchInput({viewerId:'phone',kind:'resize',width:420,height:750});
    await vi.waitFor(() => expect(page.setViewport).toHaveBeenCalledTimes(1));
    const handoff = service.setControl({whatsAppSessionId:'session-a',viewerId:'desktop',mode:'interactive'});
    await vi.waitFor(() => expect(laneOf(service)?.controllerViewerId).toBe('desktop'));
    const staleViewer = service.dispatchInput({viewerId:'phone',kind:'resize',width:450,height:800});
    release();
    await Promise.all([first, handoff, staleViewer]);
    expect(page.setViewport).toHaveBeenCalledTimes(2);
    expect(page.setViewport).toHaveBeenLastCalledWith({width:1600,height:900,deviceScaleFactor:1});
    await service.shutdown();
  });

  it('reports a renderer crash, releases control and stale frames, and retries with the saved profile', async () => {
    const { service, db, page, browser, cdp, launch, root } = browserFixture();
    await service.start({ whatsAppSessionId: 'session-a' });
    const retainedFile = path.join(root, 'operator-console-browser', 'saved-profile');
    writeFileSync(retainedFile, 'retained');
    await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'viewer-a', mode: 'interactive' });
    cdp.emit('Page.screencastFrame', { data: 'AA==', sessionId: 1 });
    expect((await service.status()).lastFrameAt).not.toBeNull();

    page.emit('error', new Error('Page crashed!'));
    // A queued frame from the dead renderer must not repopulate the splash.
    cdp.emit('Page.screencastFrame', { data: 'AA==', sessionId: 2 });
    await expect(service.status({ whatsAppSessionId: 'session-a' })).resolves.toMatchObject({
      state: 'failed', running: false, controllerViewerId: null, interactiveSurface: null,
      lastFrameAt: null, activeWhatsAppSessionId: 'session-a', lastError: expect.stringContaining('crashed')
    });
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(existsSync(retainedFile)).toBe(true);
    await vi.waitFor(() => expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'operator_console.whatsapp_web.failed' })
    })));

    const replacementPage = Object.assign(new EventEmitter(), {
      setViewport: vi.fn(async () => undefined), goto: vi.fn(async () => undefined),
      url: page.url, createCDPSession: page.createCDPSession
    });
    const replacementBrowser = Object.assign(new EventEmitter(), {
      pages: vi.fn(async () => [replacementPage]), userAgent: browser.userAgent,
      version: browser.version, close: vi.fn(async () => undefined)
    });
    launch.mockResolvedValue(replacementBrowser as never);
    await expect(service.start({ whatsAppSessionId: 'session-a' })).resolves.toMatchObject({
      state: 'running', running: true, lastError: null
    });
    page.emit('error', new Error('Late error from previous renderer'));
    await expect(service.status()).resolves.toMatchObject({ state: 'running', lastError: null });
    expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({
      userDataDir: path.join(root, 'operator-console-browser'),
      args: expect.arrayContaining(['--force-dark-mode'])
    }));
    expect(existsSync(retainedFile)).toBe(true);
    await service.shutdown();
  });

  it('distinguishes unexpected browser disconnection from an intentional stop', async () => {
    const { service, browser } = browserFixture();
    await service.start({ whatsAppSessionId: 'session-a' });
    browser.emit('disconnected');
    await expect(service.status()).resolves.toMatchObject({
      state: 'failed', running: false, lastError: expect.stringContaining('disconnected unexpectedly')
    });
    await service.start({ whatsAppSessionId: 'session-a' });
    await expect(service.stop({ whatsAppSessionId: 'session-a' })).resolves.toMatchObject({
      state: 'stopped', running: false, lastError: null
    });
  });

  it('does not report successful startup after the renderer crashes during navigation', async () => {
    const { service, page, cdp, db } = browserFixture();
    let finishNavigation!: () => void;
    page.goto.mockImplementation(() => new Promise<void>((resolve) => { finishNavigation = resolve; }));
    const starting = service.start({ whatsAppSessionId: 'session-a' });
    const rejected = expect(starting).rejects.toThrow('WhatsApp Web crashed');
    await vi.waitFor(() => expect(page.goto).toHaveBeenCalled());
    page.emit('error', new Error('Page crashed!'));
    await expect(service.status()).resolves.toMatchObject({ state: 'failed', running: false });
    finishNavigation();
    await rejected;
    expect(cdp.send).not.toHaveBeenCalledWith('Page.startScreencast', expect.anything());
    expect(db.auditLog.create).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'operator_console.whatsapp_web.started' })
    }));
  });

  it('reports a per-session browser profile path from the default LocalAuth root', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.status({ whatsAppSessionId: 'session alpha' })).resolves.toMatchObject({
      state: 'stopped',
      whatsAppSessionId: 'session alpha',
      activeWhatsAppSessionId: null,
      profilePath: '/app/data/wwebjs_auth/sessions/session-alpha/operator-console-browser'
    });
    expect(db.whatsAppSession.findUnique).toHaveBeenCalledWith({
      where: { id: 'session alpha' },
      select: { localAuthPath: true }
    });
  });

  it('uses the WhatsAppSession custom LocalAuth root for the plain browser profile', async () => {
    const db = whatsappWebDbFixture({
      localAuthPaths: {
        'session-a': '/app/data/custom-web-auth/session-a'
      }
    });
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.status({ whatsAppSessionId: 'session-a' })).resolves.toMatchObject({
      profilePath: '/app/data/custom-web-auth/session-a/operator-console-browser'
    });
  });

  it('normalizes saved settings without legacy lifecycle switches', async () => {
    const db = whatsappWebDbFixture({
      settingsValue: {
        overlayEnabled: true,
        defaultMode: 'interactive',
        startMode: 'on_page_open',
        idleTimeoutMs: 0,
        keepRunningWhileHidden: true
      }
    });
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.getSettings()).resolves.toEqual({
      overlayEnabled: true,
      defaultMode: 'interactive'
    });
  });

  it('enables the floating overlay by default', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.getSettings()).resolves.toEqual({
      overlayEnabled: true,
      defaultMode: 'view_only'
    });
  });

  it('accepts Fastify-style query arrays for the selected WhatsApp session', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.status({ whatsAppSessionId: ['session beta'] })).resolves.toMatchObject({
      whatsAppSessionId: 'session beta',
      profilePath: '/app/data/wwebjs_auth/sessions/session-beta/operator-console-browser'
    });
  });

  it('renders a narrow canvas at native CSS size with high-density frames', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);
    const engine = fakeEngine('https://web.whatsapp.com/');
    const setViewport = engine.setViewport;
    const internals = service as unknown as {
      activeWhatsAppSessionId: string | null;
      browserWhatsAppSessionId: string | null;
      engine: unknown;
      viewers: Map<string, {
        viewerId: string;
        display: 'primary-device' | 'web' | null;
        surface: 'page' | 'overlay';
        whatsAppSessionId: string;
        viewport: { width?: number | undefined; height?: number | undefined };
        send: ReturnType<typeof vi.fn>;
      }>;
    };
    installLane(service, 'session-a', engine);
    internals.viewers.set('overlay-viewer', {
      viewerId: 'overlay-viewer',
      surface: 'overlay',
      display: 'web', whatsAppSessionId: 'session-a',
      viewport: { width: 640, height: 360 },
      send: vi.fn()
    });

    await expect(service.dispatchInput({ viewerId: 'overlay-viewer', kind: 'resize', width: 640, height: 360 })).resolves.toEqual({ accepted: true });
    expect(setViewport).toHaveBeenLastCalledWith(expect.objectContaining({ width: 640, height: 360 }));
    // What the engine renders for that display: native CSS size, high-density frames.
    expect(browserViewportForDisplay({ width: 640, height: 360, layout: 'auto' })).toEqual({ width: 640, height: 360, deviceScaleFactor: 2 });
  });

  it('keeps a large page display viewport at native size', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);
    const engine = fakeEngine('https://web.whatsapp.com/');
    const setViewport = engine.setViewport;
    const internals = service as unknown as {
      activeWhatsAppSessionId: string | null;
      browserWhatsAppSessionId: string | null;
      engine: unknown;
      viewers: Map<string, {
        viewerId: string;
        display: 'primary-device' | 'web' | null;
        surface: 'page' | 'overlay';
        whatsAppSessionId: string;
        viewport: { width?: number | undefined; height?: number | undefined };
        send: ReturnType<typeof vi.fn>;
      }>;
    };
    installLane(service, 'session-a', engine);
    internals.viewers.set('page-viewer', {
      viewerId: 'page-viewer',
      surface: 'page',
      display: 'web', whatsAppSessionId: 'session-a',
      viewport: { width: 1600, height: 900 },
      send: vi.fn()
    });

    await expect(service.dispatchInput({ viewerId: 'page-viewer', kind: 'resize', width: 1600, height: 900 })).resolves.toEqual({ accepted: true });
    expect(setViewport).toHaveBeenLastCalledWith(expect.objectContaining({ width: 1600, height: 900 }));
    expect(browserViewportForDisplay({ width: 1600, height: 900, layout: 'auto' })).toEqual({ width: 1600, height: 900, deviceScaleFactor: 1 });
  });

  it('lets connected view-only canvases resize the browser viewport without shrinking larger surfaces', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);
    const engine = fakeEngine('https://web.whatsapp.com/');
    const setViewport = engine.setViewport;
    const internals = service as unknown as {
      activeWhatsAppSessionId: string | null;
      browserWhatsAppSessionId: string | null;
      engine: unknown;
      viewers: Map<string, {
        viewerId: string;
        display: 'primary-device' | 'web' | null;
        surface: 'page' | 'overlay';
        whatsAppSessionId: string;
        viewport: { width?: number | undefined; height?: number | undefined };
        send: ReturnType<typeof vi.fn>;
      }>;
    };
    installLane(service, 'session-a', engine);
    internals.viewers.set('page-viewer', {
      viewerId: 'page-viewer',
      surface: 'page',
      display: 'web', whatsAppSessionId: 'session-a',
      viewport: { width: 1200, height: 700 },
      send: vi.fn()
    });
    internals.viewers.set('overlay-viewer', {
      viewerId: 'overlay-viewer',
      surface: 'overlay',
      display: 'web', whatsAppSessionId: 'session-a',
      viewport: { width: 520, height: 480 },
      send: vi.fn()
    });

    await expect(service.dispatchInput({ viewerId: 'overlay-viewer', kind: 'resize', width: 640, height: 480 })).resolves.toEqual({ accepted: true });
    expect(setViewport).toHaveBeenLastCalledWith(expect.objectContaining({ width: 1200, height: 700 }));

    // A smaller view-only canvas never shrinks the browser below the larger page surface.
    await expect(service.dispatchInput({ viewerId: 'overlay-viewer', kind: 'resize', width: 700, height: 500 })).resolves.toEqual({ accepted: true });
    expect(setViewport).not.toHaveBeenCalledWith(expect.objectContaining({ width: 700 }));
    expect(setViewport).toHaveBeenLastCalledWith(expect.objectContaining({ width: 1200, height: 700 }));

    await expect(service.dispatchInput({ viewerId: 'overlay-viewer', kind: 'resize', width: 1300, height: 800 })).resolves.toEqual({ accepted: true });
    expect(setViewport).toHaveBeenLastCalledWith(expect.objectContaining({ width: 1300, height: 800 }));
  });

  it('returns selected remote text only to the active controller', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);
    const engine = { ...fakeEngine('https://web.whatsapp.com/'), input: vi.fn(async () => ({ accepted: true, text: 'selected text' })) };
    const internals = service as unknown as {
      controllerViewerId: string | null;
      engine: unknown;
    };
    installLane(service, 'session-a', engine, { controllerViewerId: 'controller' });

    await expect(service.dispatchInput({ viewerId: 'viewer', kind: 'copySelection' })).resolves.toEqual({ accepted: false });
    await expect(service.dispatchInput({ viewerId: 'controller', kind: 'copySelection' })).resolves.toEqual({
      accepted: true,
      text: 'selected text'
    });
    expect(engine.input).toHaveBeenCalledTimes(1);
    expect(engine.input).toHaveBeenCalledWith(expect.any(Number), { kind: 'copySelection' });
  });

  it.each(['injected Store', 'plain WhatsApp Web'])('extracts the browser identity from %s without server-module closures', async (source) => {
    const evaluate = vi.fn(async (callback: () => unknown) => {
      const browserWindow = source === 'plain WhatsApp Web' ? {
        require: (name: string) => {
          expect(name).toBe('WAWebUserPrefsMeUser');
          return { getMaybeMePnUser: () => ({ user: '351912345678', server: 'c.us' }) };
        }
      } : {
        Store: {
          Conn: {
            wid: { user: '351912345678', server: 'c.us' }
          }
        }
      };
      return Function('window', `return (${callback.toString()})();`)(browserWindow);
    });
    await expect(readWhatsAppWebWid({ evaluate } as never)).resolves.toBe('351912345678@c.us');
  });

  it('persists a matched browser identity once across concurrent status reads', async () => {
    const db = {
      ...whatsappWebDbFixture(),
      whatsAppAccount: { update: vi.fn(async () => ({})) },
      whatsAppProviderLink: { upsert: vi.fn(async () => ({})) }
    };
    db.whatsAppSession.findUnique.mockResolvedValue({ account: {
      id: 'account-a', identityId: 'identity-a', wid: '351912345678@c.us', phoneNumber: '351912345678'
    } } as never);
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);
    const internals = service as unknown as {
      engine: unknown;
      identityAddresses: unknown;
      identityStatusForSession: (sessionId: string, running: boolean) => Promise<{ identityStatus: string }>;
    };
    const engine = () => ({ ...fakeEngine('https://web.whatsapp.com/'), account: async () => '351912345678@c.us' });
    installLane(service, 'session-a', engine());
    internals.identityAddresses = {
      resolveStableIdentityById: async () => ({ id: 'identity-a', addressBookWid: '351912345678@c.us' }),
      findByWid: async () => ({ id: 'identity-a' })
    };
    const statuses = await Promise.all(Array.from({ length: 3 }, () => internals.identityStatusForSession('session-a', true)));
    expect(statuses.every(status => status.identityStatus === 'matched')).toBe(true);
    expect(db.whatsAppAccount.update).toHaveBeenCalledTimes(1);
    expect(db.whatsAppProviderLink.upsert).toHaveBeenCalledTimes(1);
    await service.shutdown();
    installLane(service, 'session-a', engine());
    await internals.identityStatusForSession('session-a', true);
    expect(db.whatsAppAccount.update).toHaveBeenCalledTimes(2);
  });

  it('joins the open window of the same account instead of starting another', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);
    const engine = fakeEngine('https://web.whatsapp.com/');
    installLane(service, 'session-a', engine);

    await expect(service.start({ whatsAppSessionId: 'session-a' }, 'manual', { width: 1024, height: 640 })).resolves.toMatchObject({
      state: 'running',
      running: true,
      activeWhatsAppSessionId: 'session-a',
      whatsAppSessionId: 'session-a',
      url: 'https://web.whatsapp.com/'
    });
    expect(engine.setViewport).toHaveBeenCalledWith(expect.objectContaining({ width: 1024, height: 640 }));
  });

  it('gives an unwatched window of another account way to a new one when no window is free', async () => {
    const { service, browser } = browserFixture();
    const closeStaleBrowser = vi.fn(async () => undefined);
    installLane(service, 'session-old', fakeEngine('https://web.whatsapp.com/', closeStaleBrowser));

    await expect(service.start({ whatsAppSessionId: 'session-a' }, 'manual', { width: 900, height: 600 })).resolves.toMatchObject({
      state: 'running',
      running: true,
      activeWhatsAppSessionId: 'session-a',
      whatsAppSessionId: 'session-a',
      display: 'web'
    });
    expect(closeStaleBrowser).toHaveBeenCalledTimes(1);
    expect(laneOf(service, 'session-old')).toBeUndefined();
    expect(browser.close).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('waits for a detached browser to finish closing before shutdown releases its profile', async () => {
    const { service } = browserFixture();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const close = vi.fn(async () => { await pending; });
    installLane(service, 'session-a', { ...fakeEngine('https://web.whatsapp.com/'), close });
    const stopping = service.stop({ whatsAppSessionId: 'session-a' });
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    const done = vi.fn();
    const shutdown = service.shutdown().then(done);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(done).not.toHaveBeenCalled();
    } finally {
      finish();
      await Promise.all([stopping, shutdown]);
    }
    expect(done).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes an automatic browser launch when no viewer remains after startup', async () => {
    const { service, browser } = browserFixture();

    await expect(service.start({ whatsAppSessionId: 'session-a' }, 'page', { width: 900, height: 600 })).resolves.toMatchObject({
      state: 'stopped',
      running: false,
      activeWhatsAppSessionId: null,
      whatsAppSessionId: 'session-a'
    });
    expect(browser.close).toHaveBeenCalledTimes(1);
  });
});

/** Puts an open window of `sessionId` with `engine` into the service, as a finished start leaves it. */
function installLane(service: unknown, sessionId: string, engine: unknown, patch: Record<string, unknown> = {}) {
  const lane = {
    key: `web:${sessionId}`, whatsAppSessionId: sessionId, display: 'web', engine, epoch: 0, starting: null,
    controllerViewerId: null, interactiveSurface: null, lastFrame: null, lastError: null, lastInputAt: 0, ...patch
  };
  (service as { lanes: Map<string, unknown> }).lanes.set(lane.key, lane);
  return lane;
}

/** The Web window of `sessionId` inside the service. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function laneOf(service: unknown, sessionId = 'session-a'): any {
  return (service as { lanes: Map<string, unknown> }).lanes.get(`web:${sessionId}`);
}

/** What the session service needs from an engine, for tests that bypass Chromium. */
function fakeEngine(url: string, close = vi.fn(async () => undefined)) {
  return {
    isOpen: true, media: false, instance: null,
    url: () => url, onWhatsAppWeb: () => true,
    setViewport: vi.fn(async () => undefined), close, reload: vi.fn(async () => undefined),
    control: vi.fn(async () => undefined), filesControlChanged: vi.fn(), forgetViewer: vi.fn(),
    filesStatus: () => undefined, account: async () => null,
    layout: () => ({ compactLayout: 'desktop' as const, chatOpen: false, backAvailable: false, navAvailable: false })
  };
}

type BotSettingRow = {
  key: string;
  valueJson: unknown;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type BotSettingUpsertArgs = {
  where: { key: string };
  create: { key: string; valueJson: unknown; description?: string | undefined };
  update: { valueJson: unknown; description?: string | undefined };
};

function whatsappWebDbFixture(input: {
  settingsValue?: unknown;
  localAuthPaths?: Record<string, string>;
} = {}) {
  const now = new Date('2026-07-20T00:00:00.000Z');
  const settings = new Map<string, BotSettingRow>();
  if (Object.hasOwn(input, 'settingsValue')) {
    settings.set('operatorConsole.whatsappWeb', {
      key: 'operatorConsole.whatsappWeb',
      valueJson: input.settingsValue,
      description: null,
      createdAt: now,
      updatedAt: now
    });
  }

  return {
    botSetting: {
      findUnique: vi.fn(async (args: { where: { key: string } }) => settings.get(args.where.key) ?? null),
      upsert: vi.fn(async (args: BotSettingUpsertArgs) => {
        const current = settings.get(args.where.key);
        const row: BotSettingRow = {
          key: args.where.key,
          valueJson: current ? args.update.valueJson : args.create.valueJson,
          description: args.update.description ?? args.create.description ?? current?.description ?? null,
          createdAt: current?.createdAt ?? now,
          updatedAt: now
        };
        settings.set(args.where.key, row);
        return row;
      })
    },
    auditLog: {
      create: vi.fn(async (args: { data: unknown }) => ({ id: 'audit', ...args.data as object }))
    },
    whatsAppSession: {
      findUnique: vi.fn(async (args: { where: { id: string }; select: { localAuthPath: true } }) => {
        const localAuthPath = input.localAuthPaths?.[args.where.id];
        return localAuthPath ? { localAuthPath } : null;
      })
    }
  };
}
