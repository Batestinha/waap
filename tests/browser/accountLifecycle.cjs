const assert = require('node:assert/strict');
const fs = require('node:fs');
const {join, resolve} = require('node:path');
const puppeteer = require('puppeteer');
// The fixture runs the production entry, manifest and routes. Every request is intercepted before network access.
require('tsx/cjs');
const {createDefaultOperatorConsoleModules} = require('../../src/platform/operatorConsole/defaultModules.ts');
const {workspacePresentation} = require('../../src/platform/operatorConsole/workspacePresentation.ts');
const modules = createDefaultOperatorConsoleModules({primaryDevice:true,dovecote:true}).map(m=>workspacePresentation(m.manifest));
const manifest = {generatedAt:new Date().toISOString(),product:{name:'WABP',version:'fixture'},
  frontend:{buildId:null,stale:false}, remote:{enabled:false,mode:'local'},modules};
const assets = resolve(process.argv[2] || 'dist/operator-console-client');
const index = fs.readFileSync(join(assets,'index.html'),'utf8');
const accountPath = '/platform/whatsapp-accounts-providers';
const origin = 'http://wabp-fixture.test';
const phone = '+12025550101';
const account = { whatsAppAccountId: 'fixture-giz', displayName: 'Giz.ela', phoneNumber: phone, formattedPhoneNumber: phone, wid: '12025550101@c.us', appType:'personal', sessionIds:['fixture-session'], providerLinks:[], lastReadyAt: null };
const runtime = { whatsAppAccountId: account.whatsAppAccountId, whatsAppAccountDisplayName: account.displayName, whatsAppSessionId:'fixture-session',
  whatsAppSessionWid:account.wid, whatsAppSessionState:'READY', runtimeBindingId:'fixture-binding', envFile:'.env.fixture', bot:{running:true}, operatorConsole:{running:true} };
const bot = {...runtime, label:account.displayName, running:true, managed:true};
const slot = { key:'u0a1',state:'registered',account,app:'whatsapp',androidUser:0,index:1,profileName:account.displayName,phoneNumber:phone,takesAccount:false,checkedAt:null };
const number = {id:'sim-fixture',accountId:null,number:'+12025550102',label:'Fixture SIM',lifecycle:'active',onCard:true};
const scope = {id:'profile-1',kind:'GROUP_BUNDLE',name:'Shared replies'};
const affirmative = { roles:[], assignments:[], overrides:[], permissionCatalog:[], domains:[], suspensions:[], suspensionsAllowed:false };
const start = async () => {
  const browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium-browser', headless:true,
    args:['--disable-dev-shm-usage','--disable-background-networking','--disable-extensions','--no-sandbox'] });
  const errors = [];
  try {
    for(const width of [1440,390]) {
      const page = await browser.newPage();
      await page.setViewport({width,height:900});
      const requests = [];
      let mode = 'online', source = 'managed', phoneUnavailable = false;
      const data = (path, request) => {
        if(path === '/api/v1/operator-console/manifest') return manifest;
        if(path === '/api/v1/operator-console/session') return {provider:'local',operatorId:'fixture',displayName:'Fixture',authorizationKind:'owner',permissions:{launch:true,full:true}};
        if(path === '/api/v1/accounts') return {accounts:[{...account,
          providerLinks:[{providerId:'whatsmeow',role:'bot',status:mode === 'online' ? 'LINKED' : 'UNLINKED'}],
          viewerLink:{status:mode === 'online' ? 'UNLINKED' : 'LINKED',lastReadyAt:mode === 'online' ? null : '2026-12-10T12:00:00Z'}}],
          runtimes:[{...runtime, whatsAppSessionState: mode === 'online' ? 'READY' : 'UNLINKED'}],
          sessions:[runtime], launcher:{logs:'',lifecycleActionsAvailable:false}};
        if(path === '/api/v1/runtime-context') return {bots:[bot], counts:{total:1,running:1,managed:1},defaultRuntimeBindingId:bot.runtimeBindingId};
        if(path === '/api/v1/dovecote/inventory') return {available:source==='managed',numbers:source==='managed'?[{...number,id:'held',accountId:account.whatsAppAccountId,number:phone},number]:[]};
        if(path === '/api/v1/primary-device/inventory') return {available:true,slots:[slot]};
        if(path === '/api/v1/primary-device/accounts/fixture-session') return {available:true,slot,app:'whatsapp',moveTo:[],relinks:[],linkedDevices:null,job:null};
        if(path === '/api/v1/primary-device/onboarding') return {available:false,onboarding:null};
        if(path === '/api/v1/dovecote/status') return {available:false};
        if(path === '/api/v1/whatsapp-web/status') return {state:'stopped',running:false,viewerCount:0,settings:{defaultMode:'view'},identityStatus:'unknown'};
        if(path === '/api/v1/primary-device/workspace-link/fixture-session') return { link:null };
        if(path === '/api/v1/primary-device/workspace-link') return {state:'linked',whatsAppSessionId:'fixture-session'};
        if(path === '/api/v1/whatsapp-sessions/fixture-session/link') return {session:{whatsAppSessionId:'fixture-session',state:'UNLINKED',active:false,providers:[{providerId:'whatsmeow',status:'UNLINKED',linked:false,canLink:true}]}};
        if(path === '/api/v1/container-runtime') return {accounts:[],runtimeControls:{enabled:false}};
        if(path === '/api/v1/permissions') return affirmative;
        if(path.includes('/actions/subowner.')) return {result:[]};
        if(path === '/api/v1/scopes/list') return [scope];
        if(path.includes('/language-packs/control-panel')) return {defaultLocale:'en',preferences:[],installedLocales:['en'],installedPacks:[],sourcePacks:[]};
        if(path.includes('/operator-console/controls')) return {controls:[]};
        if(path.includes('/notifications')) return {items:[],unread:0};
        return {};
      };
      await page.setRequestInterception(true);
      page.on('request', async req => {
        const url=new URL(req.url());
        if (url.protocol==='data:') return req.continue();
        if (url.origin!==origin) return req.abort();
        if (/^\/(?:assets\/)?[\w.-]+\.(?:js|css)$/.test(url.pathname)) {
          return req.respond({status:200,contentType:url.pathname.endsWith('.js')?'application/javascript; charset=utf-8':'text/css',
            body:fs.readFileSync(join(assets,url.pathname.slice(1)))});
        }
        if (url.pathname.startsWith('/api/')) {
          requests.push({method:req.method(),path:url.pathname,query:url.search,body:req.postData()});
          if(phoneUnavailable && url.pathname==='/api/v1/primary-device/inventory') return req.respond({status:503,contentType:'application/json',body:JSON.stringify({error:'Fixture inventory offline'})});
          return req.respond({status:200,contentType:'application/json',body:JSON.stringify(data(url.pathname,req))});
        }
        if(req.isNavigationRequest()) return req.respond({status:200,contentType:'text/html',body:index});
        return req.respond({status:204});
      });
      page.on('pageerror',err=>errors.push(String(err)));
      const go = path => page.goto(origin+path,{waitUntil:'domcontentloaded'});
      const wait = (selector, label) => page.waitForFunction((s,t)=>[...document.querySelectorAll(s)].some(e=>e.textContent.includes(t)),{timeout:10000},selector,label);
      const click = async(selector,label) => {
        await wait(selector,label);
        const el=await page.evaluateHandle((s,t)=>[...document.querySelectorAll(s)].find(e=>e.textContent.includes(t)),selector,label);
        await el.asElement().click(); await el.dispose();
      };
      const stages = () => page.$$eval('.account-lifecycle-stages > a',els=>els.map(e=>({label:e.getAttribute('aria-label'),href:e.getAttribute('href')})));
      const accountOverview = () => click('a','Giz.ela · Account overview');
      try {
        await go(accountPath);
        await wait('.account-lifecycle-stages','Registered');
        let rows=await stages();
        assert.equal(rows.length,4); assert(rows[0].label.includes('Dovecote')); assert(rows[2].label.endsWith('Online')); assert(rows[3].label.endsWith('Unlinked'));
        assert.deepEqual(await page.$$eval('.operator-local-nav a',el=>el.map(x=>x.textContent)),['Accounts','Device pool','Number inventory']);
        assert(!requests.some(r=>r.path.includes('/whatsapp-web/viewers')||r.path.includes('/whatsapp-sessions/')||r.path.includes('workspace-link')||r.method!=='GET'));
        await click('.account-lifecycle-stages a','Viewer · Chromium');
        await wait('button','Link with the primary device');
        assert.equal(new URL(page.url()).searchParams.get('device'),'web');
        assert.equal(new URL(page.url()).searchParams.get('account'),account.whatsAppAccountId);
        assert(!requests.some(r=>r.path.endsWith('/fixture-session/link')));
        await click('button','Link with the primary device');
        await wait('[data-ui=alert]','linked WhatsApp Web');
        const recovery=requests.find(r=>r.method==='POST' && r.path==='/api/v1/primary-device/workspace-link');
        assert.deepEqual(JSON.parse(recovery.body),{whatsAppSessionId:'fixture-session'});
        await accountOverview();
        await wait('.account-lifecycle-stages','Registered');
        await wait('.account-settings-links','Fallback replies');
        await click('.account-settings-links a','Administrators and access');
        await wait('h3','Subowners'); assert.equal(await page.$('input[placeholder="Find a person"]'),null);
        assert(!requests.some(r=>r.path.endsWith('/actions/account.list')));
        await click('.account-settings-back','Account overview');
        await click('.account-lifecycle-stages a','Primary device');
        await wait('.m-section','Android'); assert(!requests.some(r=>r.path.endsWith('/fixture-session/link')));
        mode='reverse'; source='external'; await go(accountPath);
        await wait('.account-lifecycle-stages','External number'); rows=await stages();
        assert(rows[2].label.endsWith('Unlinked')); assert(rows[3].label.endsWith('Linked'));
        await click('.account-lifecycle-stages a','Bot · whatsmeow');
        await wait('button','Recover bot connection');
        assert.equal(new URL(page.url()).searchParams.get('device'),'bot');
        await accountOverview(); await click('.account-lifecycle-stages a','Telephony');
        await wait('.m-section','managed outside Dovecote');
        mode='online';source='managed';await go(accountPath);
        await click('a','Connect this number');
        await page.waitForSelector('input[aria-label="WhatsApp number"]',{visible:true});
        assert.equal(await page.$eval('input[aria-label="WhatsApp number"]',e=>e.value),number.number);
        phoneUnavailable=true;
        await go(accountPath); await wait('.account-lifecycle-stages','Inventory unavailable');
        assert(await page.$eval('.account-lifecycle-stages',el=>el.scrollWidth<=el.clientWidth+1));
        console.log(width+'px: account lifecycle, independent viewer repair, bot recovery, named settings, external and available number, unavailable phone inventory passed');
      } catch(err) { console.error('Fixture at',new URL(page.url()).pathname, JSON.stringify((await page.$eval('body',e=>e.innerText)).slice(0,1600)),errors,requests.map(r=>r.method+' '+r.path).slice(-20)); throw err; }
      await page.close();
    }
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
};
start().catch(e=>{console.error(e);process.exitCode=1;});
