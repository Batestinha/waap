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
const freeSlot = { ...slot, key: 'u0a2', index: 2, state: 'free', account: null, profileName: null, phoneNumber: null, takesAccount: true };
const number = {id:'sim-fixture',accountId:null,number:'+12025550102',label:'Fixture SIM',lifecycle:'active',onCard:true};
const healthyProfile = {
  id: 'main-sim', phoneNumber: phone, number: phone, label: null, nickname: null, iccidTail: '0101',
  account, lifecycle: 'active', onCard: true, enabled: true, retention: { state: 'ok', dueAt: null },
  carrier: 'test-carrier', serviceProvider: 'Fixture Mobile', collectEveryHours: null
};
const atRiskProfile = {
  ...healthyProfile, ...number, phoneNumber: number.number, iccidTail: '0102', account: null, enabled: false,
  retention: { state: 'due', dueAt: '2026-12-16T12:00:00Z' }
};
const scope = {id:'profile-1',kind:'GROUP_BUNDLE',name:'Shared replies'};
const affirmative = { roles:[], assignments:[], overrides:[], permissionCatalog:[], domains:[], suspensions:[], suspensionsAllowed:false };
const chat = {
  id: '12025550120@s.whatsapp.net', kind: 'personal', title: 'Rita Fixture',
  lastMessageAt: null, messageCount: 0, former: false, fixture: false, ignored: false, dismantled: false,
  bots: [{ bindingId: bot.runtimeBindingId, present: true, acts: true }]
};
const group = { id: 'walkers@g.us', chatId: 'walkers@g.us', displayName: 'Walking club', enrollmentStatus: 'ACTIVE' };
const groupChat = { ...chat, id: group.chatId, title: group.displayName, kind: 'group' };
const start = async () => {
  const browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium-browser', headless:true,
    args:['--disable-dev-shm-usage','--disable-background-networking','--disable-extensions','--no-sandbox'] });
  const errors = [];
  try {
    for (const skin of ['m3', 'breeze']) for (const width of [1440, 390]) {
      const page = await browser.newPage();
      await page.setViewport({width,height:900});
      await page.evaluateOnNewDocument(value => {
        if (window.top === window) localStorage.setItem('wabp-console-skin', value);
      }, skin);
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
        if(path === '/api/v1/primary-device/status') return {
          available: true, slots: [slot, freeSlot], activity: { kind: 'idle', text: 'Idle' },
          device: { reachable: true, booted: true, androidUsers: [{ id: 0, label: 'Owner', running: true }], apps: [] }
        };
        if(path === '/api/v1/primary-device/accounts/fixture-session') return {available:true,slot,app:'whatsapp',moveTo:[],relinks:[],linkedDevices:null,job:null};
        if(path === '/api/v1/primary-device/onboarding') return {available:false,onboarding:null};
        if(path === '/api/v1/dovecote/status') return source === 'external' ? {available:false} : {
          available: true, reachable: true, profiles: [healthyProfile, atRiskProfile],
          carriers: [{ id: 'test-carrier', rule: { name: 'Fixture carrier' } }]
        };
        if(path === '/api/v1/whatsapp-web/status') return {state:'stopped',running:false,viewerCount:0,settings:{defaultMode:'view'},identityStatus:'unknown'};
        if(path === '/api/v1/whatsapp-web/compatibility-target') return {targets:[]};
        if(path === '/api/v1/primary-device/workspace-link/fixture-session') return { link:null };
        if(path === '/api/v1/primary-device/workspace-link') return {state:'linked',whatsAppSessionId:'fixture-session'};
        if(path === '/api/v1/whatsapp-sessions/fixture-session/link') return {session:{whatsAppSessionId:'fixture-session',state:'UNLINKED',active:false,providers:[{providerId:'whatsmeow',status:'UNLINKED',linked:false,canLink:true}]}};
        if(path === '/api/v1/container-runtime') return {accounts:[],runtimeControls:{enabled:false}};
        if(path === '/api/v1/permissions') return affirmative;
        if(path.includes('/actions/subowner.')) return {result:[]};
        if(path === '/api/v1/scopes/list') return [scope];
        if(path === '/api/v1/operator-console/actions/crew.overview') return {result:{
          crews:[{id:'fixture-crew',employerBindingId:bot.runtimeBindingId,
            employer:{id:bot.runtimeBindingId,displayName:bot.label,linked:true,desiredRunning:true},
            workers:[{bindingId:'fixture-worker',binding:{id:'fixture-worker',displayName:'Birch',linked:false,desiredRunning:true},
              readiness:{groups:{gaps:[]}}}]}],
          available:[{id:'fixture-solo',displayName:'Cedar',linked:true,desiredRunning:false}]
        }};
        if(path === '/api/v1/operator-console/actions/crew.inbox') return { result: {
          crewId: bot.runtimeBindingId, bots: [{ bindingId: bot.runtimeBindingId, name: bot.label, standing: 'solo' }],
          items: [{ type: 'chat', chat }, { type: 'chat', chat: groupChat }], total: 2, nextCursor: null,
          counts: { people: 1, communities: 0, groups: 1, fixtures: 0, former: 0 }
        } };
        if(path === '/api/v1/operator-console/actions/chat.serving') return {result:{crews:[],chatId:chat.id,kind:'person'}};
        if(path === '/api/v1/whatsapp/contacts') return {rows:[]};
        if(path === '/api/v1/whatsapp/contact-actions') return {name:chat.title, number:'12025550120', saved:true, commonGroups:[]};
        if(path === '/api/v1/chat/archive/view') return {schemaVersion:1,html:'<html><body></body></html>',total:0,pageInfo:{nextCursor:null,hasNextPage:false}};
        if(path === '/api/v1/chat/archive/messages') return {items:[]};
        if(path === '/api/v1/whatsapp/delivery') return [];
        if(path === '/api/v1/whatsapp/native-capabilities') return {controls:[]};
        if(path === '/api/v1/whatsapp/capabilities') return {canSend:true,refreshIntervalMs:0,mentionOptions:[],messageKinds:['text']};
        if(path === '/api/v1/groups/tree') return {ok:true,groups:[group],communities:[],standaloneGroups:[group],orphanChildGroups:[],bindings:[],selectedBinding:null};
        if(path === '/api/v1/groups/' + encodeURIComponent(group.chatId) + '/live') return {
          status:group, metadata:{displayName:group.displayName}, nativeControls:{targetKind:'standalone',role:{},controls:[]},
          participants:[
            {wid:'12025550122@s.whatsapp.net',identityId:'zed',displayName:'Zed',isBot:false,isAdmin:true},
            {wid:'12025550121@s.whatsapp.net',identityId:'ana',displayName:'Ana',isBot:false,isAdmin:false}
          ]
        };
        if(path === '/api/v1/whatsapp/native-controls') return {controls:[]};
        if(path === '/api/v1/operator-console/chat-surfaces') return {
          chatId: chat.id, runtimeBindingId: bot.runtimeBindingId, panels: [],
          settingsSections: [
            {id:'greetings',pluginId:'fixture-tools',pluginName:'Fixture Tools',title:'Greetings',placement:'own',order:0,rows:[],summary:'A greeting for this contact'}
          ]
        };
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
      const wait = (selector, label) => page.waitForFunction(
        (s, t) => [...document.querySelectorAll(s)].some(e => e.textContent.toLowerCase().includes(t)),
        {timeout:10000}, selector, label.toLowerCase()
      );
      const click = async(selector,label) => {
        await wait(selector,label);
        const el = await page.evaluateHandle(
          (s, t) => [...document.querySelectorAll(s)].find(e => e.textContent.toLowerCase().includes(t)),
          selector, label.toLowerCase()
        );
        await el.asElement().click(); await el.dispose();
      };
      const directoryLink = '.account-directory a';
      const connectionLink = '.account-connections a';
      const openAccount = () => click(directoryLink, 'Giz.ela');
      const accountOverview = () => click('a','Giz.ela · Account overview');
      try {
        await go(accountPath);
        await wait(directoryLink, 'Bot · Online');
        assert.equal(await page.$eval('html', el => el.dataset.skin), skin);
        assert.equal(await page.$(connectionLink), null);
        const navLabels = skin === 'breeze' ? ['Accounts', 'Device Pool', 'Number Inventory'] : ['Accounts', 'Device pool', 'Number inventory'];
        assert.deepEqual(await page.$$eval('.operator-local-nav a', links => links.map(link => link.textContent)), navLabels);
        assert(!requests.some(r=>r.path.includes('/whatsapp-web/viewers')||r.path.includes('/whatsapp-sessions/')||r.path.includes('workspace-link')||r.method!=='GET'));
        await openAccount();
        await wait(connectionLink, 'Registered');
        assert.equal(await page.$$eval('.m-detail-back', buttons => buttons.length), 1);
        assert.equal(await page.$('.operator-header button[aria-label^="Back to"]'), null);
        const connections = await page.$$eval(connectionLink, links => links.map(link => link.textContent));
        assert.equal(connections.length, 4);
        assert(connections[0].includes('Dovecote'));
        assert(connections[2].includes('Online'));
        assert(connections[3].includes('Unlinked'));
        await click(connectionLink, 'WhatsApp Web viewer');
        await wait('button','Link with the primary device');
        assert.equal(new URL(page.url()).searchParams.get('device'),'web');
        assert.equal(new URL(page.url()).searchParams.get('account'),account.whatsAppAccountId);
        assert(!requests.some(r=>r.path.endsWith('/fixture-session/link')));
        await click('button','Link with the primary device');
        await wait('[data-ui=alert]','linked WhatsApp Web');
        const recovery=requests.find(r=>r.method==='POST' && r.path==='/api/v1/primary-device/workspace-link');
        assert.deepEqual(JSON.parse(recovery.body),{whatsAppSessionId:'fixture-session'});
        await accountOverview();
        await wait(connectionLink, 'Registered');
        await wait('body', 'Account tools');
        assert(!requests.some(r=>r.path.endsWith('/actions/account.list')));
        await click(connectionLink, 'Primary device');
        await wait('.m-section','Android'); assert(!requests.some(r=>r.path.endsWith('/fixture-session/link')));
        mode='reverse'; source='external'; await go(accountPath);
        await wait(directoryLink, 'Bot · Unlinked');
        await openAccount();
        await wait(connectionLink, 'External number');
        const reversed = await page.$$eval(connectionLink, links => links.map(link => link.textContent));
        assert(reversed[2].includes('Unlinked'));
        assert(reversed[3].includes('Linked'));
        await click(connectionLink, 'Bot connection');
        await wait('button','Recover bot connection');
        assert.equal(new URL(page.url()).searchParams.get('device'),'bot');
        await accountOverview(); await click(connectionLink, 'Telephony');
        await wait('.m-section','managed outside Dovecote');
        mode='online';source='managed';await go(accountPath);
        await click('a','Connect this number');
        await page.waitForSelector('input[aria-label="WhatsApp number"]',{visible:true});
        assert.equal(await page.$eval('input[aria-label="WhatsApp number"]',e=>e.value),number.number);
        phoneUnavailable=true;
        await go(accountPath);
        await openAccount();
        await wait(connectionLink, 'Inventory unavailable');
        assert(await page.$eval('.account-connections',el=>el.scrollWidth<=el.clientWidth+1));

        await click('.operator-local-nav a', 'Device pool');
        await wait('.primary-device-user', 'Owner');
        await wait('.primary-device-app', 'Room for one account');
        assert.equal(await page.$$eval('.primary-device-app .m-row', rows => rows.length), 1);
        assert.equal(await page.$('.primary-device-page table'), null);
        await click('.primary-device-app button', 'Giz.ela');
        await wait(connectionLink, 'Bot connection');

        await click('.operator-local-nav a', 'Number inventory');
        await wait('.dovecote-number-list button', 'Fixture SIM');
        assert.match(await page.$eval('.dovecote-number-list button', row => row.textContent), /Fixture SIM.*Activity due/);
        await page.type('input[aria-label="Find a phone number"]', '0102');
        assert.equal(await page.$$eval('.dovecote-number-list button', rows => rows.length), 1);
        await click('.dovecote-number-list button', 'Fixture SIM');
        await wait('[role="dialog"]', 'Next activity');
        assert.equal(await page.$('[role="dialog"] .m-facts'), null);
        await click('[role="dialog"] button', 'Carrier and SIM details');
        await wait('[role="dialog"] .m-facts', 'Fixture carrier');
        assert(await page.$eval('[role="dialog"]', el => el.scrollWidth <= el.clientWidth + 1));

        await go('/chats?' + new URLSearchParams({chatId:chat.id,panel:'settings'}));
        await wait('.whatsapp-info-profile', chat.title);
        const infoRow = '.whatsapp-info-row';
        await wait(infoRow, 'A greeting for this contact');
        assert.match(await page.$eval('.whatsapp-info-block.is-plugin', el => el.textContent), /From Fixture Tools/);
        await click(infoRow, 'Greetings');
        await wait('.whatsapp-info-detail-header h2', 'Greetings');
        await page.waitForFunction(() => document.activeElement.matches('.whatsapp-info-detail-header h2'));
        assert.equal(new URL(page.url()).searchParams.get('info'), 'plugin-fixture-tools-greetings');
        await page.click('button[aria-label="Back to Settings"]');
        await page.waitForFunction(() => document.activeElement.dataset.infoPage === 'plugin-fixture-tools-greetings');
        await click(infoRow, 'Groups in common');
        await wait('.whatsapp-info', 'No groups in common');
        await go('/chats?' + new URLSearchParams({chatId:chat.id,panel:'settings',info:'technical'}));
        await wait('.whatsapp-info-detail-header h2', 'Technical details');
        await page.click('button[aria-label="Back to Settings"]');
        await wait(infoRow, 'Contact details');
        assert.equal(new URL(page.url()).searchParams.get('info'), null);

        await go('/chats?' + new URLSearchParams({chatId:group.chatId,panel:'settings',info:'members'}));
        await wait('.member-list .m-row', 'Zed');
        assert.deepEqual(await page.$$eval('.member-list .m-row-heading strong', names => names.map(name => name.textContent)), ['Ana', 'Zed']);
        await page.type('input[aria-label="Search members"]', 'zed');
        await page.waitForFunction(() => document.querySelectorAll('.member-list .m-row').length === 1);
        assert.match(await page.$eval('.member-list .m-row-subtitle', el => el.textContent), /Admin/);
        assert.equal(await page.$('.member-list button.m-row-main'), null);

        await go('/bot/crews');
        await wait('.roster-identities', 'Cedar');
        await click('.roster-identities button', 'Birch + Giz.ela');
        await wait('.roster-identities', 'Link required');
        assert.match(await page.$eval('.roster-identities', el => el.textContent), /Giz\.ela.*Employer/);
        assert.equal(await page.$$eval('.roster-identities [aria-label^="Remove "]', buttons => buttons.length), 2);
        console.log(`${skin} at ${width}px: accounts, inventories, chat details, group members and Roster passed`);
      } catch(err) { console.error('Fixture at',new URL(page.url()).pathname, JSON.stringify((await page.$eval('body',e=>e.innerText)).slice(0,1600)),errors,requests.map(r=>r.method+' '+r.path).slice(-20)); throw err; }
      await page.close();
    }
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
};
start().catch(e=>{console.error(e);process.exitCode=1;});
