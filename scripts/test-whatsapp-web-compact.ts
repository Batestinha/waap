import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { WhatsAppWebCompactAdapter, type CompactLayoutHealth } from '../src/platform/operatorConsole/whatsappWebCompact';
import { checkBusinessAttachments, checkBusinessContactInfo, checkBusinessTools, readWhatsAppApp } from '../src/platform/webCompatibility/businessTools';
import { checkGroupInfo, checkOpenChatFits } from '../src/platform/webCompatibility/groupInfo';
import { atCompactSizes, checkControl, fits } from '../src/platform/webCompatibility/panelControls';

// Offline fixture only. All requests are intercepted; never navigate a linked account here.
async function main(): Promise<void> {
  const profile = mkdtempSync(path.join(tmpdir(), 'wabp-compact-browser-'));
  const evidence = process.env.WABP_COMPACT_EVIDENCE_DIR;
  const browser = await puppeteer.launch({
    headless:true, userDataDir:profile,
    ...(process.env.PUPPETEER_EXECUTABLE_PATH ? {executablePath:process.env.PUPPETEER_EXECUTABLE_PATH} : {}),
    args:['--no-sandbox','--disable-dev-shm-usage']
  }).catch(error => { rmSync(profile,{recursive:true,force:true}); throw error; });
  try {
    const page = await browser.newPage();
    const html = readFileSync('tests/fixtures/whatsapp-web-compact.html','utf8');
    if (process.env.WABP_COMPACT_TIMEOUT_MS) page.setDefaultTimeout(Number(process.env.WABP_COMPACT_TIMEOUT_MS));
    await page.setRequestInterception(true);
    page.on('request', request => { void request.respond({status:200,contentType:'text/html',body:html}); });
    const health: CompactLayoutHealth[] = [];
    const adapter = await WhatsAppWebCompactAdapter.install(page, next => health.push(next));
    await page.setViewport({width:380,height:780,deviceScaleFactor:2});
    await page.goto('https://web.whatsapp.com', {waitUntil:'domcontentloaded'});
    await page.waitForSelector('html[data-wabp-compact="ready"]');
    assert.equal(health.at(-1)?.state,'ready');
    assert.equal(await page.evaluate(() => (window as any).__wabpCompactInstalled),undefined,'page scripts cannot see adapter globals');
    const bounds = (selector: string) => page.$eval(selector, element => {
      const rect=element.getBoundingClientRect();
      return {x:Math.round(rect.x),y:Math.round(rect.y),width:Math.round(rect.width),height:Math.round(rect.height),visible:getComputedStyle(element).visibility};
    });
    assert.deepEqual(await bounds('[data-wabp-part="side"]'),{x:0,y:0,width:380,height:780,visible:'visible'});
    assert.equal((await bounds('#rail')).visible,'hidden');
    assert.deepEqual(await page.$$eval('.empty-column', nodes => nodes.map(node => getComputedStyle(node).borderLeftWidth)),['0px','0px'],'closed animated columns leave no lines over chats');
    await page.click('#show-notice');
    await page.waitForSelector('[data-wabp-part="dialog"]');
    assert.equal(health.at(-1)?.backAvailable,true,'modal participates in Back from the chat list');
    const dialog = await bounds('[role="dialog"]');
    assert.ok(dialog.x >= 8 && dialog.x + dialog.width <= 372 && dialog.y >= 0 && dialog.y + dialog.height <= 780,'desktop-sized modal fits the phone viewport');
    assert.equal(await page.$eval('[role="dialog"]', n => n.scrollWidth-n.clientWidth),0,'dialog content wraps instead of cropping');
    if (evidence) { mkdirSync(evidence,{recursive:true}); await page.screenshot({path:path.join(evidence,'compact-dialog.png')}); }
    await page.click('#continue');
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
    await adapter.toggleNavigation();
    await new Promise(resolve=>setTimeout(resolve,160));
    assert.equal(health.at(-1)?.backAvailable,true,'navigation rail participates in Back');
    assert.equal(await adapter.closeNavigation(),true);
    assert.equal(await adapter.closeNavigation(),false,'closing navigation is idempotent');
    await new Promise(resolve=>setTimeout(resolve,160));
    assert.equal(health.at(-1)?.backAvailable,false,'chat list allows leaving the workspace');
    await page.evaluate(() => { const menu = document.createElement('div'); menu.id = 'fixture-menu'; menu.setAttribute('role', 'menu'); menu.textContent = 'Synthetic menu'; document.body.append(menu); });
    await new Promise(resolve=>setTimeout(resolve,160));
    assert.equal(health.at(-1)?.backAvailable,true,'root menu participates in Back');
    await page.$eval('#fixture-menu', menu => menu.remove());
    await new Promise(resolve=>setTimeout(resolve,160));
    assert.equal(health.at(-1)?.backAvailable,false);
    await adapter.toggleNavigation();
    assert.equal((await bounds('#rail')).visible,'visible');
    await page.click('[data-navbar-item-index="1"]');
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-wabp-nav-open'));
    if (evidence) { mkdirSync(evidence,{recursive:true}); await page.screenshot({path:path.join(evidence,'compact-list.png')}); }
    await page.click('#open-chat');
    await page.waitForSelector('html[data-wabp-chat="true"]');
    assert.equal(health.at(-1)?.chatOpen,true);
    assert.equal(health.at(-1)?.backAvailable,true);
    assert.equal((await bounds('[data-wabp-part="side"]')).visible,'hidden');
    assert.deepEqual(await bounds('[data-wabp-part="main"]'),{x:0,y:0,width:380,height:780,visible:'visible'});
    assert.equal(await page.$eval('#main', element => element.hasAttribute('data-wabp-part')),false,'inline pinned-message dialog must not turn the conversation into a modal host');
    assert.equal(await page.$eval('#pinned-message', element => element.hasAttribute('data-wabp-part')),false,'non-modal pinned-message dialog keeps its native layout');
    assert.equal((await bounds('#pinned-message')).y,64,'pinned strip stays below the chat header');
    assert.equal((await bounds('#pinned-message')).height,49);
    assert.ok((await bounds('.messages')).height>300,'message history retains the conversation space');
    assert.equal(await page.$eval('textarea', element => {
      const rect=element.getBoundingClientRect();
      return document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)===element;
    }),true,'pinned-message wrappers do not cover the composer');
    await page.click('#chat-notice');
    await page.waitForSelector('#main [data-wabp-part="dialog"]');
    assert.equal(await page.$eval('#main', element => element.hasAttribute('data-wabp-part')),false,'a true nested modal must not restyle the conversation root');
    assert.deepEqual(await bounds('[data-wabp-part="main"]'),{x:0,y:0,width:380,height:780,visible:'visible'});
    const nestedDialog=await bounds('#main [data-wabp-part="dialog"]');
    assert.ok(nestedDialog.x>=8 && nestedDialog.x+nestedDialog.width<=372 && nestedDialog.y>=0 && nestedDialog.y+nestedDialog.height<=780,'true nested modal still fits the viewport');
    await page.click('#continue');
    await page.waitForFunction(() => !document.querySelector('.modal-host'));
    // Native WhatsApp portals its emoji reaction menu beside the message menu.
    // Its role=dialog does not make it a full-screen modal or backdrop.
    await page.evaluate(() => {
      const portal = document.createElement('div');
      portal.id = 'message-menu-fixture';
      portal.style.cssText = 'position:fixed;left:150px;top:300px;z-index:200';
      portal.innerHTML = '<div role="menu"><button id="fixture-reply" onclick="this.dataset.clicked=\'yes\'">Reply</button></div><div style="position:absolute;top:-50px;left:0"><div><div role="dialog"><div role="menu"><button>Reaction</button></div></div></div></div>';
      document.body.append(portal);
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(await page.$eval('#message-menu-fixture [role="dialog"]', n => n.hasAttribute('data-wabp-part')), false, 'reaction menu keeps its native anchored layout');
    await page.click('#fixture-reply');
    assert.equal(await page.$eval('#fixture-reply', n => (n as HTMLElement).dataset.clicked), 'yes', 'reaction popup must not cover the message menu');
    await page.$eval('#message-menu-fixture', n => n.remove());
    await page.type('textarea','Synthetic café test');
    assert.equal(await page.$eval('textarea', element => (element as HTMLTextAreaElement).value),'Synthetic café test');
    await page.click('#info');
    await page.waitForSelector('[data-wabp-part="drawer"]');
    assert.deepEqual(await bounds('[data-wabp-part="drawer"]'),{x:0,y:0,width:380,height:780,visible:'visible'});
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-wabp-part="drawer"]'));
    assert.ok(await page.$('#main'));
    // Settings/navigation uses an additional desktop column behind several
    // animation wrappers; expanding only the outer pane leaves a 170px strip.
    await page.evaluate(() => {
      const drawer = document.querySelector('.drawer')!;
      drawer.innerHTML = '<div style="position:absolute;left:64px;width:45%;height:100%;border-left:1px solid"><div style="position:relative;height:0"><span style="display:block;position:absolute;width:100%;height:780px"><div style="position:absolute;inset:0;display:flex;flex-direction:column;background:#111b21"><header><h1>Settings</h1></header><div id="settings-scroll" style="flex:1;min-height:0;overflow:auto"><p>Settings stay legible at the native font size.</p><div style="height:800px"></div><button id="settings-action" style="width:100%" onclick="this.dataset.clicked=\'yes\'">Notifications</button></div></div></span></div></div>';
    });
    await page.waitForSelector('[data-wabp-part="drawer-frame"]');
    for (const viewport of [{width:380,height:780}, {width:338,height:288}]) {
      await page.setViewport({...viewport,deviceScaleFactor:2});
      const body = await bounds('#settings-scroll');
      assert.ok(body.width >= viewport.width-2 && body.x <= 1, 'nested settings column fills the compact window');
      assert.ok(body.y + body.height <= viewport.height, 'settings scroll area fits short windows');
      await page.click('#settings-action');
      assert.equal(await page.$eval('#settings-action', n => (n as HTMLElement).dataset.clicked), 'yes', 'off-screen settings remain reachable by native scrolling');
      assert.equal(await page.$eval('#settings-action', n => getComputedStyle(n).fontSize), '16px');
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-wabp-part="drawer-frame"]'));
    await page.evaluate(() => {
      const drawer = document.querySelector('.drawer')!;
      document.querySelector('#layout')!.insertBefore(drawer, document.querySelector('.side'));
      drawer.innerHTML = '<div style="position:absolute;left:64px;width:45%;height:100%;background:#111b21"><header><h1>Calls</h1></header><div id="side"><div id="pane-side"><button id="new-call">New call</button></div></div></div>';
    });
    await page.waitForSelector('.drawer [data-wabp-part="drawer-frame"]');
    assert.equal(await page.$eval('.side', n => n.getAttribute('data-wabp-part')), 'side', 'Calls duplicate IDs do not replace the chat anchor');
    assert.deepEqual(await bounds('.drawer [data-wabp-part="drawer-frame"]'),{x:0,y:0,width:338,height:288,visible:'visible'});
    await page.click('#new-call');
    await page.evaluate(() => {
      const inspector = document.createElement('div'); inspector.id='right-inspector'; inspector.tabIndex=-1;
      inspector.innerHTML='<header>Group info</header><button>Inspector action</button>';
      inspector.style.background='#111b21'; document.querySelector('#layout')!.append(inspector); inspector.focus();
    });
    await page.waitForSelector('#right-inspector[data-wabp-drawer-top]');
    await page.$eval('.drawer', n => { (n as HTMLElement).tabIndex=-1; (n as HTMLElement).focus(); });
    await page.waitForSelector('.drawer[data-wabp-drawer-top]');
    await page.$eval('#new-call', n => { n.addEventListener('click', () => (n as HTMLElement).dataset.clicked='yes'); });
    await page.click('#new-call');
    assert.equal(await page.$eval('#new-call', n => (n as HTMLElement).dataset.clicked), 'yes', 'new left drawer is actionable above an existing right inspector');
    await page.$eval('#right-inspector', n => n.remove());
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-wabp-part="drawer-frame"]'));
    await page.evaluate(() => {
      const modal = document.createElement('div');
      modal.id = 'media-fixture'; modal.setAttribute('role','dialog'); modal.setAttribute('aria-modal','true');
      modal.innerHTML = '<div data-testid="media-hub-modal"><div data-testid="popup-contents"><div style="display:flex;height:64px;width:600px"><div style="width:150px">Media from all chats</div><div style="width:100%"><div role="tablist" style="display:flex"><button role="tab">Media</button><button role="tab">Docs</button><button role="tab">Links</button></div></div><div style="display:flex"><button>Search</button><button>Close</button></div></div></div></div>';
      document.body.append(modal);
    });
    await page.waitForSelector('#media-fixture[data-wabp-part="dialog"]');
    for (const tab of await page.$$('#media-fixture [role="tab"]')) {
      const rect = await tab.boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= 338, 'Media tabs stay within the compact dialog');
      assert.equal(await tab.evaluate(n => getComputedStyle(n).whiteSpace), 'nowrap', 'Media labels remain whole words');
      await tab.click();
    }
    await page.$eval('#media-fixture', n => {
      const row = document.createElement('div'); row.style.cssText='display:flex;width:100%';
      row.innerHTML='<label for="poll-switch" style="width:100%">Allow multiple answers</label><div style="position:relative;min-width:40px;height:24px"><input id="poll-switch" type="checkbox" role="switch" style="position:absolute;inset:0;width:100%;height:100%;margin:0"></div>';
      n.append(row);
    });
    assert.equal((await bounds('#poll-switch')).width, 40, 'native switch track and hit target do not collapse');
    await page.click('#poll-switch');
    assert.equal(await page.$eval('#poll-switch', n => (n as HTMLInputElement).checked), true);
    await page.$eval('#media-fixture', n => n.remove());
    if (evidence) await page.screenshot({path:path.join(evidence,'compact-chat.png')});
    await page.setViewport({width:740,height:360,deviceScaleFactor:2});
    assert.deepEqual(await bounds('[data-wabp-part="main"]'),{x:0,y:0,width:740,height:360,visible:'visible'});
    for (const viewport of [{width:338,height:288}, {width:1280,height:318}]) {
      await page.setViewport({...viewport,deviceScaleFactor:1});
      const main = await bounds('#main'), composer = await bounds('textarea');
      assert.equal(main.height,viewport.height,'native minimum height does not hide the composer in short viewers');
      assert.ok(composer.y >= 0 && composer.y + composer.height <= viewport.height,'composer remains visible in short portrait and wide windows');
      await page.click('textarea');
      await page.type('textarea',' short');
      assert.ok((await page.$eval('textarea', element => (element as HTMLTextAreaElement).value)).endsWith(' short'));
    }
    await page.setViewport({width:1280,height:900,deviceScaleFactor:1});
    assert.equal((await bounds('#rail')).visible,'visible');
    assert.equal((await bounds('.side')).width,512,'desktop layout retains its own column sizes');
    assert.deepEqual(await page.$$eval('.empty-column', nodes => nodes.map(node => getComputedStyle(node).borderLeftWidth)),['1px','1px'],'desktop keeps its panel geometry');
    // Reproduce the native portal offsets and the middle editor column seen on linked accounts.
    await page.evaluate(() => {
      const fixtures = document.createElement('div');
      fixtures.id = 'compact-panel-fixtures';
      fixtures.innerHTML = '<div style="position:fixed;left:-202px;bottom:70px;width:560px;z-index:50">' +
        '<ul data-testid="expressions-panel" style="width:560px;height:508px;margin:0;padding:0;background:white"><button id="stickers-tab">Stickers</button></ul></div>';
      document.body.append(fixtures);
    });
    await atCompactSizes(page, async () => {
      await fits(page, '[data-testid="expressions-panel"]');
      await checkControl(page, '#stickers-tab');
    });
    await page.$eval('#compact-panel-fixtures', n => {
      n.innerHTML = '<div data-testid="drawer-middle" style="position:absolute;left:240px;width:150px;top:0;height:100%;background:white">' +
        '<div data-testid="media-editor-canvas"></div><button id="preview-close">Close</button></div>';
    });
    await atCompactSizes(page, async () => {
      const editor = await bounds('[data-testid="drawer-middle"]');
      assert.equal(editor.x, 0);
      assert.equal(editor.width, await page.evaluate(() => innerWidth));
      await checkControl(page, '#preview-close');
    });
    await page.$eval('#compact-panel-fixtures', n => {
      n.innerHTML = '<div style="position:fixed;left:95px;top:170px;z-index:100"><div role="menu" style="width:210px;background:white">' +
        Array.from({length:10}, (_, i) => '<button role="menuitem" style="display:block;height:40px">Action ' + i + '</button>').join('') + '</div></div>';
    });
    await atCompactSizes(page, async () => {
      await fits(page, '#compact-panel-fixtures [role="menu"]');
      await page.$eval('#compact-panel-fixtures button:last-child', n => n.scrollIntoView({block:'nearest'}));
      await checkControl(page, '#compact-panel-fixtures button:last-child');
    });
    // A menu opened near the bottom edge is anchored by its bottom. With more
    // items than the space above, native layout puts its first items off-screen.
    await page.$eval('#compact-panel-fixtures', n => {
      n.innerHTML = '<div style="position:fixed;left:8px;bottom:calc(100vh - 184px);z-index:100"><div role="menu" style="width:210px;background:white">' +
        Array.from({length:9}, (_, i) => '<button role="menuitem" style="display:block;height:36px">Action ' + i + '</button>').join('') + '</div></div>';
    });
    await atCompactSizes(page, async () => {
      await fits(page, '#compact-panel-fixtures [role="menu"]');
      await checkControl(page, '#compact-panel-fixtures button:first-child');
      // The adapter fits menus again shortly after a resize; a strip below the menu stays free to tap.
      await page.waitForFunction(() => innerHeight - document.querySelector('#compact-panel-fixtures [role="menu"]')!.getBoundingClientRect().bottom >= 40);
      await page.$eval('#compact-panel-fixtures button:last-child', n => n.scrollIntoView({block:'nearest'}));
      await checkControl(page, '#compact-panel-fixtures button:last-child');
    });
    // A coach mark is an anchored, non-modal role=dialog portal. It must not
    // become a full-screen host that takes every tap on the page behind it.
    await page.$eval('#compact-panel-fixtures', n => {
      n.innerHTML = '<button id="behind-tip" style="position:fixed;left:20px;top:20px;z-index:90">Behind</button>';
      const portal = document.createElement('div');
      portal.id = 'coach-mark-fixture';
      portal.innerHTML = '<div style="position:absolute;left:60px;top:120px;z-index:100"><div role="dialog" style="width:170px;background:black;color:white">View recent calls<button>Close</button></div></div>';
      document.body.append(portal);
    });
    await new Promise(resolve => setTimeout(resolve, 400));
    await atCompactSizes(page, async () => {
      await checkControl(page, '#behind-tip');
      await checkControl(page, '#coach-mark-fixture button');
    });
    await page.$eval('#coach-mark-fixture', n => n.remove());
    // WhatsApp's Calls tip points at the hidden navigation rail.
    await page.evaluate(() => {
      const tip = document.createElement('div');
      tip.id = 'rail-tip-fixture';
      tip.innerHTML = '<div data-testid="popover" style="position:fixed;left:2px;top:4px;z-index:801"><div role="dialog" data-testid="voip-calling-nav-nux-tooltip" style="width:230px;height:60px;background:black"></div></div>';
      document.body.append(tip);
    });
    await atCompactSizes(page, async () => { await checkControl(page, '#behind-tip'); });
    await page.$eval('#rail-tip-fixture', n => n.remove());
    await page.$eval('#compact-panel-fixtures', n => {
      n.innerHTML = '<div data-testid="poll-creation-modal" style="position:fixed;inset:8px;z-index:100;background:white">' +
        '<div style="display:flex;flex-direction:column;height:100px;overflow:hidden"><div style="min-height:95px">Question</div>' +
        '<div style="overflow:auto"><button id="poll-option" style="height:45px">Option</button></div>' +
        '<div data-testid="poll-creation-one-more-option-hint" style="min-height:40px">Options</div></div></div>';
    });
    await page.$eval('#poll-option', n => n.scrollIntoView({block:'center'}));
    await checkControl(page, '#poll-option');
    await page.$eval('#compact-panel-fixtures', n => n.remove());
    await page.keyboard.press('Escape');
    await page.waitForSelector('html[data-wabp-chat="false"]');
    await page.setViewport({width:380,height:780,deviceScaleFactor:2});
    await checkGroupInfo(page, 'Fixture group');
    // React and Forward: moved inside the pane onto the bubble's top edge, and reachable from the bubble. When the top
    // edge is under the header, at the top of the list, over the bubble's body (WhatsApp draws it at z-index 200).
    const photo = '[data-testid="conv-msg-fixture-photo"] [data-testid="msg-container"]';
    for (const [size, hiddenTop] of [[{width:390,height:740},false],[{width:240,height:340},false],[{width:390,height:740},true],[{width:240,height:340},true]] as const) {
      const where = size.width + (hiddenTop ? ', top edge under the header' : '');
      await page.setViewport({...size,deviceScaleFactor:2});
      // Its top edge 40px into the list, or 60px above it.
      await page.$eval(photo, (n, hidden) => { n.scrollIntoView({block:'start'}); n.closest('.messages')!.scrollTop += hidden ? 60 : -40; }, hiddenTop);
      const bubble = await bounds(photo);
      const listTop = (await bounds('#main header')).y + (await bounds('#main header')).height;
      const hover = {x: bubble.x + bubble.width / 2, y: Math.max(bubble.y, listTop) + 8};
      await page.mouse.move(hover.x, hover.y);
      await page.waitForSelector('[data-wabp-bar-fit] [data-testid="reaction-entry-point"]');
      await new Promise(resolve => setTimeout(resolve, 300));
      const react = await bounds(photo + ' [data-testid="reaction-entry-point"]');
      assert.ok(react.x >= 0 && react.x + react.width <= size.width, 'React is inside the pane at ' + where + ': ' + JSON.stringify(react));
      if (hiddenTop) assert.ok(react.y >= listTop, 'React is below the header at ' + where + ': ' + JSON.stringify({react, listTop}));
      else assert.ok(react.y + react.height > bubble.y && react.y < bubble.y, 'React straddles the bubble\'s top edge: ' + JSON.stringify({react, bubble}));
      const centre = {x: react.x + react.width / 2, y: react.y + react.height / 2};
      assert.ok(await page.$eval(photo + ' [data-testid="reaction-entry-point"]', (n, c) => n.contains(document.elementFromPoint(c.x, c.y)), centre),
        'nothing covers React at ' + where);
      await page.mouse.move(centre.x, hover.y, {steps:4});
      await page.mouse.click(centre.x, centre.y);
      assert.equal(await page.$eval('body', n => n.dataset.reacted), 'yes', 'the pointer reaches React without the actions closing at ' + where);
      await page.$eval('body', n => { delete n.dataset.reacted; });
      await page.mouse.move(2, 200);
      await page.waitForFunction(() => !document.querySelector('.hover-bar'));
    }
    // At 240px the header's buttons share one row under the name: WhatsApp Business's group header (235px of buttons)
    // and a 1:1 Business chat's (Add to list and four 40px buttons: 242px).
    const headerRows = () => page.$eval('#main header', header => {
      const tops = new Set(Array.from(header.querySelectorAll('.chat-tools button')).map(el => Math.round(el.getBoundingClientRect().top)));
      return {rows: tops.size, height: Math.round(header.getBoundingClientRect().height)};
    });
    await page.setViewport({width:240,height:340,deviceScaleFactor:2});
    await page.waitForFunction(() => document.querySelector('#main header')!.getBoundingClientRect().height < 100);
    { const h = await headerRows(); assert.ok(h.rows === 1 && h.height < 100, JSON.stringify(h)); }
    await page.$eval('#main .chat-tools button[aria-label="Group video call"]', n => {
      n.outerHTML = ['ic-videocam','ic-call','ic-search'].map(name => '<div><button aria-label="' + name + '"><svg viewBox="0 0 24 24"><title>' + name + '</title></svg></button></div>').join('');
    });
    await page.$eval('#main .chat-tools .gap', n => n.remove());
    await page.$eval('#main .chat-tools > div > div:has(button[aria-label="Search"])', n => n.remove());
    { const h = await headerRows(); assert.ok(h.rows === 1 && h.height < 100, JSON.stringify(h)); }
    await checkOpenChatFits(page, 'fixture group with a 1:1 Business header');
    // Once a sender's picture has shown, the chat keeps its gutter: the list unmounts pictures out of view, and the
    // bubbles of a stretch with none would move 46px sideways.
    await page.setViewport({width:390,height:740,deviceScaleFactor:2});
    await page.waitForFunction(selector => Math.round(document.querySelector(selector)!.getBoundingClientRect().x) === 58, {}, photo);
    const before = await bounds(photo);
    await page.$eval('[data-testid="group-chat-profile-picture"]', n => n.remove());
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal((await bounds(photo)).x, before.x, 'the gutter stays when the picture unmounts');
    assert.equal(before.x, 58);
    await page.keyboard.press('Escape');
    await page.waitForSelector('html[data-wabp-chat="false"]');
    // Right to left, as in the live journey's Arabic pass: the sender's picture and the buttons change sides.
    await page.$eval('html', n => { n.dir = 'rtl'; });
    await page.click('#open-group');
    await page.waitForSelector('html[data-wabp-chat="true"]');
    await checkOpenChatFits(page, 'fixture group, right to left');
    await page.keyboard.press('Escape');
    await page.waitForSelector('html[data-wabp-chat="false"]');
    await page.$eval('html', n => { n.removeAttribute('dir'); });
    // WhatsApp Business. The app comes from the connection model; a page without one is unknown, never personal.
    assert.equal(await readWhatsAppApp(page), null);
    await page.$eval('body', n => { n.dataset.platform = 'android'; });
    assert.equal(await readWhatsAppApp(page), 'personal');
    await page.$eval('body', n => { n.dataset.platform = 'smba'; });
    assert.equal(await readWhatsAppApp(page), 'business');
    // The live journey's Tools stages against the synthetic Business drawer: Tools sits below the fold of a short
    // rail, the profile editor opens in the drawer's next column under the list's higher native z-index, and a
    // Meta One row arrives above Business profile after the list.
    const stages: string[] = [];
    await checkBusinessTools(page, adapter, stage => stages.push(stage));
    assert.deepEqual(stages, ['Business tools', 'Business quick replies', 'Business lists', 'Business catalog', 'Business profile', 'Business tools back to chats']);
    assert.equal(await page.$('#biz-drawer'), null, 'Chats closes Tools');
    assert.equal(await page.$('#meta-one'), null, 'no click landed on the Meta One row that arrives after the list');
    await adapter.toggleNavigation();
    await page.click('#tools');
    await page.click('[data-testid="biz-tools-biz-profile"]');
    await page.waitForSelector('[data-testid="drawer-middle"][data-wabp-column-top]');
    assert.equal(await page.$('[data-testid="drawer-left"][data-wabp-column-top]'), null, 'only the opened column goes on top');
    await page.click('#profile-close');
    await page.waitForFunction(() => !document.querySelector('[data-wabp-column-top]'));
    await page.$eval('#biz-drawer', n => n.remove());
    await page.$eval('#tools title', n => { n.textContent = 'ic-store'; });
    await page.click('#open-chat');
    await page.waitForSelector('html[data-wabp-chat="true"]');
    await checkBusinessAttachments(page);
    assert.ok(await page.$('#main'), 'closing the attachment menu keeps the chat open');
    await page.click('#info');
    await page.waitForSelector('[data-wabp-part="drawer"]');
    await checkBusinessContactInfo(page, '[data-wabp-part="drawer"]');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-wabp-part="drawer"]'));
    await page.keyboard.press('Escape');
    await page.waitForSelector('html[data-wabp-chat="false"]');
    await page.$eval('#layout', element => element.remove());
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-wabp-compact'));
    const deadline = Date.now()+18000;
    while(health.at(-1)?.state!=='unavailable' && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(health.at(-1)?.state,'unavailable','lost anchors trigger the server fallback beacon');
    assert.ok(health.every(value=>Object.keys(value).sort().join(',')==='backAvailable,chatOpen,navAvailable,state'),'beacons contain no content');
    adapter.close();
    console.log('PASS compact list, dialogs, pinned message, chat, composer, navigation, drawers, Group info controls and return, Business tools, profile and attachments, portrait/landscape, desktop, isolated world, and anchor-loss fallback');
  } finally { await browser.close(); rmSync(profile,{recursive:true,force:true}); }
}
void main().catch(error=>{console.error(error);process.exitCode=1;});
