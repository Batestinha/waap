import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { WhatsAppWebCompactAdapter, type CompactLayoutHealth } from '../src/platform/operatorConsole/whatsappWebCompact';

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
    await page.type('textarea','Synthetic café test');
    assert.equal(await page.$eval('textarea', element => (element as HTMLTextAreaElement).value),'Synthetic café test');
    await page.click('#info');
    await page.waitForSelector('[data-wabp-part="drawer"]');
    assert.deepEqual(await bounds('[data-wabp-part="drawer"]'),{x:0,y:0,width:380,height:780,visible:'visible'});
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-wabp-part="drawer"]'));
    assert.ok(await page.$('#main'));
    if (evidence) await page.screenshot({path:path.join(evidence,'compact-chat.png')});
    await page.setViewport({width:740,height:360,deviceScaleFactor:2});
    assert.deepEqual(await bounds('[data-wabp-part="main"]'),{x:0,y:0,width:740,height:360,visible:'visible'});
    await page.setViewport({width:1280,height:900,deviceScaleFactor:1});
    assert.equal((await bounds('#rail')).visible,'visible');
    assert.equal((await bounds('.side')).width,512,'desktop layout retains its own column sizes');
    assert.deepEqual(await page.$$eval('.empty-column', nodes => nodes.map(node => getComputedStyle(node).borderLeftWidth)),['1px','1px'],'desktop keeps its panel geometry');
    await page.keyboard.press('Escape');
    await page.waitForSelector('html[data-wabp-chat="false"]');
    await page.setViewport({width:380,height:780,deviceScaleFactor:2});
    await page.$eval('#layout', element => element.remove());
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-wabp-compact'));
    const deadline = Date.now()+18000;
    while(health.at(-1)?.state!=='unavailable' && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(health.at(-1)?.state,'unavailable','lost anchors trigger the server fallback beacon');
    assert.ok(health.every(value=>Object.keys(value).sort().join(',')==='backAvailable,chatOpen,navAvailable,state'),'beacons contain no content');
    adapter.close();
    console.log('PASS compact list, no phantom borders, uncropped modal and action, chat, composer, navigation, drawer, Escape, portrait/landscape, desktop, isolated world, and anchor-loss fallback');
  } finally { await browser.close(); rmSync(profile,{recursive:true,force:true}); }
}
void main().catch(error=>{console.error(error);process.exitCode=1;});
