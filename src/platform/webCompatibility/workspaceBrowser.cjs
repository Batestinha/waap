const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wabp-workspace-browser-'));
const out = process.env.WABP_WORKSPACE_EVIDENCE_DIR;
if (out)
    fs.mkdirSync(out, { recursive: true });
(async () => {
    let browser;
    const firefox = process.argv.includes('--firefox');
    try {
        require('esbuild').buildSync({ entryPoints: ['src/platform/webCompatibility/workspaceFixture.jsx'], bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, outfile: path.join(root, 'client.js'), loader: { '.svg': 'dataurl', '.css': 'text' } });
        fs.writeFileSync(path.join(root, 'client.css'), require('node:child_process').execFileSync(process.execPath, ['scripts/console-css.mjs'], { maxBuffer: 64 * 1024 * 1024 }));
        for (const stylesheet of ['palettes', 'ai-routing', 'shell', 'mobile', 'adwaita'])
            fs.appendFileSync(path.join(root, 'client.css'), fs.readFileSync('src/platform/operatorConsole/client/src/styles/' + stylesheet + '.css'));
        fs.copyFileSync('tests/fixtures/whatsapp-web-workspace-api.js', path.join(root, 'client-fixture.js'));
        fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/client.css"><div id="root"></div><script src="/client-fixture.js"></script><script src="/client.js"></script>');
        browser = await puppeteer.launch({ browser: firefox ? 'firefox' : 'chrome', headless: true, userDataDir: path.join(root, 'profile'), ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : firefox ? { executablePath: '/usr/bin/firefox' } : {}), args: firefox ? [] : ['--no-sandbox'] });
        const page = await browser.newPage(), errors = [], measurements = [];
        async function chooseViewerOption(trigger, label, mode = false) {
            // At the phone breakpoint the menu trigger and its portal are replaced by a sheet.
            // Wait for the current responsive control and click only a visible, unobstructed choice.
            await page.waitForFunction(({ trigger, label, mode }) => {
                const hit = el => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
                };
                const button = document.querySelector(trigger);
                if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
                const sheet = matchMedia('(max-width: 599px)').matches;
                if ((button.getAttribute('aria-haspopup') === 'dialog') !== sheet) return false;
                const items = [...document.querySelectorAll('[data-ui=dropdown-item][role=menuitem]')];
                const item = items.find(el => {
                    const text = mode ? el.querySelector('.whatsapp-web-mode-menu-item strong')?.textContent : el.textContent;
                    return text?.trim() === label && !el.matches(':disabled,[aria-disabled=true]') && hit(el);
                });
                if (item) { item.click(); return true; }
                if (button.getAttribute('aria-expanded') !== 'true' && hit(button)) button.click();
                return false;
            }, { timeout: 15_000 }, { trigger, label, mode }).catch(async error => {
                const state = await page.evaluate(trigger => ({ width: innerWidth, height: innerHeight,
                    expanded: document.querySelector(trigger)?.getAttribute('aria-expanded'),
                    layout: document.querySelector('.whatsapp-web-floating')?.className,
                    options: [...document.querySelectorAll('[role=menuitem]')].filter(el => el.getClientRects().length).map(el => el.textContent)
                }), trigger);
                throw new Error(`Could not select ${label}: ${JSON.stringify(state)}`, { cause: error });
            });
        }
        const windowOption = label => chooseViewerOption('[aria-label="WhatsApp Remote window options"]', label);
        const interactionMode = label => chooseViewerOption('.whatsapp-web-mode-button', label, true);

        const workspaceLinks = '#operator-sidebar .workspace-navigation a';
        const workspaceLabels = () => page.$$eval(workspaceLinks, links => links.map(link => link.textContent.trim()));
        const defaultOrder = ['Operations', 'Chats', 'WhatsApp Remote', 'Accounts & Devices'];
        const expectOrder = labels => page.waitForFunction((selector, expected) =>
            JSON.stringify([...document.querySelectorAll(selector)].map(link => link.textContent.trim())) === JSON.stringify(expected),
        { timeout: 5000 }, workspaceLinks, labels).catch(async () => {
            assert.deepEqual(await workspaceLabels(), labels);
        });

        const preferencesEditor = '[role="dialog"] .workspace-navigation.is-editing';
        async function openNavigationPreferences() {
            await page.click('[data-main-menu]');
            const accountChoices = '[data-ui=main-menu] [role=menuitem]';
            await page.waitForSelector(accountChoices, { visible: true });
            await page.$$eval(accountChoices, items => {
                const account = items.find(item => item.textContent.trim() === 'Account');
                if (!account) throw new Error('The main menu has no Account item');
                account.click();
            });
            await page.waitForSelector('.account-menu-item', { visible: true });
            await page.$$eval('.account-menu-item', items => {
                const preferences = items.find(item => item.textContent.trim() === 'Navigation Preferences…');
                if (!preferences) throw new Error('The account menu has no Navigation Preferences item');
                preferences.click();
            });
            await page.waitForSelector(preferencesEditor, { visible: true });
        }
        async function closeNavigationPreferences() {
            await page.keyboard.press('Escape');
            await page.waitForSelector(preferencesEditor, { hidden: true });
        }

        page.on('pageerror', e => { errors.push(e.message); console.error('Fixture page error:', e.message); });
        await page.setRequestInterception(true);
        page.on('request', r => { const url = new URL(r.url()); const asset = ['/client.js', '/client-fixture.js', '/client.css'].includes(url.pathname); const file = path.join(root, asset ? url.pathname : 'index.html'); void r.respond({ status: 200, contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html', body: fs.readFileSync(file) }); });
        for (const [width, height] of [[1440, 1000], [412, 915], [320, 600], [412, 480], [740, 360]]) {
            await page.setViewport({ width, height, deviceScaleFactor: 2, ...(!firefox ? { isMobile: width < 768, hasTouch: width < 768 } : {}) });
            await page.goto('http://127.0.0.1:18764/platform/whatsapp-web?runtimeBindingId=fixture', { waitUntil: 'networkidle0' });
            await page.waitForSelector('.whatsapp-web-section');
            if (!firefox && width < 768) {
                // Touch navigation must not leave a tooltip floating over the
                // page after its source drawer has closed.
                await page.tap('[aria-label="Open workspaces"]');
                await page.waitForSelector('.operator-mobile-nav .workspace-navigation a', { visible: true });
                const menus = await page.$$eval('.operator-mobile-nav .workspace-navigation a', items => items.map(item => item.textContent.trim()));
                assert.deepEqual(menus, defaultOrder);
                assert.equal(await page.$('.operator-mobile-nav .workspace-drag-handle'), null);
                await page.waitForFunction(() => [...document.querySelectorAll('[data-ui=drawer]')].some(node => node.getBoundingClientRect().x >= -0.1));
                await page.tap('.operator-mobile-nav [data-ui=drawer-close] button');
                await page.waitForSelector('.ui-backdrop', { hidden: true });
                const layout = await page.evaluate(() => ({
                    header: document.querySelector('.operator-phone-app-bar').getBoundingClientRect().height,
                    tooltips: [...document.querySelectorAll('[role="tooltip"]')].filter(n => n.getBoundingClientRect().height && getComputedStyle(n).visibility !== 'hidden').length
                }));
                assert.equal(layout.tooltips, 0, 'closed workspace drawer leaves no tooltip');
                assert.ok(layout.header <= 88, 'mobile account header stays compact');
                await openNavigationPreferences();
                assert.equal((await page.$$(preferencesEditor + ' .workspace-drag-handle')).length, menus.length);
                await closeNavigationPreferences();
            }
            if (width === 1440) {
                const widthBefore = await page.$eval('.whatsapp-web-workspace', el => el.clientWidth);
                assert.equal(await page.$('.operator-context-picker'), null, 'the account detail provides its own context');
                await page.click('[aria-label="Hide sidebar"]');
                await page.waitForSelector('#operator-sidebar', { hidden: true });
                assert.ok(await page.$eval('.whatsapp-web-workspace', el => el.clientWidth) > widthBefore + 150);
                await page.click('[aria-label="Show sidebar"]');
                await page.waitForSelector('#operator-sidebar', { visible: true });
                assert.deepEqual(await workspaceLabels(), defaultOrder);
                assert.equal(await page.$('.workspace-drag-handle'), null);
                await openNavigationPreferences();
                const chatsGrip = '[aria-label="Drag Chats"]';
                const neighbourGrip = '[aria-label="Drag WhatsApp Remote"]';
                const from = await page.$eval(chatsGrip, button => button.getBoundingClientRect().toJSON());
                const to = await page.$eval(neighbourGrip, button => button.getBoundingClientRect().toJSON());
                const neighbourTop = await page.$eval(neighbourGrip, button => button.closest('li').getBoundingClientRect().top);
                const dragX = from.x + from.width / 2;
                const dragY = from.y + from.height / 2;
                const startUrl = page.url();
                await page.mouse.move(dragX, dragY);
                await page.mouse.down();
                await page.mouse.move(dragX, dragY + 8);
                await page.waitForSelector('.workspace-nav-row.is-dragging');
                await page.mouse.move(dragX, to.y + to.height / 2, { steps: 8 });
                // Drop only after the pointer has visibly moved the destination row out of the way.
                await page.waitForFunction((selector, start) =>
                    document.querySelector(selector)?.closest('li')?.getBoundingClientRect().top < start - 12,
                { timeout: 5000 }, neighbourGrip, neighbourTop);
                await page.mouse.up();
                await closeNavigationPreferences();
                const reordered = ['Operations', 'WhatsApp Remote', 'Chats', 'Accounts & Devices'];
                await expectOrder(reordered);
                assert.equal(page.url(), startUrl, 'dragging a handle does not open the workspace');
                await page.reload({ waitUntil: 'networkidle0' });
                await expectOrder(reordered);
                await openNavigationPreferences();
                await page.focus(chatsGrip);
                await page.keyboard.press('Space');
                await page.waitForSelector('.workspace-nav-row.is-dragging');
                const neighbourRowTop = await page.$eval(neighbourGrip, button => button.closest('li').getBoundingClientRect().top);
                await page.keyboard.press('ArrowUp');
                await page.waitForFunction((selector, start) =>
                    document.querySelector(selector)?.closest('li')?.getBoundingClientRect().top > start + 12,
                { timeout: 5000 }, neighbourGrip, neighbourRowTop);
                await page.keyboard.press('Space');
                await closeNavigationPreferences();
                await expectOrder(defaultOrder);
                assert.equal(page.url(), startUrl, 'keyboard reordering keeps the current workspace open');
                const info = '[aria-label="WhatsApp Remote information"]';
                const toggle = '[role="switch"][aria-label="Use this account for live compatibility checks"]';
                await page.click(info);
                await page.locator(toggle).click();
                await page.waitForFunction(s => document.querySelector(s)?.getAttribute('aria-checked') === 'true', {}, toggle);
                assert.equal(await page.evaluate(() => fixture.compatibilityTargets[0].sessionId), 'fixture');
                await page.locator(toggle).click();
                await page.waitForFunction(s => document.querySelector(s)?.getAttribute('aria-checked') === 'false', {}, toggle);
                await page.click(info);
            }
            assert.equal(await page.$('[aria-label="Open WhatsApp Remote overlay"]'), null, 'no duplicate launcher on the dedicated tab');
            await page.waitForFunction(() => [...document.querySelectorAll('.whatsapp-web-section button')].some(n => n.textContent.toLowerCase() === 'open whatsapp remote'));
            await page.evaluate(() => [...document.querySelectorAll('.whatsapp-web-section button')].find(n => n.textContent.toLowerCase() === 'open whatsapp remote').click());
            await page.waitForSelector('.whatsapp-web-frame');
            const m = await page.evaluate(() => {
                const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
                const frame = rect('.whatsapp-web-frame-shell');
                const heading = rect('[data-workspace-area=main] > header [data-adwaita-header=title]') ?? rect('.operator-phone-heading');
                const actions = rect('[data-workspace-area=main] > header [data-adwaita-header=end]') ?? rect('.operator-phone-actions');
                const toolbar = document.querySelector('.whatsapp-web-workspace-toolbar');
                const navigation = rect('[data-ui=workspace-mobile-bar]');
                return { width: innerWidth, height: innerHeight, frame: frame.toJSON(), availableWidth: rect(".operator-content").width,
                    availableBottom: navigation?.top ?? rect('[data-workspace-area=main]').bottom,
                    documentOverflow: [document.documentElement.scrollWidth - innerWidth, document.documentElement.scrollHeight - innerHeight],
                    scrollAreas: [...document.querySelectorAll('.operator-content,.m-split-detail,.m-detail-body')].map(n => ({ class: n.className, x: n.scrollWidth - n.clientWidth, y: n.scrollHeight - n.clientHeight })),
                    headerHeight: rect('[data-workspace-area=main] > header').height,
                    headerContentOverlap: Math.max(0, heading.right - actions.left), toolbarOverflow: toolbar.scrollWidth - toolbar.clientWidth };
            });
            measurements.push(m);
            console.log(JSON.stringify(m));
            assert.deepEqual(m.documentOverflow, [0, 0], 'workspace has no page scrolling');
            assert.ok(m.frame.width >= m.availableWidth - 2, 'viewer uses the full workspace width');
            assert.ok(Math.abs(m.frame.bottom - m.availableBottom) <= 1, 'viewer fills available height');
            assert.ok(m.scrollAreas.every(s => s.x <= 1 && s.y <= 1), 'workspace ancestors do not scroll');
            assert.ok(m.headerHeight <= 92, 'account and viewer controls stay compact');
            assert.equal(m.headerContentOverlap, 0, 'page heading never overlaps the account and navigation controls');
            assert.equal(m.toolbarOverflow, 0, 'controls fit');
            if (width < 768 && height >= 480)
                assert.ok(m.frame.y <= 145, 'mobile chrome leaves room for the viewer');
            if (out)
                await page.screenshot({ path: path.join(out, (firefox ? 'firefox' : 'chromium') + '-workspace-' + width + 'x' + height + '.png') });
        }
        await interactionMode('Interact');
        await page.waitForSelector('.whatsapp-web-frame-shell.interactive');
        const hoverBox=await (await page.$('.whatsapp-web-frame-shell')).boundingBox();
        await page.mouse.move(hoverBox.x+100,hoverBox.y+50);
        await page.waitForFunction(() => fixture.inputs.some(n=>n.kind==='mouse'&&n.type==='move'&&n.buttons===0&&n.button==='none'));
        await interactionMode('View only');
        // Delay the first resize response: intermediate frames must stay client-side.
        await page.evaluate(() => { fixture.resizeStarted = 0; fixture.resizePeak = 0; fixture.holdResize = true; });
        await page.setViewport({ width: 600, height: 700, ...(!firefox ? { isMobile: true, hasTouch: true } : {}) });
        await page.waitForFunction(() => fixture.resizeStarted === 1);
        for (const width of [610, 620, 630, 640, 650]) {
            await page.setViewport({ width, height: 700, ...(!firefox ? { isMobile: true, hasTouch: true } : {}) });
            await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        }
        assert.equal(await page.evaluate(() => fixture.resizeStarted), 1, 'one resize request in flight');
        await page.evaluate(() => fixture.releaseResize());
        await page.waitForFunction(() => fixture.resizeStarted === 2 && fixture.resizeActive === 0);
        assert.equal(await page.evaluate(() => fixture.resizePeak), 1, 'resize requests never overlap');
        assert.equal(await page.evaluate(() => fixture.inputs.filter(n => n.kind === 'resize').at(-1).width), 650, 'latest size is delivered');
        await page.setViewport({ width: 1440, height: 1000 });
        await page.goto('http://127.0.0.1:18764/whatsapp/archive', { waitUntil: 'networkidle0' });
        await page.waitForSelector('[aria-label="Open WhatsApp Remote overlay"]');
        await page.click('[aria-label="Open WhatsApp Remote overlay"]');
        await page.waitForSelector('.whatsapp-web-floating');
        // The production row of tools: the place picker on Web, then the media and viewer controls.
        await page.evaluate(() => {
            Object.assign(fixture.status, { display: 'web', mediaAvailable: true, choices: {
                primary: { open: false, view: true, interact: true, recommended: false, notice: null },
                secondary: { open: true, view: true, interact: true, recommended: false, notice: null } } });
            emitStatus();
        });
        await page.waitForSelector('.whatsapp-web-floating-tools .native-ui-place-button');
        // Both presets reflow to the exact content box, including tiny final
        // drag steps, narrow screens and short landscape screens.
        for (const [width, height] of [[1440,1000], [320,600], [390,844], [740,360]]) {
            await page.setViewport({width,height});
            for (const preset of ['phone','desktop']) {
                if (!await page.$(`.whatsapp-web-floating.layout-${preset}`)) await windowOption(`Switch to ${preset === 'phone' ? 'mobile' : preset} layout`);
                await interactionMode('Interact');
                await page.waitForSelector('.whatsapp-web-floating .whatsapp-web-frame-shell.interactive');
                await interactionMode('View only');
                await page.waitForFunction(() => !document.querySelector('.whatsapp-web-floating .whatsapp-web-frame-shell.interactive'));
                await windowOption('Fit to screen');
                await page.waitForFunction(() => {
                    const shell = document.querySelector('.whatsapp-web-floating .whatsapp-web-frame-shell');
                    const img = shell?.querySelector('img');
                    return img && +img.dataset.viewportWidth === shell.clientWidth && +img.dataset.viewportHeight === shell.clientHeight;
                });
                const box = await page.$eval('.whatsapp-web-floating', n => { const r=n.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}; });
                assert.ok(box.x >= 8 && box.y >= 8 && box.x+box.width <= width-7 && box.y+box.height <= height-7, 'floating window fits screen');
                assert.ok(await page.$eval('.whatsapp-web-floating-titlebar', n => {
                    const bar=n.getBoundingClientRect();
                    return [...n.querySelectorAll('.whatsapp-web-floating-app,.whatsapp-web-floating-heading,.whatsapp-web-floating-controls,.whatsapp-web-floating-tools')].every(child => {
                        const r=child.getBoundingClientRect();
                        return r.top >= bar.top && r.bottom <= bar.bottom && r.left >= bar.left && r.right <= bar.right;
                    });
                }), 'floating identity and controls stay inside the title bar');
                // Each tool, not only their row: on 12-07 a phone-width row ended at the right edge and its place
                // picker sat past the left one.
                const tools = await page.$eval('.whatsapp-web-floating-tools', n => {
                    const row=n.getBoundingClientRect();
                    const items=[...n.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0);
                    return { names: items.map(b => b.getAttribute('aria-label') || b.textContent), outside: items.filter(b => { const r=b.getBoundingClientRect(); return r.left < row.left - 0.5 || r.right > row.right + 0.5; })
                        .map(b => b.getAttribute('aria-label') || b.textContent), place: n.querySelector('.native-ui-place-button')?.getAttribute('aria-label') };
                });
                assert.equal(tools.place, 'WhatsApp Remote place: Web');
                for (const name of [tools.place, 'WhatsApp interaction mode: View only', 'Viewer media', 'Viewer tools']) {
                    assert.ok(tools.names.includes(name), 'missing viewer control: ' + name);
                }
                assert.deepEqual(tools.outside, [], 'every tool fits the window at ' + width + ' × ' + height + ' (' + preset + ')');
                await windowOption('Restore size');
                const grip=await page.$('.corner-se'), rect=await grip.boundingBox();
                await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
                await page.mouse.down();await page.mouse.move(rect.x+rect.width/2-3,rect.y+rect.height/2-3);await page.mouse.up();
                await page.waitForFunction(() => {
                    const shell=document.querySelector('.whatsapp-web-floating .whatsapp-web-frame-shell'), img=shell?.querySelector('img');
                    return img && +img.dataset.viewportWidth === shell.clientWidth && +img.dataset.viewportHeight === shell.clientHeight;
                });
            }
        }
        await page.click('[aria-label="Minimize WhatsApp Remote overlay"]');
        await page.waitForFunction(() => fixture.inputs.filter(n=>n.kind==='resize').at(-1)?.visible === false);
        await page.click('[aria-label="Restore WhatsApp Remote overlay"]');
        await page.waitForFunction(() => fixture.inputs.filter(n=>n.kind==='resize').at(-1)?.visible === true);
        await page.setViewport({width:1440,height:1000});
        if (!await page.$('.whatsapp-web-floating.layout-desktop')) await windowOption('Switch to desktop layout');
        // The production archive uses an iframe behind the floating window.
        // Pointer capture must keep a fast resize connected across that frame.
        await page.evaluate(() => {
            const frame=document.createElement('iframe');frame.id='resize-iframe-fixture';
            frame.srcdoc='<body>Archive fixture</body>';
            frame.style.cssText='position:fixed;inset:0;width:100%;height:100%;z-index:10';
            document.body.append(frame);
        });
        const before=await page.$eval('.whatsapp-web-floating',n=>{const r=n.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};});
        const resizeGrip=await (await page.$('.corner-se')).boundingBox();
        const dx=Math.min(260,1432-before.x-before.width),dy=Math.min(190,992-before.y-before.height);
        await page.mouse.move(resizeGrip.x+resizeGrip.width/2,resizeGrip.y+resizeGrip.height/2);
        await page.mouse.down();
        await page.mouse.move(resizeGrip.x+resizeGrip.width/2+dx,resizeGrip.y+resizeGrip.height/2+dy,{steps:4});
        await page.mouse.up();
        const after=await page.$eval('.whatsapp-web-floating',n=>{const r=n.getBoundingClientRect();return{width:r.width,height:r.height};});
        assert.equal(after.width,before.width+dx,'resize crosses underlying archive iframe');
        assert.equal(after.height,before.height+dy,'both resize axes reach the pointer');
        await page.$eval('#resize-iframe-fixture',n=>n.remove());
        await page.click('[aria-label="Close WhatsApp Remote overlay"]');
        await page.click('a[href*="/platform/whatsapp-web"]');
        await page.waitForSelector('.whatsapp-web-workspace');
        assert.equal(await page.$('[aria-label="Open WhatsApp Remote overlay"]'), null);
        await page.evaluate(() => window.fixtureNavigate('/whatsapp/archive'));
        await page.waitForSelector('[aria-label="Open WhatsApp Remote overlay"]');
        assert.equal(await page.$('.whatsapp-web-workspace'), null, 'other account tabs regain normal layout');
        assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--whatsapp-web-viewport-height')), '', 'viewport listener cleans up');
        const shell = 'adwaita';
        await page.setViewport({ width: 1920, height: 940 });
        await page.goto('http://127.0.0.1:18764/platform/whatsapp-web?runtimeBindingId=fixture&choices=1');
        await page.waitForSelector('#operator-sidebar', { visible: true });
        assert.equal(await page.evaluate(() => document.querySelector("[data-workspace-shell]")?.dataset.workspaceShell), shell);
        await page.waitForSelector('.native-ui-choice button', { visible: true });
        assert.equal(await page.$$eval('.native-ui-choice', nodes => nodes.length), 2);
        await page.click('.native-ui-choice [data-variant="primary"]');
        await page.waitForSelector('.whatsapp-web-frame');
        const viewer = await page.evaluate(() => ({
            width: document.querySelector('.whatsapp-web-frame-shell').clientWidth,
            pane: document.querySelector('.operator-content').clientWidth,
        }));
        console.log(shell, viewer);
        assert.ok(viewer.width > 1500 && viewer.width >= viewer.pane - 2, shell + ' uses the entire pane');
        await page.click('[aria-label="Close WhatsApp Remote"]');
        for (const width of [1440, 1024, 390]) {
            await page.setViewport({ width, height: 940 });
            await page.goto('http://127.0.0.1:18764/fixture/messages');
            await page.waitForSelector('.configured-messages-list button', { visible: true });
            const layout = await page.evaluate(() => {
                const list = document.querySelector('.configured-messages-list');
                const pane = document.querySelector('.configured-messages-editor').getBoundingClientRect();
                const longLabel = list.querySelectorAll('button')[1];
                const picker = document.querySelector('.configured-messages-picker');
                const main = document.querySelector('.operator-content');
                return { gap: pane.width ? pane.left - list.getBoundingClientRect().right : null,
                    overflow: Math.max(longLabel.scrollHeight - longLabel.clientHeight, main.scrollWidth - main.clientWidth, list.scrollWidth - list.clientWidth,
                        picker.scrollWidth - picker.clientWidth) };
            });
            console.log(shell, width, layout);
            assert.ok(layout.overflow <= 1, 'message picker fits its column');
            if (width === 1440) assert.ok(layout.gap >= 12, 'message list and editor are separated');
            if (width === 390) assert.equal(layout.gap, null, 'only the picker appears initially');
            if (layout.gap === null) {
                const message = '.configured-messages-list li:nth-child(33) button';
                await page.click(message);
                await page.waitForSelector('.configured-messages-editor', { visible: true });
                await page.click('.configured-messages-back');
                await page.waitForSelector('.configured-messages-list', { visible: true });
                await page.waitForFunction(selector => {
                    const row = document.querySelector(selector);
                    const rect = row.getBoundingClientRect();
                    return document.activeElement === row && rect.top >= 0 && rect.bottom <= innerHeight;
                }, { timeout: 5000 }, message);
                if (width === 390) {
                    await page.click('[aria-label="Filter messages"]');
                    await page.waitForFunction(() => {
                        const field = document.querySelector('[aria-label="Topic"]')?.getBoundingClientRect();
                        return field && field.height && field.top >= 0 && field.bottom <= innerHeight;
                    }, { timeout: 5000 });
                }
            }
        }
        assert.deepEqual(errors, []);
        if (out)
            fs.writeFileSync(path.join(out, (firefox ? 'firefox' : 'chromium') + '-workspace-results.json'), JSON.stringify(measurements, null, 2));
        console.log('PASS actual Accounts page and OperatorLayout: five viewports, full viewer, no workspace scroll, launcher scope, navigation cleanup');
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
