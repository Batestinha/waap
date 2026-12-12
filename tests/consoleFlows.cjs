// Offline only. Pass a built client directory and an optional screenshot directory.
const fs = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const puppeteer = require('puppeteer');
const assert = require('node:assert/strict');
const baseline = process.env.BASELINE === '1';
const [dir, shots] = process.argv.slice(2);
const present = Function(stripTypeScriptTypes(fs.readFileSync('src/platform/operatorConsole/workspacePresentation.ts','utf8')).replace('export function','function')+';return workspacePresentation')();
const pages = [
  ['chat-archive','Chats','conversations'],['crews','Roster','crews'],['scopes','Bot Profiles','scopes'],
  ['whatsapp-web','Native UI','whatsAppWeb'],['whatsapp-accounts-providers','Accounts','whatsAppAccountsProviders'],
  ['plugin-catalog','Plugins','pluginCatalog'],['operator-notifications','Attention','notifications'],
  ['operator-overview','Diagnostics','overview'],['operator-statistics','Statistics','statistics'],['ai-routing','AI Routing','aiRouting'],
  ['platform-language','Language','language'],['primary-device','Device pool','primaryDevice']
].map(([id,title,renderer],order)=>({id,title,navLabel:title,renderer,order,apiPath:'/api/'+id,path:'/'+id,
  ...(id==='chat-archive'?{runtimeContext:'single-required'}:{}),
  rendererOptions: id==='plugin-catalog'? {sideload:{queryKey:'sideload'},updates:{policyPath:'/api/update-policy',updateAllPath:'/api/update-all'}}:
    id==='operator-notifications'?{preferencesApiPath:'/api/prefs'}:{}}));
const manifest={product:{name:'WABP'},modules:[present({id:'demo',pages,permissions:[],actions:[],controls:[]})]};
const bots=['Alba','Birch'].map((label,i)=>({label,whatsAppAccountDisplayName:label,runtimeBindingId:'b'+i,whatsAppAccountId:'a'+i,whatsAppSessionId:'s'+i,running:true,bot:{running:true},crew:{role:i?'worker':'employer',crewId:'demo',employerBindingId:'b0'}}));
const [employer,member]=bots.map(b=>({id:b.runtimeBindingId,displayName:b.label,linked:true,desiredRunning:true}));
const summary={critical:1,active:1,warning:0,unread:1,collection:{stale:false}},now=new Date().toISOString(),from=new Date(Date.now()-6*86400000).toISOString();
const policy={archiveAllManagedGroups:true,communityMemberAccess:true,scopePolicies:{}};
const fixtures={manifest,session:{displayName:'Operator',provider:'oidc',authorizationKind:'owner',permissions:{full:true}},'runtime-context':{bots,counts:{total:2,running:2}},summary,
  'crew.overview':{result:{crews:[{id:'demo',employer,employerBindingId:'b0',workers:[{bindingId:'b1',binding:member,readiness:{groups:{gaps:[]}}}]}],available:[]}},
  'crew.inbox':{result:{bots:bots.map(b=>({bindingId:b.runtimeBindingId,name:b.label,standing:b.crew.role})),items:['Riverside club','Alex'].map((title,i)=>({type:'chat',chat:{id:i?'alex@s.whatsapp.net':'club@g.us',defaultSender:'b1',kind:i?'personal':'group',title,messageCount:4,lastMessage:{text:'Hello',sentAt:now,authorName:'Alex',type:'text'},lastMessageAt:now,bots:[{bindingId:'b0',present:false,acts:false},{bindingId:'b1',present:true,acts:true}]}})),total:2}},
  'whatsapp-accounts-providers':{runtimes:bots,sessions:[],accounts:bots.map(b=>({whatsAppAccountId:b.whatsAppAccountId,displayName:b.label,providerLinks:[],sessionIds:[]}))},
  'operator-statistics':{crews:[],commands:[],series:[],from,historicalFrom:from,started:from,totals:{messages:23},averageSendMs:null},
  'operator-notifications':{generatedAt:now,summary,notifications:[{id:'power',title:'Service unavailable',primaryLabel:'Alba',severity:'critical',domain:'runtime',detail:'Service did not respond.',occurredAt:now,actions:[]}]},
  inventory:{available:false,numbers:[],slots:[]},list:[{name:'Club profile',kind:'GROUP',id:'club',pluginCount:1}],
  'plugin-store':{plugins:['Club Calendar','Photo Library','Weather'].map((name,i)=>({name,pluginId:'sample'+i,installed:true,installedVersion:'1.2.0',latestCompatibleVersion:'1.3.0',category:'Tools',description:'Example plugin for club members.',updateAvailable:i===2}))},
  'update-policy':{enabled:true,exemptPluginIds:['sample2']},archive:{policy},'archive-policy':{policy},
  'chat-surfaces':{},view:{schemaVersion:1,html:'<html><body></body></html>',total:0,pageInfo:{nextCursor:null,hasNextPage:false}},messages:{items:[]},delivery:[],capabilities:{canSend:true,refreshIntervalMs:0,mentionOptions:[],messageKinds:['text']},'native-capabilities':{controls:[]},preview:{routes:[]}
};
fixtures.tree={orphanChildGroups:[],standaloneGroups:[],communities:[],groups:[],roots:fixtures.list};
fixtures.detail=fixtures.list[0];
async function run(browser,width,lang){
  const page=await browser.newPage();
  const errors=[],writes=[],missing=new Set();
  await page.setViewport({width,height:width<600?800:940});
  await page.evaluateOnNewDocument(language=>Object.defineProperty(navigator,'language',{get:()=>language}),lang);
  await page.setRequestInterception(true);
  page.on('request',req=>{
    const url=new URL(req.url());
    if(url.hostname!=='test.invalid')return req.abort();
    const f=req.resourceType()==='document'?'index.html':url.pathname.slice(1);
    const key=f.split('/').pop();
    if(/^(index.html|(?:assets\/index-[\w-]+|main)\.(js|css)|manifest.json|icons\/[\w.-]+)$/.test(f)&&fs.existsSync(dir+'/'+f))
      return req.respond({contentType:({'html':'text/html','js':'text/javascript','css':'text/css','svg':'image/svg+xml'})[f.split('.').pop()],body:fs.readFileSync(dir+'/'+f)});
    let payload=fixtures[key];
    if(key==='operator-notifications'&&url.searchParams.get('q'))payload={...payload,notifications:[]};
    if(req.method()!=='GET')writes.push({key,data:req.postData()});
    if(!payload)missing.add(f);
    return req.respond({status:payload?200:404,contentType:'application/json',body:JSON.stringify(payload||{error:'Fixture omitted'})});
  });
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message.slice(0,200))});
  const wait=(ms=300)=>new Promise(resolve=>setTimeout(resolve,ms));
  const go=async path=>{
    if(page.url()==='about:blank') await page.goto('http://test.invalid'+path);
    else await page.evaluate(path=>{history.pushState(null,'',path);dispatchEvent(new PopStateEvent('popstate'))},path);
    await wait(340);
  };
  const button=async text=>{await page.evaluate(text=>{
    const button=[...document.querySelectorAll('button')].find(x=>x.offsetWidth&&x.innerText.includes(text));
    if(!button)throw new Error('Missing button '+text);
    button.click();
  },text);await wait()};
  const shot=async label=>{
    await wait(100);
    const [text,overflow]=await page.evaluate(()=>[document.body.innerText,document.documentElement.scrollWidth-window.innerWidth]);
    console.log(width,label,overflow,text.replaceAll('\n',' ').slice(-240));
    if(!baseline)assert.equal(overflow,0,label+' overflow');
    if(shots)await page.screenshot({path:shots+'/'+width+'-'+lang+'-'+label+'.png'});
    return text;
  };
  const cancel=async()=>{await page.keyboard.press('Escape');await wait(400)};
  await go('/chats?chatId=club%40g.us');
  await page.waitForFunction(()=>document.body.innerText.includes('Riverside club'),{timeout:5000});
  await wait(400);
  const reply=await shot('reply');
  if(!baseline){
    assert.match(reply,/Send as\s*Birch\s*Alba is not in this group/);
    await page.click('.crew-bar-all');
    await wait();
    await page.focus('input[aria-label="Find a crew or bot"]');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(()=>document.activeElement.tagName),'BUTTON');
    await shot('context');
    await cancel();
    assert(await page.evaluate(()=>document.activeElement.classList.contains('crew-bar-all')));
  }
  await go('/chats?inbox=list');await button('Filters');await shot('filters');
  if(!baseline){
    await page.click('input[aria-label="Bot Profile"]');
    await wait();
    assert.match(await page.evaluate(()=>document.body.innerText),/Club profile/);
    await page.keyboard.press('Enter');await wait();
    await button('Clear filters');
    assert(!page.url().includes('profileId'));
  }
  await cancel();
  await go('/crews?crewId=demo');await shot('roster');
  if(!baseline){
    await button('Remove');
    assert.match(await shot('remove'),/Birch will become/);
    await button('Remove and promote');
    await page.waitForSelector('.ant-form-item-explain-error',{timeout:2000});
    await page.type('.ant-modal textarea','Membership review');
    const workers=fixtures['crew.overview'].result.crews[0].workers;
    workers.push({bindingId:'b2',binding:{...member,id:'b2',displayName:'Cedar'}});
    await button('Remove and promote');
    assert.match(await shot('changed'),/roster changed/);
    assert.equal(await page.$eval('.ant-modal textarea',x=>x.value),'Membership review');
    workers.pop();
    await cancel();
  }
  await go('/plugin-catalog?view=updates');
  if(!baseline)await button('Review updates');
  const updates=await shot('updates');
  if(!baseline){
    assert.match(updates,/Weather.*1.2.0 → 1.3.0.*Excluded from automatic updates/);
    const plugin=fixtures['plugin-store'].plugins[2];
    plugin.latestCompatibleVersion='1.4.0';
    await button('Update all (1)');
    await page.waitForFunction(()=>document.body.innerText.includes('Available updates changed'),{timeout:2000});
    plugin.latestCompatibleVersion='1.3.0';
    await cancel();
  }
  await go('/settings/archive?account=a0');await shot('archive');
  if(!baseline){
    await page.click('.archive-policy-form input[type=checkbox]');
    await button('Review changes');
    assert.match(await shot('archive-review'),/On → Off/);
    fixtures['archive-policy'].policy={...policy,communityMemberAccess:false};
    await button('Apply changes');
    assert.match(await page.evaluate(()=>document.body.innerText),/Archive settings changed/);
    fixtures['archive-policy'].policy=policy;
    await cancel();
  }
  await go('/operator-notifications');await shot('alerts');
  await page.type('.m-filter-search input','unknown');await wait(550);
  const empty=await shot('filtered');
  if(!baseline){
    assert.match(empty,/No matching alerts/);
    await button('Clear filters');
    assert.equal(await page.$eval('.m-filter-search input',el=>el.value),'');
    assert(!writes.some(x=>['crew.worker.remove','archive-policy','update-all'].includes(x.key)));
  }
  console.log('Missing', [...missing].join(', '),'requests',writes.map(x=>x.key));
  await page.close();
  assert.deepEqual(errors,[]);
}
(async()=>{
  if(shots)fs.mkdirSync(shots,{recursive:true});
  const browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/chromium-browser',args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  try {for(const width of (process.env.WIDTHS||'1440').split(',').map(Number))await run(browser,width,process.env.LANG_TEST||'en');}
  finally {await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
