import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import puppeteer, { type Browser } from 'puppeteer';
import { OperatorConsoleWhatsAppWebSessionService } from '../src/platform/operatorConsole/whatsappWebSessionService';
import { LocalWhatsAppWebEngine } from '../src/platform/operatorConsole/whatsappWebEngine';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wabp-touch-browser-'));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let browser: Browser | undefined;
let remoteBrowser: Browser | undefined;
async function main() {
    buildSync({ entryPoints: ['tests/fixtures/whatsapp-web-workspace.tsx'], bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, outfile: path.join(root, 'client.js') });
    browser = await puppeteer.launch({ headless: true, userDataDir: path.join(root, 'profile'), ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}), args: ['--no-sandbox', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
    remoteBrowser = await puppeteer.launch({ headless: true, userDataDir: path.join(root, 'remote-profile'), ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}), args: ['--no-sandbox'] });
    const remote = await remoteBrowser.newPage();
    await remote.setViewport({ width: 412, height: 782 });
    await remote.setContent(`<style>html,body{margin:0;height:100%;overflow:hidden}#list{height:calc(100% - 100px);overflow:auto;overscroll-behavior:contain}p{height:90px;margin:0;border-bottom:1px solid #ddd}button,input{height:40px;font-size:18px}</style><div id="list">${Array.from({ length: 80 }, (_, i) => `<p>Example conversation ${i}</p>`).join('')}</div><button id="tap">Open conversation</button><input id="composer" aria-label="Message"><script>window.taps=0;window.menus=0;document.querySelector('#tap').onclick=()=>window.taps++;document.addEventListener('contextmenu',e=>{e.preventDefault();window.menus++})</script>`);
    const remoteCdp = await remote.createCDPSession();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, {} as never) as any;
    // The session service hands input to the engine of the window the viewer controls; this one drives the remote page
    // directly (no WhatsApp Web, so no open()). One Linked device window, as a finished start leaves it.
    const lane: any = { key: 'web:fixture', whatsAppSessionId: 'fixture', display: 'web', engine: null, epoch: 0, starting: null, controllerViewerId: null,
        interactiveSurface: null, lastFrame: null, lastError: null, locationRequest: null, lastInputAt: 0 };
    service.lanes.set(lane.key, lane);
    const engine = LocalWhatsAppWebEngine.attach({ browser: remoteBrowser, page: remote, host: service.engineHost(lane, () => true), media: false }) as any;
    engine.cdp = remoteCdp;
    lane.engine = engine;
    const client = await browser.newPage();
    await client.setViewport({ width: 412, height: 915, isMobile: true, hasTouch: true });
    const errors: string[] = [], inputs: any[] = [];
    client.on('pageerror', error => errors.push(error.message));
    let delay = 0, active = 0, peak = 0;
    await client.exposeFunction('relayInput', async (input: any) => {
        if (input.kind === 'resize') {
            await remote.setViewport({ width: input.width, height: input.height });
            return;
        }
        if (input.kind !== 'touch' && input.kind !== 'insertText' && input.kind !== 'key')
            return;
        active++;
        peak = Math.max(peak, active);
        try {
            if (delay)
                await sleep(delay);
            lane.controllerViewerId = input.viewerId;
            const result = await service.dispatchInput(input);
            inputs.push(input);
            return result;
        }
        finally {
            active--;
        }
    });
    const fixture = fs.readFileSync('tests/fixtures/whatsapp-web-workspace-api.js', 'utf8') + `\nconst touchFetch=window.fetch; window.fetch=async(url,opts={})=>{ const input=opts.body?JSON.parse(opts.body):{}; if(input.kind)await window.relayInput(input); return touchFetch(url,opts); };`;
    const assets: Record<string, {
        contentType: string;
        body: string | Buffer;
    }> = {
        '/client.js': { contentType: 'application/javascript', body: fs.readFileSync(path.join(root, 'client.js')) },
        '/fixture.js': { contentType: 'application/javascript', body: fixture },
        '/client.css': { contentType: 'text/css', body: execFileSync(process.execPath, ['scripts/console-css.mjs'], { maxBuffer: 64 * 1024 * 1024 }) }
    };
    await client.setRequestInterception(true);
    client.on('request', request => { void request.respond({ status: 200, ...(assets[new URL(request.url()).pathname] ?? { contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/client.css"><div id="root"></div><script src="/fixture.js"></script><script src="/client.js"></script>' }) }); });
    await client.goto('http://127.0.0.1:18765/platform/whatsapp-web?runtimeBindingId=fixture', { waitUntil: 'networkidle0' });
    await client.waitForSelector('button');
    await client.evaluate(() => [...document.querySelectorAll('button')].find(n => n.textContent === 'Open WhatsApp Remote')!.click());
    await client.waitForSelector('.whatsapp-web-frame');
    await client.click('.whatsapp-web-mode-button');
    await client.locator('.whatsapp-web-mode-menu-item ::-p-text(Interact)').click();
    await client.waitForSelector('.whatsapp-web-frame-shell.interactive');
    const box = await client.$eval('.whatsapp-web-frame', n => { const r = n.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
    const cdp = await client.createCDPSession();
    async function touch(type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', x = 200, y = 500) { await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x: box.x + x, y: box.y + y, id: 0 }] }); }
    async function idle() { for (let i = 0; i < 100; i++) {
        if (active === 0) {
            await sleep(30);
            if (active === 0)
                return;
        }
        await sleep(20);
    } throw new Error('input did not drain'); }
    const y = await remote.$eval('#tap', n => n.getBoundingClientRect().y + 20);
    await touch('touchStart', 70, y);
    await sleep(50);
    await touch('touchEnd');
    await idle();
    assert.equal(await remote.evaluate(() => (window as any).taps), 1, 'a tap reaches the remote button exactly once');
    await touch('touchStart', 70, y);
    await sleep(750);
    await touch('touchEnd');
    await idle();
    assert.equal(await remote.evaluate(() => (window as any).menus), 1, 'hold opens the remote context menu');
    // Simulate a mobile link: movement arrives faster than HTTP round trips.
    delay = Number(process.env.WABP_TOUCH_DELAY_MS ?? 100);
    peak = 0;
    inputs.length = 0;
    await touch('touchStart', 200, 540);
    for (const yy of [510, 480, 450, 420, 390, 360, 330, 300]) {
        await sleep(25);
        await touch('touchMove', 200, yy);
    }
    await touch('touchEnd');
    await idle();
    const released = await remote.$eval('#list', n => n.scrollTop);
    await sleep(220);
    const coasted = await remote.$eval('#list', n => n.scrollTop);
    assert.ok(released > 100, 'drag scrolls the remote list');
    if (coasted <= released + 20) console.log(JSON.stringify({ browser: await remoteBrowser.version(), delay, released, coasted, inputs }));
    assert.ok(coasted > released + 20, `native flick coasts: ${released} -> ${coasted}`);
    assert.equal(peak, 1, 'at most one mobile input request is active');
    assert.ok(inputs.filter(i => i.type === 'move').length < 8, 'slow network replaces obsolete motion');
    // Touching a moving list stops inertia; cancellation releases it without a click.
    await touch('touchStart', 200, 300);
    await idle();
    const stopped = await remote.$eval('#list', n => n.scrollTop);
    await sleep(150);
    assert.ok(Math.abs(await remote.$eval('#list', n => n.scrollTop) - stopped) < 4, 'touch stops momentum');
    await touch('touchCancel');
    await idle();
    assert.equal(engine.touch, null, 'cancel releases the remote finger');
    delay = 0;
    const composer = await remote.$eval('#composer', n => { const r = n.getBoundingClientRect(); return { x: r.x + 30, y: r.y + 20 }; });
    await touch('touchStart', composer.x, composer.y);
    await touch('touchEnd');
    await idle();
    await client.evaluate(() => {
        const bridge = document.querySelector<HTMLTextAreaElement>('.whatsapp-web-keyboard-bridge')!;
        bridge.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        bridge.value = 'Olá 👋';
        bridge.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'Olá 👋' }));
    });
    await idle();
    assert.equal(await remote.$eval('#composer', (n: any) => n.value), 'Olá 👋', 'composition inserts text once');
    assert.deepEqual(await client.evaluate(() => [document.documentElement.scrollHeight - innerHeight, scrollY]), [0, 0], 'gesture never scrolls the surrounding workspace');
    await touch('touchStart', 200, 300);
    await idle();
    await client.evaluate(() => { const f = (window as any).fixture; f.status.controllerViewerId = null; for (const stream of f.streams)
        stream.emit('status', f.status); });
    await client.waitForSelector('.whatsapp-web-frame-shell:not(.interactive)');
    // React's passive cleanup can run after the frame has painted. Wait for
    // cancellation itself, rather than assuming an idle HTTP sender implies it.
    for (let i = 0; i < 100 && engine.touch !== null; i++) await sleep(20);
    assert.equal(engine.touch, null, 'losing control releases an active gesture');
    await touch('touchEnd');
    await idle();
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, released, coasted, peakRequests: peak, touchMoves: inputs.filter(i => i.type === 'move').length, tap: true, longPress: true, cancel: true, ime: true, noWorkspaceScroll: true }));
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { try {
    await browser?.close();
    await remoteBrowser?.close();
}
finally {
    fs.rmSync(root, { recursive: true, force: true });
} });
