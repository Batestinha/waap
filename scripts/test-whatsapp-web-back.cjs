const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), puppeteer = require('puppeteer');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wabp-back-browser-'));
(async () => {
    let browser;
    const firefox = process.argv.includes('--firefox');
    try {
        require('esbuild').buildSync({ entryPoints: ['tests/fixtures/whatsapp-web-workspace.tsx'], bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, outfile: path.join(root, 'client.js') });
        const api = fs.readFileSync('tests/fixtures/whatsapp-web-workspace-api.js', 'utf8') + `\nfixture.backs=0;fixture.depth=2;const backFetch=window.fetch;window.fetch=async(url,opts={})=>{const input=opts.body?JSON.parse(opts.body):{};if(input.kind==='compactBack'){fixture.backs++;fixture.depth=Math.max(0,fixture.depth-1);fixture.status.chatOpen=fixture.depth>0;fixture.status.backAvailable=fixture.depth>0;emitStatus();}return backFetch(url,opts);};`;
        const assets = { '/client.js': ['application/javascript', fs.readFileSync(path.join(root, 'client.js'))], '/fixture.js': ['application/javascript', api], '/client.css': ['text/css', fs.readFileSync('src/platform/operatorConsole/client/src/styles.css')] };
        browser = await puppeteer.launch({ browser: firefox ? 'firefox' : 'chrome', headless: true, userDataDir: path.join(root, 'profile'), ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}), args: firefox ? [] : ['--no-sandbox'] });
        const page = await browser.newPage();
        await page.setViewport({ width: 412, height: 915, ...(!firefox ? { isMobile: true, hasTouch: true } : {}) });
        const errors = [];
        page.on('pageerror', e => { errors.push(e.message); console.error('Fixture page error:', e.message); });
        await page.setRequestInterception(true);
        page.on('request', r => { const [contentType, body] = assets[new URL(r.url()).pathname] || ['text/html', '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/client.css"><div id="root"></div><script src="/fixture.js"></script><script src="/client.js"></script>']; void r.respond({ status: 200, contentType, body }); });
        const account = '/platform/whatsapp-accounts-providers?account=fixture&tab=web&runtimeBindingId=fixture';
        await page.goto('http://127.0.0.1:18766/whatsapp/archive', { waitUntil: 'networkidle0' });
        await page.click('a[href*="tab=web"]');
        async function open() { await page.waitForSelector('.whatsapp-web-section'); await page.evaluate(() => [...document.querySelectorAll('button')].find(n => n.textContent === 'Open WhatsApp Web').click()); await page.waitForSelector('.whatsapp-web-frame'); await page.click('.whatsapp-web-mode-button'); await page.waitForSelector('.whatsapp-web-mode-menu-item'); await (await page.evaluateHandle(() => [...document.querySelectorAll('[role="menuitem"]')].find(e => e.querySelector('strong')?.textContent === 'Interact'))).click(); await page.waitForFunction(() => !!history.state?.wabpRemoteBack); }
        // Firefox's BiDi driver expects to remain on the traversed entry. Our Back
        // handler restores the guard before that check, so assert the resulting app
        // state below instead of treating this specific driver timeout as a failure.
        async function traverse(direction) { await (direction === 'back' ? page.goBack() : page.goForward()).catch(e => { if (!e.message.includes('Navigating frame was detached') && !(firefox && e.message.includes('browsingContext.traverseHistory') && e.message.includes('History was not updated')))
            throw e; }); }
        const back = () => traverse('back'), forward = () => traverse('forward');
        async function route(s) { await page.waitForFunction(s => location.pathname + location.search === s, {}, s); }
        async function rootState() { await page.waitForFunction(() => !history.state?.wabpRemoteBack); }
        await open();
        await page.evaluate(() => { fixture.historyPushes = 0; const push = history.pushState.bind(history); history.pushState = (...args) => { fixture.historyPushes++; return push(...args); }; });
        const opens = await page.evaluate(() => fixture.opens);
        const length = await page.evaluate(() => history.length);
        await back();
        await page.waitForFunction(() => fixture.backs === 1);
        await route(account);
        assert.equal(await page.evaluate(() => fixture.opens), opens, 'Back keeps the viewer mounted');
        await back();
        await page.waitForFunction(() => fixture.backs === 2);
        await rootState();
        await route(account);
        assert.equal(await page.evaluate(() => history.length), length, 'Back does not grow history');
        assert.equal(await page.evaluate(() => fixture.historyPushes), 0, 'Back reuses its entry without anti-trapping pushState');
        await back();
        await route('/whatsapp/archive');
        // A normal return to the viewer must not leave duplicate Back stops.
        await forward();
        await route(account);
        await page.waitForSelector('.whatsapp-web-section');
        await page.evaluate(() => { fixture.depth = 1; fixture.status.chatOpen = true; fixture.status.backAvailable = true; emitStatus(); });
        await open();
        // Explicit sidebar navigation should remain free to leave an open chat.
        await page.evaluate(() => window.fixtureNavigate('/settings/example'));
        await route('/settings/example');
        await back();
        await route(account);
        await page.waitForSelector('.whatsapp-web-section');
        await rootState();
        await back();
        await route('/whatsapp/archive');
        // Forward skips the retired guard, too.
        await forward();
        await route(account);
        await forward();
        await route('/settings/example');
        // Close/view-only should remove interception without adding a dead Back stop.
        await page.evaluate(account => window.fixtureNavigate(account), account);
        await route(account);
        await open();
        await page.click('.whatsapp-web-mode-button'); await page.waitForSelector('.whatsapp-web-mode-menu-item'); await (await page.evaluateHandle(() => [...document.querySelectorAll('[role="menuitem"]')].find(e => e.querySelector('strong')?.textContent === 'View only'))).click();
        await rootState();
        await back();
        await route('/settings/example');
        // A controller handoff must release interception immediately.
        await page.evaluate(account => window.fixtureNavigate(account), account);
        await route(account);
        await open();
        await page.evaluate(() => { fixture.status.controllerViewerId = 'another-viewer'; emitStatus(); });
        await rootState();
        await back();
        await route('/settings/example');
        // Closing the viewer releases Back without leaving a duplicate route.
        await page.evaluate(account => window.fixtureNavigate(account), account);
        await route(account);
        await open();
        await page.click('[aria-label="WhatsApp Web session information"]'); await page.click('[aria-label="Close WhatsApp Web"]');
        await rootState();
        await back();
        await route('/settings/example');
        // Reloading a guarded entry must not trap or duplicate the workspace.
        await page.evaluate(account => window.fixtureNavigate(account), account);
        await route(account);
        await open();
        await page.reload({ waitUntil: 'networkidle0' });
        await rootState();
        await back();
        await route('/settings/example');
        assert.deepEqual(errors, []);
        console.log('PASS ' + (firefox ? 'Firefox' : 'Chromium') + ' real BrowserRouter Back: remote drawer/chat, root exit, no remount/history growth, explicit navigation, forward, view-only, controller handoff, close, reload cleanup');
    }
    finally {
        try {
            await browser?.close();
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
