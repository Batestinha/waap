// Offline only. Pass a built client directory and an optional screenshot directory.
const fs = require('node:fs');
const puppeteer = require('puppeteer');
const assert = require('node:assert/strict');
const baseline = process.env.BASELINE === '1';
const [dir, shots] = process.argv.slice(2);
require('tsx/cjs');
const { workspacePresentation: present } = require('../src/platform/operatorConsole/workspacePresentation.ts');
const { installedPluginsPath, waapsPath } = require('../src/platform/operatorConsole/pluginNavigation.ts');
const pages = [
  ['chat-archive','Chats','conversations'],['crews','Roster','crews'],['scopes','Bot Profiles','scopes'],
  ['whatsapp-web','WhatsApp Remote','whatsAppWeb'],['whatsapp-accounts-providers','Accounts','whatsAppAccountsProviders'],
  ['plugin-catalog','Store','pluginCatalog'],['installed-plugins','Plugins','pluginCatalog'],['operator-notifications','Attention','notifications'],
  ['operator-history','History','statistics'],['ai-routing','AI Routing','aiRouting'],
  ['platform-language','Language','language'],['primary-device','Device pool','primaryDevice']
].map(([id,title,renderer],order)=>({id,title,navLabel:title,renderer,order,apiPath:'/api/'+id,path:'/'+id,
  ...(id==='chat-archive'?{runtimeContext:'single-required'}:{}),
  ...(id==='plugin-catalog'?{path:waapsPath,title:'WAAPS'}:{}),
  ...(id==='installed-plugins'?{path:installedPluginsPath,apiPath:'/api/plugin-store'}:{}),
  rendererOptions: id==='installed-plugins'? {installed:true,sideload:{queryKey:'sideload'},updates:{policyPath:'/api/update-policy',updateAllPath:'/api/update-all'}}:
    id==='operator-notifications'?{preferencesApiPath:'/api/prefs'}:{}}));
if (process.env.DEVICE_POOL) {
  const {primaryDeviceModule}=require('../src/platform/operatorConsole/primaryDeviceModule.ts');
  Object.assign(pages.find(page=>page.id==='primary-device'),primaryDeviceModule({primaryDevice:true}).manifest.pages[0]);
  const {dovecoteModule}=require('../src/platform/operatorConsole/dovecoteModule.ts');
  pages.push(dovecoteModule({dovecote:true}).manifest.pages[0]);
}
const manifest={product:{name:'WAAP'},modules:[present({id:'demo',pages,permissions:[],actions:[],controls:[]})]};
manifest.modules.push(present({id:'plugin:sample0',title:'Club Calendar',pages:[
  {id:'sample-settings',renderer:'pluginSettings',title:'Club Calendar',path:'/sample-settings',apiPath:'/api/sample0',rendererOptions:{pluginId:'sample0'}},
  {id:'sample-tool',renderer:'pluginTool',title:'Schedule',path:'/sample-tool',apiPath:'/api/sample0',rendererOptions:{pluginId:'sample0',toolId:'schedule',targets:['group'],controlIds:[]}}
],permissions:[],controls:[],actions:[]}));
const bots=['Alba','Birch'].map((label,i)=>({label,whatsAppAccountDisplayName:label,runtimeBindingId:'b'+i,whatsAppAccountId:'a'+i,whatsAppSessionId:'s'+i,running:true,bot:{running:true},crew:{role:i?'worker':'employer',crewId:'demo',employerBindingId:'b0'}}));
const [employer,member]=bots.map(b=>({id:b.runtimeBindingId,displayName:b.label,linked:true,desiredRunning:true}));
const summary={critical:1,active:1,warning:0,unread:1,collection:{stale:false}},now=new Date().toISOString(),from=new Date(Date.now()-6*86400000).toISOString();
const fixtures={manifest,appearance:{phone:{theme:'light'},desktop:{theme:'light',density:'comfortable'}},session:{displayName:'Operator',provider:'oidc',authorizationKind:'owner',permissions:{full:true}},'runtime-context':{bots,counts:{total:2,running:2}},summary,
  bots: {bots:bots.map(b=>({id:b.runtimeBindingId,name:b.label,whatsAppAccountId:b.whatsAppAccountId,routes:[]})),profiles:[{id:'club',name:'Club profile'}],
    accounts:bots.map(b=>({id:b.whatsAppAccountId,bindingId:b.runtimeBindingId,restrictions:[]})),
    units:{unassigned:[],crews:[{id:'demo',name:'Alba + Birch'}],managed:[{
      id:'riverside',kind:'GROUP',name:'Riverside club',responsible:'Alba + Birch',owner:{crewId:'demo',defaultProfileId:'club'},
      profiles:[{id:'club',name:'Club profile'}],members:[{botId:'b0',bindingId:'b0',name:'Alba',profileId:'club',ready:true,specialist:false,gaps:0,coverage:[]}],chats:[],gaps:0
    }]},rules:[],pendingVoices:0},
  'crew.overview':{result:{crews:[{id:'demo',employer,employerBindingId:'b0',workers:[{bindingId:'b1',binding:member,duties:[],readiness:{groups:{gaps:[]}}}]}],available:[]}},
  'crew.inbox':{result:{bots:bots.map(b=>({bindingId:b.runtimeBindingId,name:b.label,standing:b.crew.role})),items:['Riverside club','Alex'].map((title,i)=>({type:'chat',chat:{id:i?'alex@s.whatsapp.net':'club@g.us',defaultSender:'b1',kind:i?'personal':'group',title,messageCount:4,lastMessage:{text:'Hello',sentAt:now,authorName:'Alex',type:'text'},lastMessageAt:now,bots:[{bindingId:'b0',present:false,acts:false},{bindingId:'b1',present:true,acts:true}]}})),total:2}},
  'whatsapp-accounts-providers':{runtimes:bots,sessions:[],accounts:bots.map(b=>({whatsAppAccountId:b.whatsAppAccountId,displayName:b.label,providerLinks:[],sessionIds:[]}))},
  'operator-history':{crews:[],commands:[],series:[],from,historicalFrom:from,started:from,totals:{messages:23},averageSendMs:null},
  'operator-notifications':{generatedAt:now,summary,notifications:[{id:'power',title:'Service unavailable',primaryLabel:'Alba',severity:'critical',domain:'runtime',detail:'Service did not respond.',occurredAt:now,actions:[]}]},
  inventory:{available:false,numbers:[],slots:[]},list:[{name:'Club profile',kind:'GROUP',id:'club',pluginCount:1}],
  'plugin-store':{plugins:['Club Calendar','Photo Library','Weather'].map((name,i)=>({name,pluginId:'sample'+i,installed:true,installedVersion:'1.2.0',latestCompatibleVersion:'1.3.0',category:'Tools',description:'Example plugin for club members.',updateAvailable:i===2}))},
  'update-policy':{enabled:true,exemptPluginIds:['sample2']},
  'chat-surfaces':{},view:{schemaVersion:1,html:'<html><body></body></html>',total:0,pageInfo:{nextCursor:null,hasNextPage:false}},messages:{items:[]},delivery:[],capabilities:{canSend:true,refreshIntervalMs:0,mentionOptions:[],messageKinds:['text']},'native-capabilities':{controls:[]},preview:{routes:[]}
};
fixtures.tree={orphanChildGroups:[],standaloneGroups:[],communities:[],groups:[],roots:fixtures.list};
fixtures.detail={...fixtures.list[0],pluginInstances:[{pluginId:'sample0',enabled:true}]};
Object.assign(fixtures,{
  provider:{provider:'local',productLabel:'WAAP'},
  detail: { id: 'club', name: 'Club profile', pluginInstances: [{ pluginId: 'sample0', enabled: true }],
    summary: '2 upcoming', rows: [{ label: 'Next event', value: 'Riverside walk · 20 Dec · 10:00' }] },
  'chat.crew.overview':{result:{crewId:'demo',assignments:[],routeOptions:[],sharedPluginIds:[],
    bots:fixtures['crew.inbox'].result.bots.map(bot=>({...bot,enrollmentStatus:'ACTIVE',profile:{id:'club',name:'Club profile',direct:true},acts:true,enabledPluginIds:[]}))}},
  'crew.chats':{result:{bots:fixtures['crew.inbox'].result.bots,communities:[],groups:[],people:{rows:[],total:0}}},
  'transfer-units':fixtures.list,'scope.transfer.overview':{result:{scope:fixtures.detail,ownerBindings:[employer],candidates:[member],plan:null,queuedJobs:null,transfers:[]}},
  onboarding:{available:true,onboarding:null},controls:{controls:[]},targets:[{id:'club@g.us',label:'Riverside club'}],
  'control-panel':{installed:[],available:[],packs:[],languages:[]},'audit.recent':{result:[]},
  overview:{overallStatus:'ok',generatedAt:now,summary:{totalAccounts:2,totalRuntimes:2,whatsappReadyRuntimes:2,runningRuntimes:2,installedPlugins:3,actionRequired:1,pluginUpdates:1},
    health:{database:{ok:true},runtimeBridge:{unavailable:0}},incidents:[],runtimes:[],plugins:{rows:[],installed:3,updatesAvailable:1}},
  status:{available:false,connected:false,settings:{overlayEnabled:false},state:"idle",providers:[],slots:[],capacity:[]},'primary-device':{available:true,slots:[],activity:{kind:'idle',text:'Ready'},capacity:[]},
  'chat.serving':{result:{crews:[],kind:'group',chatId:'club@g.us',fixture:{fixture:false,reason:null,source:null}}},'native-controls':{controls:[]}
});
fixtures.capabilities.attachmentControls=[{key:'media',label:'Photo or video'},{key:'poll',label:'Poll'},{key:'event',label:'Event'}];
async function checkSidebarBrand(page) {
  assert(await page.$eval('#operator-sidebar [data-ui=adwaita-headerbar]', header => {
    const title = header.querySelector('.operator-product-name');
    const menu = document.querySelector('[data-workspace-area=main] > [data-ui=adwaita-headerbar] [data-adwaita-header=end] [data-main-menu]');
    const bounds = header.getBoundingClientRect();
    const mark = header.querySelector('.operator-sidebar-brand svg')?.getBoundingClientRect();
    const text = title.getBoundingClientRect();
    const button = menu.getBoundingClientRect();
    return mark?.width === 24 && mark.right <= text.left && title.textContent === 'WAAP' && text.width > 0 && text.right <= bounds.right
      && button.left >= bounds.right && button.right <= innerWidth && button.bottom <= bounds.bottom;
  }), 'brand stays in the sidebar and the window menu fits at the end of the main header');
}

function devicePoolFixtures() {
  const slots=[], users=[0,10].map((id,i)=>{
    const apps=['whatsapp','business'].map((app,j)=>{
      const account=i===j?{displayName:bots[i].label,whatsAppSessionId:'s'+i,whatsAppAccountId:'a'+i}:null;
      for(const index of [1,2]) {
        const used=account && index===1;
        slots.push({key:id+app+index,androidUser:id,app,index,checkedAt:now,profileName:null,
          account:used?account:null,phoneNumber:null,state:used?'registered':'free',takesAccount:!used});
      }
      return {app,name:j?'WhatsApp Business':'WhatsApp',installed:true,accounts:account?[account.displayName]:[],
        used:account?1:0,limit:account?1:2,free:account?0:2,...(account?{refusal:'This account never shares its app.'}:{})};
    });
    return {id,label:i?'Work profile':'Owner',running:true,apps};
  });
  Object.assign(slots.find(s=>s.key==='10whatsapp1'),{
    state:'logged-out',profileName:'Birch',takesAccount:false,movedTo:{androidUser:10,app:'business'}
  });
  slots.find(s=>s.key==='10whatsapp2').takesAccount=false;
  users[1].apps[0].free=0;
  const next={slot:'0business1',app:'business',androidUser:0,label:'WhatsApp Business on Owner'};
  const placement={businessShare:100,appSharing:'always',revision:2,updatedAt:now,mix:{whatsapp:1,business:1},
    identities:{separateIdentities:'never',channel:true,reported:true,exits:{on:true,up:2,free:1}},users,accounts:[],next,
    exits:{reported:true,canSeal:false,whenFull:'refuse',system:null,direct:[],assign:{},exits:[],keys:[],apps:[],recent:[]}};
  const activity={kind:'idle',text:'Idle'};
  return {available:true,activity,slots,placement,device:{reachable:true,booted:true,androidUsers:users,apps:[]}};
}

async function run(browser,width,lang){
  if(process.env.DEVICE_POOL && process.env.POOL_THEME === 'dark') {
    fixtures.appearance.phone.theme = fixtures.appearance.desktop.theme = 'dark';
  }
  const pluginAccessibility = Boolean(process.env.PLUGIN_SETTINGS_ACCESSIBILITY);
  if (process.env.CONTEXTUAL || process.env.FIELD_CLICKS || process.env.INLINE_PANELS || pluginAccessibility) {
    fixtures.capabilities.messageKinds = ['text', 'event', 'poll'];
    fixtures['chat-surfaces'] = {
      chatId: 'club@g.us', runtimeBindingId: 'b1', profileId: 'club',
      settingsSections: [{ pluginId: 'sample0', pluginName: 'Event Manager', id: 'events', title: 'Events', placement: 'own', order: 10,
        rows: [], detail: { pluginId: 'sample0', sectionId: 'events', contextKey: 'club' },
        contextChoices: [{ key: 'club', label: 'Club profile',
          links: [{ label: 'Open Events', href: '/sample-tool?unitId=club&runtimeBindingId=b1&target=group&targetId=club%40g.us' }] }] }],
      composerTools: [
        ['event', 'Event from this profile', 'event', 'calendar', 'Event Manager'],
        ['rsvp', 'Who is coming?', 'poll', 'list-checks', 'Event Manager'],
        ['weather', 'Forecast', 'text', 'cloud-sun', 'Weather'],
        ['news', 'Member news digest', 'text', 'newspaper', 'Bot News']
      ].map(([id,label,draftKind,icon,pluginName]) => ({ id, label, draftKind, icon, pluginId: pluginName, pluginName,
        contextKey: 'club', input: {type: 'object', properties: id === 'event' ? { title: { type: 'string', label: 'Title' } } : {} } }))
    };
  }
  if (process.env.INLINE_PANELS || process.env.FIELD_CLICKS || pluginAccessibility) {
    const surfaces = fixtures['chat-surfaces'];
    fixtures.live = {participants:[{wid:'10001@lid',identityId:'alex',displayName:'Alex',isBot:false,isAdmin:false,isSuperAdmin:false}],
      contacts:[{wid:'10001@lid',identityId:'alex',displayName:'Alex'}],capabilities:{botIsMember:true,canApproveMembers:false},
      nativeControls:{targetKind:'group',role:{evidence:[]},controls:[]}};
    fixtures.permissions = {};
    fixtures.operations = {controls:[]};
    const panel = {pluginId:'sample0',pluginName:'Club Calendar',id:'agenda',title:'Events',placement:'events',order:10,
      contexts:[{key:'club',label:'Riverside club',profileId:'club',target:'group'}],controlIds:[],toolId:'schedule',panelIds:['plugin.sample0.agenda']};
    const setting = (path, label) => ({ effectiveValue:false, validationWarnings:[], descriptor:{ id:'plugin.sample0.'+path, label, order:1,
      section:'History', configurable:true, sensitivity:{sensitive:false}, storage:{kind:'plugin-profile-config',pluginId:'sample0',path},
      schema:{type:'boolean'}, ui:{widget:'toggle'},restartRequirement:'NO_RESTART' } });
    const settings = [setting('notices','Send archive notices'),setting('more','Additional notice option')];
    surfaces.panels = [panel,{...panel,id:'memberChecks',title:'Member checks',placement:'members'},
      {...panel,id:'participant',title:'Event participation',placement:'member'},
      {...panel,id:'managed',title:'Managed poll',placement:'poll',panelIds:['plugin.sample0.poll']},
      {...panel,id:'policy',title:'History and archive',placement:'permissions',panelIds:[],
        visibleWhen:[{path:'more',enabledBy:'notices'}],controlIds:settings.map(s=>s.descriptor.id)}];
    surfaces.settingsSections = [];
    for (const tool of surfaces.composerTools) {
      tool.placement = ['event','rsvp'].includes(tool.id) ? 'event' : 'paperclip';
      if (tool.id === 'weather') tool.label = 'Weather forecast';
    }
    const panelMetadata = { sensitivity:{sensitive:false}, storage:{kind:'internal'}, schema:{type:'object',properties:{}} };
    fixtures.controls = {controls:[...settings,{descriptor:{...panelMetadata,id:'plugin.sample0.poll',label:'Managed poll',section:'Polls',order:2,
      ui:{widget:'builder',builderId:'generic.console-view.v1',builderEndpoints:{state:'/api/v1/plugins/sample0/:unitId/operations/pollView',
        create:'/api/v1/plugins/sample0/:unitId/operations/create'}}}},
      {descriptor:{...panelMetadata,id:panel.panelIds[0],label:'Group calendar',section:'Events',order:3,ui:{widget:'builder',
      builderId:'generic.console-view.v1',builderEndpoints:{state:'/api/v1/plugins/sample0/:unitId/operations/agenda'}}}}]};
    fixtures.pollView = {kind:'console-view.v1',blocks:[{type:'form',id:'create',fields:[{key:'question',kind:'text',label:'Question'}],
      submit:{label:'Publish poll',endpoint:'create',confirm:{title:'Publish to this group?'}}},{type:'text',text:'Previous polls'}]};
    fixtures.agenda = {kind:'console-view.v1',blocks:[{type:'text',text:'Riverside walk · 20 Dec'}]};
  }
  const workspaceCalls = [];
  if (process.env.WORKSPACE_SETTINGS) {
    const id = 'plugin.sample0.delivery';
    const installationId = 'plugin.sample0.access';
    const sample = manifest.modules[1];
    if (!sample.pages.some(page => page.id === 'install-access')) sample.pages.push({
      id: 'install-access', title: 'Installation access', renderer: 'pluginExtension', navHidden: true,
      path: '/sample-access', apiPath: '/api/v1/operator-console/plugins/sample0/extensions/access/controls',
      rendererOptions: { pluginId: 'sample0', extensionId: 'access', targets: ['installation'], installationExtension: true,
        controlIds: [installationId, 'plugin.sample0.audit'], configurationControlIds: [installationId] }
    });
    fixtures.accessState = { kind: 'console-view.v1', blocks: [{ type: 'text', text: 'Installation grants' }] };
    const tool = manifest.modules[1].pages.find(page => page.id === 'sample-tool');
    Object.assign(tool.rendererOptions, { targets: ['group'], controlIds: [id, 'plugin.sample0.send'], configurationControlIds: [id],
      chatLocations: [{ placement: 'groups', title: 'Delivery', targets: ['group'], controlIds: [id] }] });
    fixtures.controls = { controls: [{ descriptor: { id, section: 'Delivery', order: 10, label: 'Delivery policy',
      storage: { kind: 'internal' }, sensitivity: { sensitive: false }, schema: { type: 'object', properties: {} },
      ui: { widget: 'builder', builderId: 'generic.console-view.v1', builderEndpoints: {
        state: '/api/v1/plugins/sample0/:unitId/operations/deliveryState',
        save: '/api/v1/plugins/sample0/:unitId/operations/saveDelivery'
      } } } }] };
    fixtures.controls.controls.push({ descriptor: { ...fixtures.controls.controls[0].descriptor,
      id: 'plugin.sample0.send', label: 'Send now' } });
    fixtures.deliveryState = { kind: 'console-view.v1', blocks: [
      { type: 'text', text: 'Not configured yet' },
      { type: 'actions', items: [{ label: 'Enable delivery', endpoint: 'save', body: { enabled: true } }] }
    ] };
  }
  const checkCommunity = process.env.COMMUNITY_REFRESH === '1';
  const communityChatId = 'community@g.us';
  const communityLivePath = 'api/v1/groups/' + encodeURIComponent(communityChatId) + '/live';
  if (checkCommunity || process.env.SECTION_LAYOUT) {
    if(checkCommunity) manifest.modules[0].pages.find(page => page.id === 'chat-archive').refreshIntervalMs = 400;
    const inbox = fixtures['crew.inbox'].result;
    const example = inbox.items.find(item => item.type === 'chat' && item.chat.id === 'club@g.us').chat;
    if (!inbox.items.some(item => item.type === 'community')) {
      inbox.items.unshift({type:'community',community:{
        root:{...example,id:communityChatId,title:'Riverside community',kind:'community',role:'root'},
        children:[{...example,parentId:communityChatId}],former:[]
      }});
    }
  }
  let inboxReads = 0, communityReads = 0;
  let groupReads = 0;
  const retryResponse = Promise.withResolvers();
  let avatarReads = 0;
  const avatar = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  if (process.env.ACCOUNT_AVATAR) {
    fixtures.session = { ...fixtures.session, operatorId: 'fixture-operator' };
    fixtures['account-profile'] = { displayName: 'Alex Operator', avatarDataUrl: avatar };
  }
  if (process.env.ARCHIVE_SHORTCUTS) {
    const documents = JSON.parse(fs.readFileSync(process.env.ARCHIVE_SHORTCUTS, 'utf8'));
    fixtures.view = { ...fixtures.view, html: documents.timelineHistory.replaceAll('__ORDER__', 'asc'), total: 4 };
  }
  if (process.env.MESSAGE_MENU) {
    fixtures.view = { ...fixtures.view, total: 1, html: `<!doctype html><html><body>
      <button onclick="parent.postMessage({channel:'topomare.archive',version:1,type:'message-menu',
        messageId:'shared-document',copyText:'Riverside message',x:10,y:30,
        context:{providerMessageId:'crew-key',senderName:'Alex',fromMe:false}},'*')">Message actions</button>
    </body></html>` };
  }
  if (process.env.WAAPS_STORE) {
    fixtures['plugin-store'].plugins.splice(3, Infinity,
      {pluginId:'sample3',name:'Albums',description:'Browse shared photos.',category:'Media',compatible:true,latestCompatibleVersion:'1.0'},
      {pluginId:'sample4',name:'Legacy',category:'Tools',compatible:false,installBlockedReason:'Requires a newer version.'});
    for (const plugin of fixtures['plugin-store'].plugins) fixtures[plugin.pluginId] = { plugin, enabledProfiles: [] };
    fixtures.sample2.databases = [{ name: 'Weather observations', engine: 'PostgreSQL', status: 'Ready' }];
  }
  let messageMenuReads = 0;
  let dismissed = false;
  const browserContext=await browser.createBrowserContext();
  const page=await browserContext.newPage();
  const errors=[],writes=[],missing=new Set();
  const touch = width <= 760 && Boolean(process.env.PAGE_COMMANDS || process.env.SWITCHER || process.env.UNIT_DIRECTORY || process.env.WAAPS_STORE || pluginAccessibility || process.env.INLINE_PANELS || process.env.WORKSPACE_SETTINGS || process.env.ACCOUNT_AVATAR || process.env.MESSAGE_MENU || process.env.HIG_ACCESSIBILITY);
  await page.setViewport({width,height:width<600?800:940,...(touch ? { isMobile:true,hasTouch:true } : {})});
  await page.evaluateOnNewDocument(language=>Object.defineProperty(navigator,'language',{get:()=>language}),lang);
  await page.setRequestInterception(true);
  page.on('request',req=>{
    const url=new URL(req.url());
    if(url.hostname!=='test.invalid')return req.abort();
    const f=req.resourceType()==='document'?'index.html':url.pathname.slice(1);
    const key=f.split('/').pop();
    if(/^(index.html|(?:assets\/index-[\w-]+|main)\.(js|css)|assets\/[\w-]+\.ttf|manifest.json|icons\/[\w.-]+)$/.test(f)&&fs.existsSync(dir+'/'+f))
      return req.respond({contentType:({'html':'text/html','js':'text/javascript','css':'text/css','svg':'image/svg+xml','ttf':'font/ttf'})[f.split('.').pop()],body:fs.readFileSync(dir+'/'+f)});
    let payload=fixtures[key];
    let status=200;
    if(process.env.LAYOUT_AUDIT && f==='api/v1/dovecote/inventory') payload={numbers:[
      {id:'sample1',number:'+10000000001',label:'Service line',accountId:null,onCard:true,lifecycle:'active'}
    ]};
    if(process.env.DEVICE_POOL){
      const pool=devicePoolFixtures();
      if(f==='api/v1/primary-device/status')payload=pool;
      if(f==='api/v1/primary-device/accounts/s0')payload={available:false};
      if(f==='api/v1/container-runtime')payload={accounts:[],lifecycleActionsAvailable:false};
      if(f==='api/v1/whatsapp-sessions/s0/link')payload={session:{whatsAppSessionId:'s0',displayName:'Alba',wid:null,state:'STOPPED',active:false,qrCode:null,pairingCode:null}};
      if(f==='api/v1/primary-device/inventory')payload={available:true,slots:pool.slots,preview:{next:pool.placement.next,businessShare:100,shared:false}};
      if(f==='api/v1/primary-device/placement/preview')payload={businessShare:100,shared:false,next:{slot:null,reason:'No dedicated exit available.'}};
      if(f==='api/v1/dovecote/status')payload={available:true,reachable:true,profiles:[
        {id:'sample1',number:'+10000000001',label:'Service line',onCard:true,lifecycle:'active',retention:{state:'ok'}},
        {id:'sample2',number:'+10000000002',label:'Spare',onCard:false,lifecycle:'discarded',retention:{state:'ok'}}
      ]};
    }
    if (process.env.MESSAGE_MENU && key === 'message-menu') {
      messageMenuReads++;
      assert.equal(url.searchParams.get('runtimeBindingId'), 'b1');
      assert.equal(url.searchParams.get('chatId'), 'club@g.us');
      assert.equal(url.searchParams.get('messageId'), 'shared-document');
      payload = { text: 'Riverside message', actions: [{ id: 'reply', label: 'Reply' }, { id: 'react', label: 'React' }],
        message: { providerMessageId: 'sender-key', chatId: 'club@g.us', senderName: 'Alex' } };
    }
    if (process.env.WORKSPACE_SETTINGS && f.endsWith('/extensions/access/controls')) {
      const descriptor = fixtures.controls.controls[0].descriptor;
      payload = { controls: [{ descriptor: { ...descriptor, id: 'plugin.sample0.access', label: 'Installation access',
        ui: { ...descriptor.ui, builderEndpoints: { state: '/api/v1/plugins/sample0/:unitId/operations/accessState' } } } },
        { descriptor: { ...descriptor, id: 'plugin.sample0.audit', label: 'Run audit' } }] };
    }
    if (process.env.WORKSPACE_SETTINGS && key === 'accessState') {
      assert.equal(url.searchParams.get('target'), 'installation');
      assert.equal(url.searchParams.get('consoleExtension'), 'access');
      assert.equal(url.searchParams.has('runtimeBindingId'), false);
    }
    if (process.env.WORKSPACE_SETTINGS && ['deliveryState', 'saveDelivery'].includes(key)) {
      workspaceCalls.push([key, url.searchParams.get('consoleExtension'), url.searchParams.get('target'),
        url.searchParams.get('targetId'), url.searchParams.get('runtimeBindingId'), url.pathname.split('/')[5], url.searchParams.get('profileId')]);
      if (key === 'saveDelivery') {
        fixtures.deliveryState.blocks[0].text = 'Delivery enabled';
        payload = { notice: 'Saved' };
      }
    }
    if (checkCommunity && key === 'crew.inbox') inboxReads++;
    if (process.env.AVATAR_REFRESH && key === 'crew.inbox.avatars') {
      payload = {ok:true, actionId:key, result:++avatarReads === 1 ? [{id:'club@g.us',avatarDataUrl:avatar}] : []};
    }
    if (process.env.CHAT_LAYOUT && key === 'crew.inbox' && JSON.parse(req.postData()).query === 'unlisted') {
      const example = payload.result.items[0].chat;
      const chat = { ...example, id: 'unlisted@g.us', title: 'Unlisted ' + 'x'.repeat(85) };
      payload = { result: { ...payload.result, items: [{ type: 'chat', chat }] } };
    }
    if (process.env.GROUP_RETRY && f === 'api/v1/groups/club%40g.us/live') {
      assert.equal(url.searchParams.get('runtimeBindingId'), 'b1');
      groupReads++;
      if (groupReads === 2) return retryResponse.promise.then(() => req.respond({
        status: 503, contentType: 'application/json', body: JSON.stringify({error:'runtime bridge unavailable'})
      }));
      payload = groupReads === 1 ? { liveError:'metadata: missing' } : {
        metadata:{displayName:'Verified Riverside club'},participants:[],nativeControls:{targetKind:'group',role:{},controls:[]}
      };
    }
    if (checkCommunity && f === communityLivePath) {
      communityReads++;
      payload = { linkedGroups:[{chatId:'club@g.us',displayName:'Riverside club'}] };
    }
    if(process.env.CONTEXTUAL && f === 'api/v1/operator-console/chat-surfaces/draft') {
      const provided = JSON.parse(req.postData());
      assert.equal(provided.runtimeBindingId, 'b1');
      assert.equal(provided.chatId, 'club@g.us');
      assert.equal(provided.contextKey, 'club');
      const draft = provided.toolId === 'event' ? {kind:'event',title:provided.input.title,startsAt:'2026-12-20T10:00:00Z',location:'Riverside park'}
        : provided.toolId === 'rsvp' ? {kind:'poll',question:'Riverside walk RSVP',options:['Yes','No']}
        : {kind:'text',text: provided.toolId === 'weather' ? 'Riverside forecast · 16 °C' : 'Member news · New walking routes'};
      payload = { draft };
    }
    if(process.env.INLINE_PANELS && key==='agenda' && url.searchParams.has('memberWid')){
      assert.equal(url.searchParams.get('memberWid'),'10001@lid');
      assert.equal(url.searchParams.get('targetId'),'club@g.us');
      assert.equal(url.searchParams.get('runtimeBindingId'),'b1');
      payload={kind:'console-view.v1',blocks:[{type:'text',text:'Alex has confirmed attendance'}]};
    }
    if((process.env.INLINE_PANELS || pluginAccessibility) && key==='plugin.sample0.notices' && req.method()==='PATCH'){
      payload={...fixtures.controls.controls[0],effectiveValue:JSON.parse(req.postData()).value};
    }
    if(key==='crew.worker.remove'){
      const input=JSON.parse(req.postData());
      if(input.expectedRoster?.join(',')==='b0,b1,b2'){
        status=409;
        payload={error:'The roster changed again.'};
      }
    }
    if(key==='update-all'){
      const plugin=fixtures['plugin-store'].plugins[2];
      payload=[{pluginId:plugin.pluginId,name:plugin.name,from:plugin.installedVersion,to:plugin.latestCompatibleVersion,exempt:true}];
      if(req.method()==='POST'){
        const request=JSON.parse(req.postData());
        if(JSON.stringify(request.expectedUpdates)!==JSON.stringify(payload)){
          status=409;
          payload={error:'Available updates changed. Review the new list before continuing.'};
        }else payload={started:true};
      }
    }
    if(process.env.HIG_WORKFLOWS && key==='power' && req.method()==='PATCH'){
      dismissed = JSON.parse(req.postData()).dismissed;
      payload={ok:true};
    }
    if (process.env.HIG_WORKFLOWS && key === 'operator-notifications' && dismissed) {
      payload = {...payload,notifications:url.searchParams.get('status') === 'dismissed'
        ? payload.notifications.map(item => ({...item,dismissedAt:now})) : []};
    }
    if(key==='operator-notifications'&&url.searchParams.get('q'))payload={...payload,notifications:[]};
    if(req.method()!=='GET')writes.push({key,status,data:req.postData()});
    if(!payload)missing.add(f);
    return req.respond({status:payload?status:404,contentType:'application/json',body:JSON.stringify(payload||{error:'Fixture omitted'})});
  });
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message.slice(0,200))});
  const wait=(ms=300)=>new Promise(resolve=>setTimeout(resolve,ms));
  const go=async path=>{
    if(page.url()==='about:blank') await page.goto('http://test.invalid'+path);
    else await page.evaluate(path=>{history.pushState(null,'',path);dispatchEvent(new PopStateEvent('popstate'))},path);
    await wait(340);
  };
  const openPageActions = async () => {
    await page.click('[data-main-menu]');
    await page.locator('[data-ui=main-menu] [role=menuitem]:first-child').click();
  };
  const windowHeader = '[data-workspace-area=main] > [data-ui=adwaita-headerbar], .operator-phone-app-bar';
  const checkPageAction = async label => {
    const selector = 'button[aria-label="' + label + '"]';
    await page.waitForSelector(selector, { visible: true, timeout: 5000 });
    assert(await page.$eval(windowHeader, h => h.querySelector('h1')?.getClientRects().length &&
      !h.querySelector('[data-primary-action], [data-ui=page-action-toolbar]')), 'Only window controls belong in the header');
    assert.equal(await page.$$eval(selector, buttons => buttons.length), 1, label + ' is unique');
    assert(await page.$eval(selector, (button, header) => {
      const bounds = button.getBoundingClientRect();
      return button.closest('.operator-page-tools') && bounds.top >= document.querySelector(header).getBoundingClientRect().bottom - 1
        && bounds.left >= 0 && bounds.right <= innerWidth && button.contains(document.elementFromPoint(bounds.x + bounds.width/2, bounds.y + bounds.height/2));
    }, windowHeader), label + ' is reachable in the workspace at ' + width);
  };
  if (process.env.PAGE_COMMANDS) {
    for (const [route, label] of [
      ['/installation/language-packs?runtimeBindingId=b0', 'Create a language pack'],
      ['/whatsapp-accounts-providers', 'Connect account'],
      [installedPluginsPath + '?view=sources', 'Add plugin source'],
      ['/chats?inbox=list', 'New chat'],
      ['/operator-notifications', 'Attention options']
    ]) {
      await go(route);
      await checkPageAction(label);
      if (label === 'New chat') await checkPageAction('Sync chats and contacts');
      if (label === 'Attention options') await checkPageAction('Refresh');
      if (shots) await page.screenshot({path: shots + '/commands-' + label.replaceAll(' ', '-') + '-' + width + '.png'});
      if (label !== 'Attention options') {
        await page.click('.operator-page-tools [data-primary-action]');
        const opened = label === 'New chat' ? 'input[aria-label="Search people and groups"]' :
          label === 'Connect account' ? '[data-ui=drawer][data-open]' : '[data-ui=modal][data-open]';
        await page.waitForSelector(opened, {visible:true,timeout:4000});
        await page.keyboard.press('Escape');
        await page.waitForSelector(opened, {hidden:true,timeout:3000});
      }
    }
    assert.deepEqual(errors, []);
    await browserContext.close();
    console.log('Workspace commands passed at', width);
    return;
  }
  if(process.env.DEVICE_POOL){
    const snapshot=async name=>{
      await wait(150);
      if(shots)await page.screenshot({path:shots+'/'+name+'-'+width+'.png'});
      const overflow=await page.evaluate(()=>[...document.querySelectorAll('.account-directory .m-row-subtitle,.pool-map,.primary-device-app,.primary-device-page,.pref-toggle,.pref-switcher,.dovecote-page,.operator-content')]
        .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+2).map(el=>el.className));
      assert.deepEqual(overflow,[],name+' fits '+width);
    };
    const poolPath='/operations/primary-device';
    await go(poolPath);
    await page.waitForSelector('.pool-next',{visible:true,timeout:4000});
    assert.equal(await page.$$eval('.primary-device-app',els=>els.length),4);
    const previous=await page.$eval('#pool-10whatsapp1',el=>el.innerText);
    assert(previous.includes('Moved to WhatsApp Business') && !previous.includes('Birch'));
    assert.equal(await page.$('#pool-10whatsapp1 button'),null);
    assert(await page.$('#pool-10business1 button'));
    await checkPageAction('Connect account');
    await checkPageAction('Refresh status');
    assert(await page.$eval(windowHeader, h => !h.querySelector('[role=tablist], [role=radiogroup], [role=combobox]')));
    assert.equal(await page.$$eval('.workspace-views [role=radio]',els=>els.length),4);
    assert.equal(await page.$('.pref-bottom:not(:empty)'),null);
    await page.focus('.workspace-views [role=radio][aria-checked=true]');
    await page.keyboard.press('End');
    await page.waitForFunction(()=>new URL(location.href).searchParams.get('view')==='activity',{timeout:3000});
    assert.equal(await page.evaluate(()=>document.activeElement?.textContent?.trim()),'Activity');
    await page.keyboard.press('Home');
    await page.waitForSelector('.pool-next',{visible:true,timeout:3000});
    await snapshot('pool');
    const change=async label=>{
      await page.evaluate(label=>{
        const option=[...document.querySelectorAll('.pref-toggle [role=radio]')].find(el=>el.textContent.trim()===label);
        if(!option)throw Error('Missing view '+label);
        option.click();
      },label);
      await wait();
    };
    await change('Placement');
    await page.evaluate(()=>[...document.querySelectorAll('label')].find(el=>el.textContent.trim()==='Require separate identities').click());
    await page.waitForFunction(()=>document.body.innerText.includes('No dedicated exit available.'),{timeout:4000});
    await snapshot('placement');
    await change('Exits');
    await snapshot('exits');
    await change('Activity');
    await snapshot('activity');
    await change('Overview');
    await go(poolPath+'?slot=0whatsapp1');
    assert(await page.$('#pool-0whatsapp1 .selected'));
    await page.focus('#pool-0whatsapp1 button');
    await page.keyboard.press('Enter');
    await wait();
    assert.equal(new URL(page.url()).searchParams.get('tab'),'primary');
    const sections='.account-settings-workspace .m-panel-tabs';
    await page.waitForSelector(sections+' [role=radio][aria-checked=true]',{visible:true,timeout:4000});
    await snapshot('account-panels');
    await page.focus(sections+' [aria-checked=true]');
    await page.keyboard.press('End');
    await page.waitForSelector('.account-linked-choice [role=combobox][aria-label="Linked device"]',{visible:true,timeout:4000});
    assert.equal(new URL(page.url()).searchParams.get('tab'),'linked');
    assert.equal(await page.$('.account-linked-choice [role=radiogroup]'),null);
    if (width<840) assert.equal(await page.$('.operator-header-search-action button'),null);
    assert(!await page.$eval('.account-settings-workspace',el=>el.innerText.includes('Fixture omitted')));
    await snapshot('account-linked');
    await go('/whatsapp-accounts-providers');
    await snapshot('accounts');
    await go(pages.find(item=>item.id==='dovecote').path);
    await page.waitForFunction(()=>document.body.innerText.includes('Inactive'),{timeout:4000});
    await snapshot('numbers');
    assert(!writes.some(entry=>['check','placement','move','onboarding'].includes(entry.key)));
    assert.deepEqual(errors,[]);
    await browserContext.close();
    console.log('Device Pool passed at',width);
    return;
  }
  if (process.env.CHAT_SEARCH) {
    await go('/chats?inbox=list&query=initial');
    const field = 'input[aria-label="Search in chats"]';
    await page.waitForSelector(field, { visible: true, timeout: 6000 });
    assert.equal(await page.$eval(field, el => el.value), 'initial');
    await page.focus(field);
    await page.keyboard.down('Control');
    await page.keyboard.press('a');
    await page.keyboard.up('Control');
    const text = 'Riverside club updates';
    await page.keyboard.type(text);
    const value = () => page.$eval(field, el => el.value);
    assert.equal(await value(), text);
    await wait(600);
    assert.equal(await value(), text);
    assert.equal(new URL(page.url()).searchParams.get('query'), text);
    await page.keyboard.press('Home');
    await page.keyboard.type('New ');
    await wait(600);
    assert.equal(await value(), 'New ' + text);
    await page.keyboard.press('Escape');
    await wait(600);
    assert.equal(new URL(page.url()).searchParams.has('query'), false);
    assert.equal(await page.$(field), null);
    console.log('Rapid chat search passed', width);
    await browserContext.close();
    return;
  }
  if (process.env.SWITCHER) {
    // Two independent crews make the context switcher available. One crew is a static label.
    for(const bot of bots) delete bot.crew;
    fixtures.status = {...fixtures.status,state:'stopped',settings:{overlayEnabled:true,defaultMode:'view_only'}};
    fixtures.appearance.desktop.theme='dark';
    const phone = width<992;
    const visible = selector => page.waitForSelector(selector,{visible:true,timeout:6500});
    const click = async selector=>{await visible(selector);await page.click(selector);await wait(300)};
    const snap = async name=>{
      if(shots) await page.screenshot({path:shots+'/'+width+'-'+name+'.png'});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    };
    const trigger='.operator-context-switcher';
    const launch='.remote-launch .operator-native-ui-button';
    const picker='.context-picker-panel';
    const closePicker=async()=>{await page.keyboard.press('Escape');await wait()};
    await go('/chats?inbox=list');
    await visible(trigger);
    assert(await page.$('.workspace-scope .operator-context-switcher'));
    await snap('sidebar');
    if(baseline){await browserContext.close();return;}
    if(!phone) {
      await visible(launch);
      const bounds=await page.evaluate(()=>{
        const footer=document.querySelector('.pref-account');
        const sidebar=document.querySelector('#operator-sidebar');
        return [footer.getBoundingClientRect().bottom,sidebar.getBoundingClientRect().bottom,
          footer.querySelector('svg[data-symbolic=remote-display]')!=null,sidebar.querySelector('a svg[data-symbolic=remote-display]')!=null];
      });
      assert(Math.abs(bounds[0]-bounds[1])<=1 && bounds[2] && bounds[3],JSON.stringify(bounds));
    }
    await click(trigger);
    await snap('crews');
    assert.equal(await page.$$(picker+' .context-choice').then(rows=>rows.length),2);
    await page.type(picker+' input','Birch');
    assert.equal(await page.$$(picker+' .context-choice').then(rows=>rows.length),1);
    await page.keyboard.press('ArrowDown');
    assert(await page.evaluate(()=>document.activeElement.matches('.context-choice')));
    await closePicker();
    assert(await page.evaluate(s=>document.activeElement.matches(s),trigger));
    const original=page.url();
    if(phone) {await openPageActions();await wait();await visible(launch)}
    await click('.remote-pick');
    await snap('bots');
    await click('.context-choice:last-child');
    assert.match(await page.$eval(launch,el=>el.innerText),/Birch/);
    await click(launch);
    const target='.remote-window-target';
    await visible(target);
    assert.match(await page.$eval(target,el=>el.innerText),/Birch$/);
    assert.equal(page.url(),original);
    await click(target);
    await snap('window');
    await click('.context-choice');
    assert.match(await page.$eval(target,el=>el.innerText),/Alba$/);
    await click(target);
    await click('.context-choice:last-child');
    await click('[aria-label="Minimize WhatsApp Remote overlay"]');
    await go('/operator-notifications');
    assert.match(await page.$eval(target,el=>el.innerText),/Birch$/);
    await click('[aria-label="Restore WhatsApp Remote overlay"]');
    await click('[aria-label="Close WhatsApp Remote overlay"]');
    if(phone){await page.waitForSelector(target,{hidden:true,timeout:1500});await openPageActions();await wait()}
    await visible(launch);
    assert.match(await page.$eval(launch,el=>el.innerText),/Birch/, 'Remote remembers the selected crew');
    if (!phone) {
      await go('/operations/work');
      assert.match(await page.$eval(trigger,el=>el.getAttribute('aria-label')),/Switch Bot/);
      await click(trigger);
      await snap('account');
      await page.type(picker+' input','missing');
      assert.match(await page.$eval(picker,el=>el.innerText),/Nothing matches/);
      await closePicker();
      await click(trigger);
      await click('.context-choice:last-child');
      assert.match(await page.$eval(trigger,el=>el.innerText),/Birch/);
      assert.match(await page.$eval(launch,el=>el.innerText),/Birch/);
    }
    assert.deepEqual(errors,[]);
    await browserContext.close();
    console.log('Switcher passed',width);
    return;
  }
  if (process.env.HEADER_ALIGNMENT) {
    fixtures.appearance.desktop = { theme: 'dark', density: 'comfortable' };
    for (const hasTouch of [false, true]) {
      await page.setViewport({ width, height: 900, hasTouch });
      let previous;
      for (const path of ['/whatsapp-web', '/operator-notifications', '/chats', '/crews', waapsPath,
        '/whatsapp-accounts-providers', '/ai-routing', '/scopes', installedPluginsPath]) {
        await go(path);
        await page.evaluate(() => document.fonts.ready);
        const [sidebar, main] = await page.evaluate(() =>
          ['#operator-sidebar', '[data-workspace-area=main]'].map(parent =>
            document.querySelector(parent + ' > [data-ui=adwaita-headerbar]').getBoundingClientRect().bottom));
        assert.equal(main, sidebar, width + ' ' + path + ' header dividers should align');
        if (previous !== undefined) assert.equal(main, previous, path + ' moved the header divider');
        previous = main;
        if (shots) await page.screenshot({path: shots + '/' + width + (hasTouch ? '-touch' : '') + path.replaceAll('/', '-') + '.png',
          clip: { x: 0, y: 0, width, height: 85 }});
      }
    }
    assert.deepEqual(errors, []);
    await browserContext.close();
    return;
  }
  if (process.env.WAAPS_STORE) {
    page.setDefaultTimeout(7500);
    const see = selector => page.waitForSelector(selector, { visible: true });
    const snap = async name => {
      await wait(180);
      const overflow = await page.evaluate(() => Array.from(document.querySelectorAll(
        '.operator-content,.waaps-grid,.waaps-tile,.waaps-detail,.waaps-categories,.plugin-inventory,.plugin-get,.pref-switcher,[data-ui=modal-body]'
      )).filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2).map(el => el.className));
      assert.deepEqual(overflow, [], name + ' at ' + width);
      if (shots) await page.screenshot({path: shots + '/' + name + '-' + width + '.png'});
    };
    const click = async selector => { await see(selector); await page.click(selector); await wait(220); };
    const back = () => click('[data-keyboard-back]');
    const escape = async () => { await page.keyboard.press('Escape'); await wait(320); };
    const dialog = '[role=dialog][aria-modal=true][data-open],[role=alertdialog][data-open]';
    const choose = async text => {
      const option = await page.evaluateHandle(text => Array.from(document.querySelectorAll('.pref-switcher [role=radio],.waaps-categories button'))
        .find(node => node.textContent.trim() === text && node.getClientRects().length), text);
      assert(option.asElement(), 'missing view ' + text);
      await option.asElement().click(); await wait(250);
    };
    await go('/plugins/waaps');
    await see('.waaps-tile');
    assert.equal(await page.$$eval('.waaps-tile', rows => rows.length), 5);
    assert.equal(await page.$('.waaps-store [role=switch]'), null);
    if (await page.$('.operator-phone-app-bar')) {
      await click('[aria-label="Open workspaces"]');
      await see('.operator-drawer-brand svg');
      await snap('drawer');
      await escape();
    } else await checkSidebarBrand(page);
    await snap('explore');
    await click('[aria-label="Next featured plugin"]');
    assert.equal(await page.$eval(".waaps-spotlight h2", el => el.textContent), "Club Calendar");
    await click('[aria-label="Previous featured plugin"]');
    assert.equal(await page.$eval(".waaps-spotlight h2", el => el.textContent), "Albums");
    const tiles = () => page.$$eval('.waaps-tile', rows=>rows.map(row=>new URL(row.href).searchParams.get('plugin')));
    const original = await tiles();
    for (const order of ['Z to A','A to Z']) {
      await click('[aria-label="Plugin filters"]');
      await page.locator('::-p-text(Sort by name '+order+')').click();
      await wait(300);
      if (await page.$('[data-ui=drawer][data-open]')) await escape();
      assert.deepEqual(await tiles(), order === 'Z to A' ? original.slice().reverse() : original);
    }
    await choose('Media');
    assert.equal(await page.$$eval('.waaps-tile', rows => rows.length), 1);
    await click('.waaps-tile');
    await see('.plugin-get-actions button');
    await snap('product');
    await click('.plugin-get-actions button');
    await see(dialog);
    await snap('install');
    assert.match(await page.$eval(dialog, node => node.innerText), /restart affected bots/);
    await escape();
    assert.equal(await page.$(dialog), null);
    await click('.plugin-product summary');
    await snap('technical');
    await back();
    await see('.waaps-tile');
    assert.equal(await page.$$eval('.waaps-tile', rows => rows.length), 1);
    await choose('All');
    await click('[data-ui=directory-search-trigger]');
    await see('input[aria-label="Search plugins"]');
    await page.type('input[aria-label="Search plugins"]', 'unavailable');
    await page.waitForFunction(() => document.body.innerText.includes('No plugins match') &&
      new URL(location.href).searchParams.get('q') === 'unavailable');
    assert.equal(await page.$eval('input[aria-label="Search plugins"]', input=>input.value), 'unavailable');
    await snap('no-results');
    await escape();
    await see('.waaps-tile');
    await click('a.waaps-tile[href*="sample4"]');
    assert(await page.$eval('.plugin-get-actions button', el => el.disabled));
    await back();
    await click('a.waaps-tile[href*="sample2"]');
    await click('.plugin-get-actions button');
    await see('[aria-label="Manage Plugin…"]');
    await snap('management');
    await click('.plugin-product summary');
    await see('.plugin-product .resource-list-frame');
    await page.$eval('.plugin-product .resource-list-frame', el=>el.scrollIntoView({block:'center'}));
    await snap('database');
    assert(await page.$eval('.plugin-product .resource-list-frame', frame => {
      const row = frame.getBoundingClientRect();
      const bounds = frame.closest('details').getBoundingClientRect();
      return row.left >= bounds.left && row.right <= bounds.right;
    }), 'Database list exceeds technical details at ' + width);
    await click('[aria-label="Manage Plugin…"]');
    await see(dialog);
    await snap('permissions');
    await escape();
    await back();
    await see('.plugin-get');
    await back();
    await choose('Installed');
    await see('.plugin-inventory');
    await snap('installed');
    await page.focus('[data-plugin-row-menu]');
    await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift');
    await see('[role=menuitem]');
    await snap('menu');
    await escape();
    await choose('Updates');
    await see('.plugin-auto-updates');
    await click('.plugin-auto-updates summary');
    await snap('policy');
    await click('.plugin-auto-updates summary');
    await click('.plugin-management button[data-variant=primary]');
    await see(dialog);
    await snap('review');
    await escape();
    assert(!writes.some(x => ['install','remove','update','update-all','trust','update-policy'].includes(x.key)));
    assert.deepEqual(errors, []);
    console.log('WAAPS workflows passed', width);
    await browserContext.close();
    return;
  }
  if (process.env.HIG_WORKFLOWS) {
    page.setDefaultTimeout(5000);
    await go(installedPluginsPath + '?view=updates');
    const activeDialog = '[data-ui=modal][role=dialog][aria-modal=true][data-open]';
    const chord = async (modifiers, key) => {
      for (const modifier of modifiers) await page.keyboard.down(modifier);
      try { await page.keyboard.press(key); }
      finally { for (const modifier of modifiers.reverse()) await page.keyboard.up(modifier); }
    };
    await page.waitForSelector('[data-main-menu]', {visible:true});
    await page.focus('[data-main-menu]');
    await chord(['Control'], ',');
    await page.waitForSelector(activeDialog, {visible:true});
    assert.equal(await page.$eval(activeDialog + ' [data-ui=modal-title]', el => el.textContent), 'Preferences');
    await page.keyboard.press('Escape');
    await page.waitForSelector(activeDialog, {hidden:true});
    await page.waitForFunction(() => document.activeElement.matches('[data-main-menu]'));
    await chord(['Shift'], '?');
    assert.equal(await page.$(activeDialog), null);
    await chord(['Control', 'Shift'], '?');
    await page.waitForSelector('[data-ui=keyboard-shortcuts]', {visible:true});
    assert.match(await page.$eval('[data-ui=keyboard-shortcuts]', el => el.textContent), /Ctrl\+,.*Ctrl\+\?/);
    await page.keyboard.press('Escape');
    await page.waitForSelector(activeDialog, {hidden:true});
    await page.waitForFunction(() => document.activeElement.matches('[data-main-menu]'));
    if (process.env.HIG_ACCESSIBILITY) {
      await (await page.createCDPSession()).send('Emulation.setEmulatedMedia', {features:[{name:'forced-colors',value:'active'}, {name:'prefers-contrast',value:'more'}]});
      await page.addStyleTag({content:'html {font-size: 200% !important}'});
    }
    await page.locator('::-p-text(Review updates)').filter(el => el.tagName === 'BUTTON').wait();
    await page.evaluate(() => Array.from(document.querySelectorAll('button')).find(el => el.innerText.includes('Review updates')).focus());
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-ui=modal][role=dialog][aria-modal=true][data-open]', {visible:true});
    await wait();
    const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim().slice(0,40));
    assert.equal(await focused(), 'Cancel');
    if (process.env.HIG_ACCESSIBILITY) {
      assert(await page.$eval(activeDialog, el => {
        const body=el.querySelector('[data-ui=modal-body]');
        return matchMedia('(forced-colors: active)').matches && body.scrollWidth <= body.clientWidth+2;
      }));
    }
    assert(await page.$eval('[data-ui=modal][role=dialog][aria-modal=true][data-open]', node =>
      document.getElementById(node.getAttribute('aria-describedby'))?.textContent.includes('restart bots')));
    for (let i=0; i<6; i++) {
      await page.keyboard.press('Tab');
      await page.waitForFunction(() => document.activeElement.closest('[aria-modal=true]') !== null);
      assert(await page.evaluate(() => Boolean(document.activeElement.closest('[aria-modal=true]'))));
    }
    await page.keyboard.press('Escape');
    await wait();
    assert.match(await focused(), /^Review updates/);
    await go('/operator-notifications');
    if (process.env.HIG_ACCESSIBILITY && width < 760) {
      // An on-screen keyboard commits text via input events and reduces the available height.
      await chord(['Control'], 'k');
      const search = 'input[aria-label="Search alerts"]';
      await page.waitForSelector(search, {visible:true});
      await page.setViewport({width, height:420, isMobile:true, hasTouch:true});
      await page.keyboard.sendCharacter('unavailable');
      await page.waitForFunction(selector => document.activeElement.matches(selector) &&
        document.activeElement.value === 'unavailable' && document.activeElement.getBoundingClientRect().bottom <= innerHeight,
      {}, search);
      await chord(['Control'], 'a');
      await page.keyboard.press('Backspace');
      await page.setViewport({width, height:800, isMobile:true, hasTouch:true});
    }
    await page.click('[aria-label="Attention options"]');
    await page.locator('::-p-text(Filters)').click();
    const severity = '[role=combobox][aria-label=Severity]';
    await page.waitForSelector(severity, {visible:true});
    await wait();
    await page.focus(severity);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Severity");
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('[role=option][data-highlighted]', {visible:true});
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await wait();
    assert.match(await page.$eval(severity, el => el.textContent), /Critical|Warning|Information/);
    await page.keyboard.press('Escape');
    await wait();
    if (await page.$('[data-ui=drawer][data-open]')) { await page.keyboard.press("Escape"); await wait(); }
    await page.click('[aria-label="Actions for Service unavailable"]');
    await page.locator('::-p-text(Dismiss)').filter(el => el.closest('[role=menuitem],button')).click();
    await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === 'Attention summary');
    assert.deepEqual(errors, []);
    await page.waitForFunction(() => !document.querySelector('[aria-label="Actions for Service unavailable"]'));
    await go('/operator-notifications?status=dismissed');
    await page.click('[aria-label="Actions for Service unavailable"]');
    await page.locator('::-p-text(Restore)').filter(el => el.closest('[role=menuitem],button')).click();
    await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === 'Attention summary' &&
      document.getElementById(document.activeElement.getAttribute('aria-describedby'))?.textContent.startsWith('Notification restored. Health unavailable for 2 bots.'));
    assert.match(await page.evaluate(() => document.getElementById(document.activeElement.getAttribute('aria-describedby'))?.textContent),
      /^Notification restored\. Health unavailable for 2 bots\. 1 critical\. 1 unread\./);
    assert.deepEqual(errors, []);
    console.log('Plugin review, notification filters, dismissal and restore passed at ' + width);
    await browserContext.close();
    return;
  }
  if (process.env.ACCOUNT_AVATAR) {
    await go('/chats?account=a0&runtimeBindingId=b0&inbox=list');
    const trigger = '[data-main-menu]';
    await page.waitForSelector(trigger, { visible: true, timeout: 5000 });
    assert.equal(await page.$eval(trigger, elem => elem.getAttribute('aria-label')), 'Main Menu');
    if (width <= 760) {
      const bounds = await page.$eval(trigger, elem => elem.getBoundingClientRect().toJSON());
      assert(bounds.width >= 44 && bounds.right <= width, 'the menu fits the phone header');
      await page.tap(trigger);
    } else await page.click(trigger);
    const accountItem = '[data-ui=main-menu] [role=menuitem]:nth-child(' + (width<=760?2:1) + ')';
    await page.locator(accountItem).setTimeout(4000).click();
    await page.waitForSelector('.account-menu-identity img', { visible: true, timeout: 5000 });
    assert.deepEqual(errors, []);
    assert.equal(await page.$eval('.account-menu-identity img', img => img.getAttribute('src')), avatar);
    console.log('Account avatar and menu verified at ' + width);
    await browserContext.close();
    return;
  }
  if (process.env.ARCHIVE_SHORTCUTS) {
    await go('/chats?account=a0&runtimeBindingId=b0&inbox=list');
    await page.locator('::-p-text(Riverside club)').click();
    const frame = await (await page.waitForSelector('iframe.rich-history', { visible: true })).contentFrame();
    await frame.waitForSelector('html.archive-hosted-controls');
    const message = '.archive-timeline-entry[tabindex="-1"]';
    for (const [key, modifiers, target, name] of [
      ['Comma', ['Control'], '[data-ui="modal"][role="dialog"][data-open]', 'Preferences'],
      ['Slash', ['Control', 'Shift'], '[data-ui="modal"][role="dialog"][data-open]', 'Keyboard shortcuts'],
      ['F10', [], '[data-ui="main-menu"][role="menu"][data-open]', 'Main Menu'],
    ]) {
      await frame.focus(message);
      for (const modifier of modifiers) await page.keyboard.down(modifier);
      await page.keyboard.press(key);
      for (const modifier of [...modifiers].reverse()) await page.keyboard.up(modifier);
      await page.waitForSelector(target, { visible: true, timeout: 5000 });
      const opened = await page.$eval(target, element =>
        element.getAttribute('aria-label') ?? document.getElementById(element.getAttribute('aria-labelledby'))?.textContent);
      assert.equal(opened, name);
      await page.keyboard.press('Escape');
      await page.waitForSelector(target, { hidden: true, timeout: 5000 });
    }
    await frame.focus(message);
    assert(await frame.evaluate(() =>
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }))));
    assert.deepEqual(errors, []);
    await browserContext.close();
    console.log('Transcript shortcuts verified at', width);
    return;
  }
  if (process.env.MESSAGE_MENU) {
    await go('/chats?account=a0&runtimeBindingId=b0&inbox=list');
    await page.locator('::-p-text(Riverside club)').click();
    const iframe = await page.waitForSelector('iframe.rich-history', { visible: true, timeout: 5000 });
    const archive = await iframe.contentFrame();
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined });
      document.execCommand = command => {
        if (command !== 'copy' || !(document.activeElement instanceof HTMLTextAreaElement)) return false;
        const field = document.activeElement;
        window.copiedMessage = field.value.slice(field.selectionStart, field.selectionEnd);
        return true;
      };
    });
    await archive.click('button');
    const menu = '.archive-message-context-menu';
    await page.waitForSelector(menu, { visible: true, timeout: 5000 });
    assert.deepEqual(await page.$$eval(menu + ' [role="menuitem"]', items => items.map(item => item.textContent.trim())), ['Copy', 'Reply', 'React']);
    await page.locator(menu + ' ::-p-text(Copy)').click();
    await page.waitForFunction(() => window.copiedMessage === 'Riverside message');
    assert.equal(messageMenuReads, 1);
    assert.deepEqual(errors, []);
    console.log('Crew message actions and selected clipboard text verified at ' + width);
    await browserContext.close();
    return;
  }
  if (process.env.AVATAR_REFRESH) {
    await go('/chats?account=a0&runtimeBindingId=b0&inbox=list');
    for (let count = 1; count <= 2; count++) {
      await page.waitForResponse(response => response.url().endsWith('/crew.inbox.avatars'), {timeout:60000});
      await wait();
      assert.deepEqual(errors, []);
      assert.equal(avatarReads, count);
      assert(await page.$('.conversation-workspace .conversation-list img[src="' + avatar + '"]'));
    }
    await browserContext.close();
    return;
  }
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
  if (process.env.WORKSPACE_SETTINGS) {
    await go('/sample-settings');
    await page.waitForFunction(() => document.body.innerText.includes('Installation grants'), { timeout: 5000 });
    assert.equal(await page.$$eval('.view-panel', rows => rows.length), 1);
    await go('/sample-settings?profileId=club&runtimeBindingId=b0');
    await page.waitForSelector('.plugin-config-editor [data-ui=select] button[aria-hidden=true]', { timeout: 5000 });
    assert.equal(workspaceCalls.length, 0);
    await page.click('.plugin-config-editor [data-ui=select] button[aria-hidden=true]');
    await page.waitForSelector('[data-ui=select-option]', { visible: true, timeout: 3000 });
    await page.click('[data-ui=select-option]');
    await page.waitForFunction(() => document.body.innerText.includes('Enable delivery'), { timeout: 4000 });
    const editor = await page.$('.plugin-config-editor .view-panel');
    await wait(350);
    assert(await editor.evaluate(panel => panel.isConnected), 'The selected editor stays mounted after the target search updates');
    await button('Enable delivery');
    await page.waitForFunction(() => document.body.innerText.includes('Delivery enabled'), { timeout: 4000 });
    assert(await editor.evaluate(panel => panel.isConnected), 'Saving settings keeps the selected extension mounted');
    assert.equal(await page.$$eval('.view-panel', rows => rows.length), 2);
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Send now|Run audit/);
    await shot('workspace-delivery');
    assert.equal(new URL(page.url()).pathname, '/sample-settings');
    assert.equal(await page.$$eval('.plugin-config-editor .view-panel', rows => rows.length), 1);
    assert.equal(writes.filter(row => row.key === 'saveDelivery' && JSON.parse(row.data).enabled).length, 1);
    assert(workspaceCalls.length >= 3);
    for (const call of workspaceCalls) assert.deepEqual(call.slice(1), ['schedule', 'group', 'club@g.us', 'b0', '_target', 'club']);
    // Profile-first panels open their directory without a second target selection.
    const options = manifest.modules[1].pages.find(page => page.id === 'sample-tool').rendererOptions;
    options.targets = ['profile', 'group'];
    fixtures.targets = [{id:'club', label:'Club profile'}];
    fixtures.deliveryState = {kind:'console-view.v1',blocks:[{
      type:'table', columns:[{key:'name',label:'Name'},{key:'assignment',label:'Assignment'}],
      directory:{search:'Search by unit',rows:[{id:'one',units:[{id:'group@g.us',name:'Riverside',kind:'group'}]}]},
      rows:[{id:'one',cells:{name:'First plan',assignment:'Riverside'},actions:[{label:'Open',endpoint:'state',body:{item:'one'}}]}]
    }]};
    await page.reload();
    await page.waitForSelector('.view-directory-title', { visible: true });
    assert.equal(await page.$('[aria-label="Target type"]'), null);
    assert.deepEqual(workspaceCalls.at(-1).slice(1), ['schedule','profile','club','b0','_target','club']);
    await page.type('input[placeholder="Search by unit"]','Riverside');
    await Promise.all([
      page.waitForRequest(request => request.url().includes('item=one'), {timeout:3000}),
      page.click('.view-directory-title')
    ]);
    options.targets = ['group'];
    fixtures.targets = [{id:'club@g.us',label:'Riverside club'}];
    assert.deepEqual(errors, []);
    await browserContext.close();
    return;
  }
  if (process.env.UNIT_DIRECTORY) {
    fixtures.bots.pendingVoices = 1;
    fixtures.bots.units.unassigned = ['Meetup','Meetup','123@lid','Former group'].map((name,i)=>({
      name, chatId: i===2 ? name : i+'@g.us', community:false, statuses:[i===3?'RETIRED':'DISCOVERED']
    }));
    page.setDefaultTimeout(4500);
    const clickText = async text => {
      const match = await page.evaluateHandle(text=>Array.from(document.querySelectorAll('button,[role=radio]'))
        .find(e=>e.getClientRects().length && e.textContent.trim()===text),text);
      assert(match.asElement(),text);
      await match.asElement().click(); await wait(300);
    };
    const screen = async name => {
      await shot(name);
      const over = await page.$$eval('body,.operator-content,.pref-page,.pref-actions,.pref-switcher,[data-ui=modal-body],.roster-identities',
        nodes=>nodes.filter(e=>e.clientWidth && e.scrollWidth-e.clientWidth>2).map(e=>e.className));
      assert.deepEqual(over,[],name);
      return page.evaluate(()=>document.body.innerText);
    };
    await go('/bots/units');
    assert.match(await screen('managed'),/1 profile · Complete/);
    await page.click('[aria-label="Filters"]');
    await page.waitForSelector('[aria-label="Serving bot"]',{visible:true});
    await screen('filters');
    await cancel();
    await clickText('Unassigned');
    const list=await screen('unassigned');
    assert.match(list,/0@g.us[\s\S]*1@g.us[\s\S]*Unnamed Group[\s\S]*123@lid/);
    assert.doesNotMatch(list,/Former group/);
    await clickText('Assign…');
    assert.match(await screen('assign-one'),/Assign Meetup · 0@g.us/);
    await cancel();
    await page.click('[aria-label="Create Personal Unit…"]');
    await page.waitForSelector('input[aria-label="Verified identity ID"]',{visible:true});
    await screen('personal');
    await cancel();
    await clickText('Select');
    const boxes=await page.$$('[aria-label^="Select Meetup"]');
    assert.equal(boxes.length,2);
    for(const box of boxes) await box.click();
    assert.match(await screen('selection'),/2 selected/);
    await clickText('Assign To…');
    assert.match(await screen('assign-many'),/Assign 2 Management Units/);
    await page.click('[aria-label="Responsible party"]');
    await page.waitForSelector('[role=option]',{visible:true});
    await page.click('[role=option]');
    await wait(250);
    await cancel();
    await clickText('Cancel');
    await go('/crews');
    assert.match(await screen('by-bot'),/1 legacy voice awaits migration review/);
    assert.equal(await page.$eval('.roster-identities .pref-error',e=>e.textContent), 'Stopped');
    await clickText('By Crew');
    await page.click('.roster-crew summary');
    assert.match(await screen('by-crew'),/Riverside club/);
    await clickText('Create Bot…');
    await page.waitForSelector('input[aria-label="Bot name"]',{visible:true});
    await screen('new-bot');
    await cancel();
    assert.deepEqual(errors,[]);
    await browserContext.close();
    return;
  }
  if (process.env.LAYOUT_AUDIT || process.env.ADAPTIVE) {
    const adaptive = process.env.ADAPTIVE;
    if (adaptive && !process.env.LIGHT) fixtures.appearance.phone.theme = fixtures.appearance.desktop.theme = 'dark';
    const phone = width < 761;
    if (phone) await page.setViewport({width,height:800,isMobile:true,hasTouch:true});
    const controlId = 'runtime.transport.groupControlGovernor.readSpacingMs';
    const panelId = 'plugin.sample0.agenda';
    const countId = 'runtime.transport.groupControlGovernor.lookupBurst';
    const groups = adaptive ? require('../src/platform/operatorConsole/trafficControlLayout.ts').TRAFFIC_CONTROL_GROUPS
      : [{title:'Lookups and changes',ids:[controlId,countId]}];
    manifest.modules[0] = present({id:'demo',permissions:[],actions:[],controls:[],pages:[...pages,
      {id:'platform-messages',path:'/runtime/messages',title:'Bot messages',renderer:'pluginSettings',rendererOptions:{pluginId:'core'}},
      {id:'group-control-traffic',path:'/traffic',title:'Pacing',renderer:'controls',rendererOptions:{groups,presets:adaptive?[{label:'Standard',values:{}}]:[]}}]});
    manifest.modules[1].pages.find(p=>p.id==='sample-tool').rendererOptions.controlIds = [panelId];
    fixtures.detail.enabledToolPlugins = ['sample0'];
    fixtures.inventory = {available:true,numbers:[],slots:[{takesAccount:true}]};
    fixtures['control-panel'].installedPacks = [{locale:'pt-PT',displayName:'Português (Portugal)',enabled:true}];
    const messages = namespace => ({descriptor:{id:namespace+'.messages',label:'Messages',section:'Messages',order:2,
      storage:{kind:'message-catalog',namespace},configurable:true,schema:{type:'object',properties:{}},sensitivity:{sensitive:false},
      ui:{widget:'builder',builderId:'generic.configured-messages.v1',textDefinitions:[
        {key:'welcome',order:1,label:'Welcome reply',topic:'Greetings',destination:'Group',variables:[]}
      ]}},validationWarnings:[],effectiveValue:{}});
    fixtures.controls = {controls:[messages('core'),messages('sample0'),
      {descriptor:{id:controlId,section:'Timing',order:1,configurable:true,restartRequirement:'NO_RESTART',label:'Pause between lookups',
        description:'Wait after reading group or community information. Longer delays reduce read traffic and make lookups slower. Default: 2 seconds.',schema:{type:'number',unit:'milliseconds'},
        ui:{widget:'number'},storage:{kind:'internal'},sensitivity:{sensitive:false}},effectiveValue:2000,validationWarnings:[]},
      {descriptor:{id:countId,section:'Timing',order:2,configurable:true,restartRequirement:'NO_RESTART',label:'Lookups at once',
        description:'How many lookups may go back to back after a quiet spell, before the pace above applies. Default: 10.',
        schema:{type:'number'},ui:{widget:'number'},storage:{kind:'internal'},sensitivity:{sensitive:false}},effectiveValue:10,validationWarnings:[]},
      {descriptor:{id:panelId,section:'Events',order:1,label:'Event profiles',schema:{type:'object',properties:{}},
        storage:{kind:'internal'},sensitivity:{sensitive:false},ui:{widget:'builder',builderId:'generic.console-view.v1',
          builderEndpoints:{state:'/api/v1/plugins/sample0/:unitId/operations/agenda',create:'/api/v1/plugins/sample0/:unitId/operations/create'}}}}
    ]};
    if (adaptive) {
      // Exercise the real distribution of policies, with synthetic numeric values.
      for (const group of groups) for (const id of group.ids) {
        if ([controlId,countId].includes(id)) continue;
        const source = fixtures.controls.controls.find(c=>c.descriptor.id===(id.endsWith('Ms')?controlId:countId));
        const label = id.split('.').pop().replace(/Ms$/, '').replace(/[A-Z]/g, c=>' '+c.toLowerCase());
        fixtures.controls.controls.push({...source,descriptor:{...source.descriptor,id,label,
          description:'Controls how often the operation can run. Longer delays reduce traffic and allow more time between requests.'}});
      }
    }
    fixtures.overview.runtimes = [{...bots[0],running:false,whatsappReady:false,bridgeActionsAvailable:true,
      lifecycleActionsAvailable:true,lastError:'Connection unavailable. Check this account before continuing.'}];
    const visible = selector => page.waitForSelector(selector,{visible:true,timeout:4500});
    const bar = '[data-ui=workspace-mobile-bar]';
    const labelsFit = async expected => {
      if (!phone) return;
      const labels = await page.$$eval(bar+' .workspace-destination-label', nodes=>nodes.map(el=>[el.innerText,el.scrollWidth-el.clientWidth]));
      for (const [label,extra] of labels) assert.equal(extra,0,label+' overflow');
      for (const label of expected) assert(labels.some(([value])=>value===label),JSON.stringify(labels));
    };
    // A problem dismissed from the list but still happening stays visible in Health; a stopped bot shows once, in its own row.
    fixtures.overview.incidents = [['workflows-stalled','Workflows are stalled'],['runtime-stopped-'+bots[0].runtimeBindingId,'Bot runtime is stopped']]
      .map(([id,title])=>({id,title,severity:'warning',domain:'runtime',detail:'Still happening.',actions:[]}));
    await go('/operator-notifications?focus=health');
    await visible('.diagnostics-list .m-row-trailing');
    await shot('diagnostics');
    const health = await page.$eval('.diagnostics-page',el=>el.innerText);
    assert.match(health,/Also Happening Now[\s\S]*Workflows are stalled/);
    assert.doesNotMatch(health,/Bot runtime is stopped|2 of 2 connected/);
    assert.match(health,/Incomplete status · 1 reported · 0 running/);
    await labelsFit(['Queues']);
    if (phone) assert(await page.$eval('.diagnostics-list .m-row:has(.m-row-trailing)',row=>{
      const text=row.querySelector('.m-row-subtitle').getBoundingClientRect();
      return text.width>200 && text.bottom<=row.querySelector('.m-row-trailing').getBoundingClientRect().top;
    }));
    else if (width >= 992) await checkSidebarBrand(page);
    await go('/platform/pacing');
    await visible('.operator-preferences [data-ui=input-group]');
    await shot('pacing');
    await labelsFit(['Formats','Languages']);
    assert(await page.$eval('.operator-preferences [data-ui=input-group]',group=>{
      const [input,unit]=Array.from(group.children,n=>n.getBoundingClientRect());
      const card=group.closest('[data-ui=adwaita-preferences-group]').getBoundingClientRect();
      const heading=group.closest('.m-section').querySelector('.m-section-title').getBoundingClientRect();
      return Math.abs(input.top-unit.top)<1 && unit.right<=card.right && Math.abs(heading.left-card.left)<4;
    }));
    const fields = await page.$$eval('.operator-preferences [data-ui=input-number]', nodes => nodes.map(node => {
      const field = node.getBoundingClientRect();
      const row = node.closest('[data-ui=preference-row]').getBoundingClientRect();
      const copy = node.closest('[data-ui=preference-row]').querySelector('.preference-copy').getBoundingClientRect();
      return { x:field.x, width:field.width, row:row.width, stacked:field.top >= copy.bottom, fits:field.right <= row.right };
    }));
    if (adaptive) {
      const metrics = await page.evaluate(()=>{
        const page = document.querySelector('.controls-page');
        const groups = [...page.querySelectorAll('.operator-group-column')].map(e=>e.getBoundingClientRect());
        const pane = page.closest('.operator-content');
        const style = getComputedStyle(pane);
        return {available:pane.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight),
          width:page.offsetWidth, columns:groups.map(g=>[g.left,g.width]),height:page.scrollHeight};
      });
      console.log(width,'settings',JSON.stringify(metrics));
      if (!baseline) {
        assert(Math.abs(metrics.width-Math.min(1426,metrics.available))<2);
        const [left,right]=metrics.columns;
        assert.equal(metrics.columns.length,2);
        assert.equal(right[0]>left[0],metrics.width>=1320);
        assert(left[1]<=920 && right[1]<=920);
        assert(fields.length>=4 && fields.every(f=>f.fits && f.width<=161 && f.stacked===phone),JSON.stringify(fields.slice(0,3)));
      }
      if (!baseline && width===1750) {
        const input = await page.$('.controls-page input[role=spinbutton]');
        await input.focus();
        await page.setViewport({width:1280,height:940});
        await wait();
        assert(await input.evaluate(el=>el===document.activeElement && el.isConnected));
        await page.setViewport({width,height:940});
        await page.click('[aria-label="Hide sidebar"]');
        await wait();
        assert.equal(await page.$eval('.controls-page',el=>el.offsetWidth),1426);
        await page.click('[aria-label="Show sidebar"]');
        await wait();
        await page.evaluate(()=>{
          document.documentElement.style.fontSize='125%';
          document.querySelector('.preference-help').textContent='Wartezeit zwischen Änderungen an Gruppen und Gemeinschaften. '.repeat(5);
        });
        await wait();
        assert(await page.$eval('.operator-content',el=>el.scrollWidth<=el.clientWidth+1));
        await page.evaluate(()=>document.documentElement.style.removeProperty('font-size'));
      }
      for (const [label,path] of [['roster','/crews'],['profiles','/scopes'],['accounts','/whatsapp-accounts-providers'],
        ['plugins',installedPluginsPath],['store',waapsPath],['routing','/ai-routing'],['languages','/installation/language-packs?runtimeBindingId=b0'],
        ['plugin-settings','/sample-settings?profileId=club&runtimeBindingId=b0'],['remote','/whatsapp-web'],['chats','/chats?inbox=list']]) {
        await go(path);
        await shot(label);
        const sizes = await page.evaluate(()=>{
          const pane=document.querySelector('.operator-content');
          const root=pane.querySelector('.pref-page,.whatsapp-accounts-providers-page,.waaps-store,.language-page,.plugin-config-page,.native-ui-chooser > div,.conversation-workspace');
          return [root?.offsetWidth,pane.clientWidth,pane.scrollWidth];
        });
        console.log(width,label,JSON.stringify(sizes));
        if (!baseline) {
          const [content,available,scroll]=sizes;
          assert(scroll<=available+1,label+' pane overflow');
          if (label==='remote') assert(content<=760);
          else if (label==='chats') assert.equal(content,available);
          else assert(Math.abs(content-Math.min(1426,metrics.available))<=2,label+' '+sizes);
        }
      }
      assert.deepEqual(errors,[]);
      await browserContext.close();
      return;
    }
    assert.equal(fields.length,2);
    assert(fields.every(field => field.fits && field.stacked === phone), JSON.stringify(fields));
    assert(Math.abs(fields[0].x-fields[1].x)<1 && Math.abs(fields[0].width-fields[1].width)<1, JSON.stringify(fields));
    assert(fields[0].width <= 180);
    assert(fields[0].row <= 920);
    const tool='/sample-tool?profileId=club&runtimeBindingId=b1&target=group&targetId=club%40g.us';
    const table={type:'table',columns:[{key:'name',label:'Name'},{key:'provider',label:'Provider'}],rows:[],emptyText:'No entries'};
    fixtures.agenda={kind:'console-view.v1',title:'Event profiles',blocks:[
      {type:'actions',items:[{label:'Create event profile',endpoint:'create'}]},table]};
    await go(tool);
    await shot('empty-tool');
    await visible('.view-panel [data-ui=empty] button');
    assert.equal(await page.$('.operator-content [role=tab]'),null);
    assert.equal(await page.$eval('.operator-content',el=>el.innerText.split('Event profiles').length-1),1);
    table.rows=[{id:'one',cells:{name:'example.'.repeat(12),provider:'Provider A'}}];
    await page.click('.view-panel [aria-label=Refresh]');
    await visible('.view-item-copy');
    await shot('tool-pairs');
    assert(await page.$eval('.view-item-copy',el=>el.clientWidth>=el.closest('.view-panel').clientWidth-8));
    await go('/bots/profile-replies?profileId=club&runtimeBindingId=b0');
    await shot('replies');
    await visible('.profile-reply-preview strong');
    // The old page opens the Replies tab of the profile, inside its unit.
    assert.equal(new URL(page.url()).searchParams.get('scopeTab'),'replies');
    assert.equal(await page.$('[role=tabpanel] [role=tablist]'),null);
    assert.equal(await page.$eval('.profile-sections [role=combobox][aria-label="Profile section"]',el=>el.innerText.trim()),'Replies');
    await page.$eval('.profile-reply-preview strong',el=>el.scrollIntoView({block:'center'}));
    assert(await page.$eval('.profile-reply-preview strong',el=>{
      const r=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }));
    await page.click('[data-keyboard-back]');
    await visible('.workspace-views [aria-label="Unit directory"]');
    assert(!new URL(page.url()).searchParams.has('profileId'));
    await go('/sample-settings?profileId=club&runtimeBindingId=b0');
    await shot('plugin-search');
    await visible('.message-search-row');
    if (phone) {
      await visible('.operator-phone-app-bar [aria-label="Search all settings"]');
      await page.tap('[aria-label="Search all settings"]');
      await visible('.plugin-config-search');
    }
    await go('/whatsapp-accounts-providers');
    await shot('capacity');
    await visible('.account-number-choice');
    assert(await page.$eval('.account-number-choice',el=>el.closest('.m-section').getBoundingClientRect().top-
      document.querySelector('.account-directory').getBoundingClientRect().bottom>=16));
    await go('/installation/language-packs?runtimeBindingId=b0');
    await shot('languages');
    await visible('.language-page [role=switch]');
    assert(await page.$eval('.language-page [role=switch]',el=>{
      const title=el.closest('.m-row').querySelector('.m-row-heading').getBoundingClientRect();
      const sw=el.getBoundingClientRect();
      return sw.left>=title.right-1 && sw.top<title.bottom;
    }));
    await go('/chats?inbox=list');
    await checkPageAction('Sync chats and contacts');
    assert.deepEqual(errors,[]);
    await browserContext.close();
    return;
  }
  if (process.env.WORKSPACE_ORDER) {
    page.setDefaultTimeout(8000);
    const phone = width < 992;
    const cacheKey = 'wabp.workspaceOrder.v1.' + JSON.stringify(['oidc', 'order-operator']);
    const standard = ['Operations', 'Chats', 'Bots', 'WhatsApp Remote', 'WAAPS', 'Accounts & Devices', 'Platform'];
    const menu = 'nav[aria-label="Workspaces"]';
    const saves = () => writes.filter(write => write.key === 'workspace-order').map(write => JSON.parse(write.data).order);
    const order = async () => {
      if (phone && !await page.$(menu)) await page.click('[aria-label="Open workspaces"]');
      await page.waitForSelector(menu + ' a', { visible: true });
      return page.$$eval(menu + ' li a', links => links.map(link => link.textContent.trim()));
    };
    // The order arrives after the first paint, so wait for it instead of reading once.
    const expectOrder = async expected => {
      let actual;
      for (let attempt = 0; attempt < 20; attempt++) {
        actual = await order();
        if (actual.join() === expected.join()) return;
        await wait(100);
      }
      assert.deepEqual(actual, expected);
    };
    fixtures.session = { ...fixtures.session, operatorId: 'order-operator' };
    fixtures['workspace-order'] = { order: null };
    await page.goto('http://test.invalid/');
    await page.waitForFunction(() => location.pathname === '/operator-notifications');
    await expectOrder(standard);
    assert.deepEqual(saves(), [], 'the default order is not saved as a choice');
    await shot('workspace-order-default');

    if (phone) await cancel();
    await page.click('[data-main-menu]');
    await page.waitForSelector('[data-ui=main-menu] [role=menuitem]');
    await page.$$eval('[data-ui=main-menu] [role=menuitem]', items => items.find(item => item.textContent.trim() === 'Account').click());
    await page.waitForSelector('.account-menu-item', { visible: true });
    await page.$$eval('.account-menu-item', items => items.find(item => item.textContent.trim() === 'Navigation Preferences…').click());
    await page.waitForSelector('[aria-label="Drag Platform"]', { visible: true });
    await page.focus('[aria-label="Drag Platform"]');
    await page.keyboard.press('Space'); await wait();
    await page.keyboard.press('ArrowUp'); await wait();
    await page.keyboard.press('Space'); await wait();
    await cancel();
    const moved = [...standard.slice(0, 5), 'Platform', 'Accounts & Devices'];
    await expectOrder(moved);
    const savedIds = ['operations', 'whatsapp', 'bots', 'native-ui', 'plugins', 'installation', 'accounts'];
    assert.deepEqual(saves(), [savedIds]);

    // Another browser, or the same one at a new address: only the server knows the order.
    fixtures['workspace-order'] = { order: savedIds };
    await page.evaluate(() => localStorage.clear());
    await page.goto('http://test.invalid/');
    await expectOrder(moved);
    assert.deepEqual(saves(), [savedIds]);

    // An order from before the server kept it is handed over once.
    fixtures['workspace-order'] = { order: null };
    await page.evaluate((key, ids) => localStorage.setItem(key, JSON.stringify(ids)), cacheKey, ['bots', 'operations']);
    await page.goto('http://test.invalid/');
    await expectOrder(['Bots', 'Operations', 'Chats', 'WhatsApp Remote', 'WAAPS', 'Accounts & Devices', 'Platform']);
    assert.deepEqual(saves(), [savedIds, ['bots', 'operations']]);

    // The server's order wins over an older copy in this browser.
    fixtures['workspace-order'] = { order: savedIds };
    await page.goto('http://test.invalid/');
    await expectOrder(moved);
    assert.deepEqual(saves(), [savedIds, ['bots', 'operations']]);
    assert.deepEqual(errors, []);
    await browserContext.close();
    return;
  }
  if (process.env.ADWAITA_APPEARANCE) {
    // The theme is shared. Only the edited preference is sent.
    const device = width < 840 ? 'phone' : 'desktop';
    fixtures.session.operatorId = 'example';
    fixtures.appearance = {phone:{theme:'light'},desktop:{theme:'light',density:'comfortable'}};
    fixtures[device] = {...fixtures.appearance[device],theme:'dark'};
    await page.evaluateOnNewDocument(profiles=>{
      document.cookie='wabp-csrf=fixture; path=/';
      localStorage.setItem('wabp-console-appearance-profiles-v2',JSON.stringify({owner:'oidc:example',profiles}));
      window.themesSeen = [];
      new MutationObserver(records => {
        for(const record of records) if(record.attributeName==='data-theme') window.themesSeen.push(record.target.dataset.theme);
      }).observe(document,{attributes:true,subtree:true,attributeFilter:['data-theme']});
    },fixtures.appearance);
    await page.goto('http://test.invalid/chats?inbox=list');
    await page.waitForSelector('[data-main-menu]',{visible:true});
    await page.keyboard.press('F10');
    await page.locator('::-p-text(Preferences)').click();
    await page.waitForSelector('[role="combobox"][aria-label="Theme"]:not(:disabled)',{visible:true});
    assert.equal(await page.$('[aria-label="Skin"]'),null);
    assert.equal(await page.$eval('html',el=>el.dataset.theme),'light');
    assert.equal(!!await page.$('[role="combobox"][aria-label="Desktop density"]'), device==='desktop');
    if(device==='desktop') assert.equal(await page.$eval('html',el=>el.dataset.appearanceDensity),'comfortable');
    assert.deepEqual(await page.evaluate(()=>[...new Set(window.themesSeen)]),['light']);
    await page.click('[role="combobox"][aria-label="Theme"]');
    await page.locator('::-p-text(Dark)').filter(el => el.closest('[role=option]')).click();
    await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
    await wait();
    assert.deepEqual(writes.filter(w=>['phone','desktop'].includes(w.key)).map(w=>[w.key,JSON.parse(w.data)]),[[device,{theme:'dark'}]]);
    assert.deepEqual(await page.evaluate(()=>[...new Set(window.themesSeen)]),['light','dark']);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('wabp-console-appearance-profiles-v2')).profiles);
    assert.deepEqual(stored, { phone: { theme:'dark' }, desktop: { theme:'dark',density:'comfortable' } });
    assert.equal(await page.$eval('[data-workspace-shell]',el=>el.dataset.workspaceShell),'adwaita');
    await shot('adwaita-appearance');
    await browserContext.close();
    assert.deepEqual(errors,[]);
    return;
  }
  if (process.env.VISUAL_CONSISTENCY) {
    const mobile = width < 992;
    const pages = 'nav[aria-label="Operations pages"]';
    const title = mobile ? '.operator-phone-heading h1' : '[data-ui="adwaita-window-title"] h1';
    const typography = selector => page.$eval(selector, element => {
      const { fontSize, fontWeight, lineHeight } = getComputedStyle(element);
      return [fontSize, fontWeight, lineHeight];
    });
    fixtures.notifications = fixtures['operator-notifications'];
    await go('/operator-notifications?focus=health');
    await page.waitForSelector('.diagnostics-page .m-section-title', { visible: true });
    assert.deepEqual(await typography(title), ['16px', '700', '20px']);
    const section = await typography('.diagnostics-page .m-section-title');
    const empty = await typography('.diagnostics-page [data-ui="adwaita-status-page"] h2');
    assert.deepEqual(section, ['15px', '700', '20px']);
    assert.deepEqual(empty, ['15px', '600', '20px']);
    const more = pages + ' button[aria-haspopup="dialog"]';
    if (mobile && await page.$(more)) {
      await page.click(more);
      await page.waitForSelector('[data-ui="workspace-page-menu"]', { visible: true });
    }
    const icons = new Map(await page.$$eval(pages + ' a', links =>
      links.map(link => [link.innerText.trim(), link.querySelector('svg')?.dataset.symbolic])));
    if (mobile && await page.$(more)) await cancel();
    assert.deepEqual(['Attention', 'History'].map(label => icons.get(label)),
      ['dialog-warning', 'document-open-recent']);
    await shot('consistent-diagnostics');

    await go('/operator-history?view=statistics');
    await page.waitForSelector('.statistics-page .m-section-title', { visible: true });
    assert.deepEqual(await typography('.statistics-page .m-section-title'), section);
    assert.deepEqual(await typography('.statistics-page [data-ui="card-title"]'), section);
    await shot('consistent-statistics');

    await go('/operator-notifications');
    const attention = 'button[aria-label="Attention options"]';
    await page.waitForSelector(attention, { visible: true });
    assert(await page.$eval(attention, element => !!element.querySelector('.lucide-ellipsis')));
    await page.click(attention);
    const attentionRead = '[role="menuitem"] .lucide-check-check';
    await page.waitForSelector(attentionRead, { visible: true });
    const attentionSize = await page.$eval(attentionRead, icon => icon.getBoundingClientRect().width);
    await cancel();
    const bell = 'button[aria-label="Notifications"]';
    if (mobile && !await page.$(bell)) await openPageActions();
    await page.click(bell);
    const bellRead = 'button:has(.lucide-check-check)';
    await page.waitForSelector(bellRead, { visible: true });
    const [label, bellSize] = await page.$eval(bellRead, button =>
      [button.innerText.trim(), button.querySelector('svg').getBoundingClientRect().width]);
    assert.equal(label, 'Mark All Read');
    assert.equal(bellSize, attentionSize);
    await browserContext.close();
    assert.deepEqual(errors, []);
    return;
  }
  if (process.env.NOTIFICATION_BELL) {
    const mobile = width < 992;
    await page.setViewport({width, height:mobile ? 800 : 640, isMobile:mobile, hasTouch:mobile});
    const bell = 'button[aria-label="Notifications"]';
    const item = '.notification-popover-item';
    const press = async selector => {
      await page.waitForSelector(selector,{visible:true,timeout:4000});
      if (mobile) await page.tap(selector);
      else await page.click(selector,{delay:55});
    };
    fixtures.appearance = { phone:{theme:'dark'}, desktop:{theme:'dark',density:'compact'} };
    fixtures.notifications = fixtures['operator-notifications'];
    await page.goto('http://test.invalid/chats?inbox=list');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    if (mobile) await openPageActions();
    await press(bell);
    await page.waitForSelector(item,{visible:true,timeout:4000});
    assert.equal(await page.$eval(bell,el=>el.getAttribute('aria-expanded')),'true');
    await shot('adwaita-notifications');
    if (!mobile) {
      await cancel();
      assert(await page.$eval(bell,el=>el === document.activeElement && el.getAttribute('aria-expanded') === 'false'));
      await page.keyboard.press('Enter');
    }
    await press(item);
    await page.waitForFunction(()=>new URLSearchParams(location.search).get('notification') === 'power', {timeout:4000});
    assert.equal(new URL(page.url()).pathname,'/operator-notifications');
    await page.waitForSelector(item,{hidden:true,timeout:3000});
    if (mobile) await page.waitForSelector(bell,{hidden:true,timeout:3000});
    await browserContext.close();
    assert.deepEqual(errors,[]);
    return;
  }
  if (process.env.FIELD_CLICKS) {
    manifest.modules[1].pages[1].rendererOptions.controlIds = ['plugin.sample0.agenda'];
    const choice = (key, label, values = ['omitted', 'optional', 'required']) => ({
      kind: 'select', key, label, value: values[0], options: values.map(value => ({ value, label: value }))
    });
    fixtures.agenda = { kind: 'console-view.v1', title: 'Edit event profile', blocks: [{
      type: 'form', id: 'properties', fields: [
        choice('location','Location'), choice('end','End time'),
        choice('target','Post reminder in',['group','subgroup'])
      ], submit: {label:'Save',endpoint:'state'}
    }] };
    const touch = width < 760;
    if (touch) await page.setViewport({width, height:800, isMobile:true, hasTouch:true});
    const option = '[data-ui=select-option]';
    const trigger = name => '[data-ui=select] button[aria-label="' + name + '"]';
    fixtures.appearance = { phone:{theme:'dark'}, desktop:{theme:'dark',density:'compact'} };
    await page.goto('http://test.invalid/sample-tool?unitId=club&runtimeBindingId=b1&target=group&targetId=club%40g.us');
    await page.waitForSelector(trigger('Location'), {visible:true});
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    // A synthesized click skips the mouseup that used to dismiss wide fields.
    for (const [label, part, expected] of [
      ['Location','text','optional'], ['End time','arrow','optional'],
      ['End time','text','required'], ['Location','padding','required'],
      ['Post reminder in','middle','subgroup']
    ]) {
      const selector = trigger(label);
      const [x,y] = await page.$eval(selector, (el,part) => {
        const field = el.closest('[data-ui=select]');
        field.scrollIntoView({block:'nearest'});
        const b = field.getBoundingClientRect();
        return [part === 'text' ? b.left+28 : part === 'arrow' ? b.right-22 :
          part === 'padding' ? b.left+4 : b.left+b.width/2, b.top+b.height/2];
      },part);
      if (touch) await page.touchscreen.tap(x,y);
      else await page.mouse.click(x,y,{delay:55});
      await wait(160);
      assert.equal(await page.$eval(selector, el=>el.getAttribute('aria-expanded')), 'true', [width,label,part].join(' '));
      const item = option + ':nth-child(' + (expected === 'required' ? 3 : 2) + ')';
      if (touch) await page.tap(item);
      else await page.click(item);
      await page.waitForFunction((selector,expected) => {
        const el = document.querySelector(selector);
        return el?.textContent === expected && el.getAttribute('aria-expanded') === 'false';
      }, {timeout:3000}, selector, expected);
    }
    const location = trigger('Location');
    await page.focus(location);
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector(option,{visible:true});
    await cancel();
    assert(await page.$eval(location, el => el === document.activeElement && el.getAttribute('aria-expanded') === 'false'));
    await shot('adwaita-fields');
    await browserContext.close();
    assert.deepEqual(errors,[]);
    return;
  }
  if (process.env.SECTION_CONSISTENCY) {
    fixtures['cloud-binding'] = {
      account: { appType: 'business' }, source: 'none', revision: 0, callbackPath: '/webhooks/whatsapp/flows/fixture',
    };
    fixtures['whatsapp-accounts-providers'].accounts[0].appType = 'business';
    await go('/whatsapp-accounts-providers');
    const connect = await page.waitForSelector('button[aria-label="Connect account"][data-variant="primary"]', { visible: true });
    assert(connect);
    await page.click('.account-directory .m-row-main');
    const details = '.account-settings-workspace .m-detail-body';
    await page.waitForSelector(details + ' button[aria-label="Sync chats and contacts"]', { visible: true });
    await page.waitForFunction(selector =>
      [...document.querySelectorAll(selector + ' button')].some(button => button.textContent.trim() === 'Connect Meta Cloud…'), {}, details);
    assert.equal(await page.$('.account-settings-workspace .m-panel-tabs'), null);
    const sections = await page.$$eval(details + ' section[aria-labelledby]', sections => sections.map(section => {
      const title = section.querySelector('.m-section-title');
      const panel = section.querySelector(':scope > .m-section-box, :scope > .account-connections');
      return { title: title?.textContent.trim(), level: title?.tagName, label: section.getAttribute('aria-labelledby'),
        id: title?.id, size: title && getComputedStyle(title).fontSize, border: panel && getComputedStyle(panel).borderTopWidth };
    }));
    const wanted = sections.filter(({ title }) => ['Connections', 'Meta Cloud', 'Account Tools'].includes(title));
    assert.deepEqual(wanted.map(({ title }) => title), ['Connections', 'Meta Cloud', 'Account Tools']);
    assert(wanted.every(section => section.level === 'H3' && section.label === section.id && section.border === '1px'));
    assert.equal(new Set(wanted.map(({ size }) => size)).size, 1);
    const actions = await page.$$eval(details + ' button[data-ui="button"]', nodes => Object.fromEntries(nodes.map(node =>
      [node.getAttribute('aria-label') || node.textContent.trim(), [node.dataset.variant, node.dataset.size]])));
    assert.deepEqual(actions['Refresh Account Type'], ['text', 'small']);
    assert.deepEqual(actions['Connect Meta Cloud…'], ['text', 'middle']);
    assert.deepEqual(actions['Sync chats and contacts'], ['default', 'middle']);
    assert.equal(await page.$eval(details + ' .m-setting-row .m-setting-help', node => node.textContent), 'Business');
    assert.equal(await page.$('.account-settings-workspace .m-detail-back'), null);
    assert(await page.$('[data-keyboard-back]'));
    assert.equal(actions['Delete Account…'][0], 'default');
    assert(!sections.some(section => section.title === 'Danger zone'));
    const links = await page.$$eval('.account-connections a', nodes => nodes.map(node => new URL(node.href).searchParams.get('tab')));
    assert.deepEqual(links, ['telephony', 'primary', 'linked', 'linked']);
    await shot('account-section-layout');

    fixtures.sample0 = { plugin: { pluginId: 'sample0', installed: true }, enabledProfiles: [] };
    await go(installedPluginsPath + '?plugin=sample0');
    await page.waitForSelector('.plugin-detail-page .m-section-box', { visible: true });
    const pluginSections = await page.$$eval('.plugin-detail-page section[aria-labelledby]', sections => sections.map(section => {
      const title = document.getElementById(section.getAttribute('aria-labelledby'));
      const box = section.querySelector(':scope > .m-section-box');
      return { title: title.textContent.trim(), size: getComputedStyle(title).fontSize, border: getComputedStyle(box).borderTopWidth };
    }));
    assert.deepEqual(pluginSections.map(({ title }) => title), ['What It May Do', 'Works With', 'Used By']);
    assert(pluginSections.every(({ size, border }) => size === wanted[0].size && border === '1px'));
    await shot('plugin-section-layout');

    fixtures.preview = {routes:[{task:'assistant', title:'Assistant Conversations', status:'Ready',
      reason:'Matches the selected profile.', accounts:[
        {id:'first',label:'Primary',model:'Large'}, {id:'second',label:'Secondary',model:'Small'}
      ]}]};
    await go('/ai-routing?previewBot=b0');
    const routing = await page.waitForSelector('section[aria-labelledby] .pref-routes:has(.pref-expander)', { visible: true });
    const heading = await routing.evaluate(list => document.getElementById(list.closest('section').getAttribute('aria-labelledby')).textContent);
    assert.equal(heading, 'Installation-Wide Availability');
    await page.click('.pref-routes summary');
    assert.match(await routing.evaluate(list => list.innerText), /Assistant Conversations[\s\S]*Primary · Large[\s\S]*Fallback Order[\s\S]*Secondary · Small/);
    await shot('routing-section-layout');
    assert.deepEqual(errors, []);
    await browserContext.close();
    return;
  }
  if (process.env.SECTION_LAYOUT) {
    const mobile = width < 600;
    const available = manifest.modules[0].pages;
    const source = available.find(p=>p.id==='operator-history');
    if (!available.some(p=>p.id==='sample-5')) for(let n=5;n<=7;n++) {
      available.push({...source,id:'sample-'+n,path:'/sample-'+n,navLabel:'Report '+n,order:100+n});
    }
    const root = fixtures['crew.inbox'].result.items.find(item=>item.type==='community').community.root;
    root.bots = root.bots.map(bot=>({...bot,present:true}));

    if (mobile) await page.setViewport({ width, height: 800, isMobile: true, hasTouch: true });
    fixtures.list[0].name = 'Topo & Maré community profile';
    fixtures.detail = { ...fixtures.detail, ...fixtures.list[0] };
    fixtures.installed = { plugins: Array.from({length:9}, (_,i) => ({
      installed: true, pluginId: 'sample'+i, name: 'Address Book Synchronization '+i,
      description: 'Keep the list of members synchronized with a shared directory and distribute updates to all operators and assistants.'
    })) };
    manifest.modules[1].pages[0].path = '/bot/plugins/sample0/settings';
    Object.assign(fixtures['whatsapp-accounts-providers'].accounts[0], {
      displayName:'Very long community support and requests profile', formattedPhoneNumber:'+351 912 345 678 901'
    });
    fixtures['cloud-binding'] = {};
    const bar = '[data-ui="workspace-mobile-bar"]';
    const drawer = '[aria-label="Open workspaces"]';
    const press = async selector => {
      await page.waitForSelector(selector,{visible:true,timeout:3000});
      if (mobile) await page.tap(selector);
      else await page.click(selector,{delay:55});
      await wait(240);
    };
    fixtures.appearance = { phone:{theme:'light'}, desktop:{theme:'light',density:'compact'} };
    await page.goto('http://test.invalid/settings/bot-profiles?unitId=club&runtimeBindingId=b0');
    await page.waitForSelector('.scope-plugin-list [role="switch"]',{visible:true,timeout:5500});
    const audit = async name => {
      await shot('adwaita-'+name);
      const issues = await page.evaluate(mobile => {
        const issues = [];
        for (const node of document.querySelectorAll('button,a[href],input:not([type=hidden]),[role=switch],[role=tab],[role=menuitem],summary')) {
          const target = node.closest('label[data-ui=radio],label[data-ui=checkbox]') || node;
          const b = target.getBoundingClientRect();
          if (b.width<2 || b.height<2 || b.top<0 || b.bottom>innerHeight || b.left>=innerWidth || b.right<=0 || node.closest('[inert]')) continue;
          const label = node.getAttribute('aria-label') || node.innerText || node.getAttribute('placeholder') || node.className;
          if (mobile && (b.width<43.95 || b.height<43.95)) issues.push([label,b.width,b.height]);
        }
        return issues;
      },mobile);
      assert.deepEqual(issues, [],name+' '+JSON.stringify(issues));
    };
    const sections = async labels => {
      const actual = await page.$$eval(bar+' .workspace-destination-label', nodes=>nodes.map(el=>el.textContent.toLowerCase()));
      assert.deepEqual(actual, mobile ? labels : []);
    };
    await audit('profiles');
    assert(await page.evaluate(()=>document.querySelector('meta[name=theme-color]').content===getComputedStyle(document.documentElement).backgroundColor));
    await sections(['roster','units']);
    assert.equal(await page.$('[data-ui=page-fab]'),null);
    if (mobile) {
      assert.equal(await page.$$eval('[data-keyboard-back]',nodes=>nodes.length),1);
      assert(await page.$('.scope-plugin-list a[href*="/sample0/settings"]'));
      assert(!await page.$('.scope-plugin-list [title=Settings]'));
    } else {
      await checkSidebarBrand(page);
      assert(await page.$('.scope-plugin-list [title=Settings]'));
    }
    // Profile links now open the unit editor. Renaming is inline and copying is an expander.
    assert.equal(await page.$eval('input[aria-label="Profile name"]', el=>el.value), 'Club profile');
    const copy = await page.evaluateHandle(()=>Array.from(document.querySelectorAll('summary'))
      .find(el=>el.textContent.includes('Create, Duplicate or Import')));
    await copy.asElement().click();
    await page.waitForSelector('input[aria-label="New profile name"]',{visible:true,timeout:3000});
    await audit('profile-copy');
    await copy.asElement().click();
    await go('/whatsapp-accounts-providers');
    await audit('accounts');
    await sections(['accounts','device pool']);
    assert(await page.$$eval('.account-directory .m-row',rows=>rows.length && rows.every(row=>
      row.querySelector('.m-row-subtitle').getBoundingClientRect().right<=row.querySelector('.m-row-trailing').getBoundingClientRect().left)));
    await press('.account-directory a');
    await audit('account-detail');
    assert.equal(await page.$('.account-settings-workspace .m-panel-tabs'), null);
    await go('/chats?inbox=list');
    await audit('chats');
    await sections([]);
    await press('.chat-list-toolbar button[aria-haspopup]');
    await page.waitForSelector('[data-ui=dropdown-item]',{visible:true,timeout:2000});
    await press('[data-ui=dropdown-item]:nth-child(2)');
    await audit('sorted');
    assert.match(await page.$eval('.chat-list-toolbar',el=>el.innerText),/Name A.Z/i);
    await press('[aria-label="New chat"]');
    await page.waitForSelector('[aria-label="Search people and groups"]',{visible:true,timeout:2000});
    await audit('new-chat');
    await cancel();
    if(mobile){
      await press(drawer);
      await audit('drawer');
      assert(await page.$eval('.operator-mobile-nav',dialog=>{
        const title=document.getElementById(dialog.getAttribute('aria-labelledby'));
        const description=document.getElementById(dialog.getAttribute('aria-describedby'));
        const brand=dialog.querySelector('.operator-drawer-brand');
        const close=dialog.querySelector('[data-ui=drawer-close] button');
        return title?.textContent==='WAAP' && description?.textContent==='Platform for WhatsApp Automation'
          && brand.querySelector('svg[aria-hidden=true]') !== null
          && brand.querySelector('div').getBoundingClientRect().right<=close.getBoundingClientRect().left;
      }));
      assert.match(await page.$eval('.operator-mobile-nav',el=>el.innerText),/Bots/i);
      await press('.operator-mobile-nav [data-ui=drawer-close] button');
      assert.equal(await page.$('.operator-mobile-nav'),null);
    }
    await go('/whatsapp-accounts-providers?connect=external');
    await page.waitForSelector('label[data-ui=radio]',{visible:true,timeout:3000});
    await audit('connect');
    await cancel();
    await go('/bots/units?unitId=riverside&tab=coverage');
    await page.waitForFunction(()=>document.body.innerText.includes('Chat Coverage'),{timeout:3000});
    await audit('coverage');
    await go('/bots/units?unitId=riverside&tab=overview');
    await audit('transfer');
    await press('[aria-label="New responsible party"]');
    await page.waitForSelector('[role=option]',{visible:true,timeout:3000});
    await press('[role=option]');
    await go('/primary-device');
    await audit('device-pool');
    if (mobile) {
      await go('/operator-notifications');
      await press(bar+' button[aria-haspopup]');
      await audit('more-sections');
      assert(await page.$('[data-ui=workspace-page-menu] a[href*="sample-7"]'));
      await cancel();
    } else {
      await go('/chats?chatId=community%40g.us');
      await audit('community');

    }
    await browserContext.close();
    assert.deepEqual(errors,[]);
    return;
  }
  if (process.env.CONVERSATION_MESSAGES) {
    fixtures.view = { ...fixtures.view, mediaTotal: 2 };
    const settings = '.conversation-adwaita-header button[aria-label="Settings"]';
    const gallery = '[data-ui="conversation-gallery"] iframe';
    const transcript = '#panel-chat iframe';
    await go('/chats?chatId=club%40g.us&section=media');
    await page.waitForSelector(gallery, { visible: true });
    await page.waitForSelector(transcript);
    await page.$eval(transcript, frame => { frame.dataset.original = 'yes'; });
    await page.click(settings);
    await page.waitForSelector('#panel-settings', { visible: true });
    assert.equal(await page.$(gallery), null);
    assert.equal(new URL(page.url()).searchParams.get('section'), null);
    assert.equal(await page.$('.conversation-main .archive-adwaita-switcher'), null);
    await shot('conversation-settings-messages');
    await page.click(settings);
    await page.waitForSelector(transcript, { visible: true });
    assert.equal(await page.$eval(transcript, frame => frame.dataset.original), 'yes');
    assert.equal(new URL(page.url()).searchParams.get('chatId'), 'club@g.us');
    await shot('conversation-messages');
    await browserContext.close();
    assert.deepEqual(errors, []);
    return;
  }
  if (process.env.CHAT_LAYOUT) {
    fixtures.appearance = { phone: { theme: 'light' }, desktop: { theme: 'light', density: 'compact' } };
    await page.goto('http://test.invalid/chats?inbox=list');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light' &&
      document.querySelectorAll('.chat-type-filter [role=radio]').length === 6);
    const fits = async selector => {
      await page.waitForSelector(selector, { visible: true, timeout: 3500 });
      const clipped = await page.$$eval(selector, nodes => nodes.filter(node => {
        const r = node.getBoundingClientRect();
        if (!r.width || !r.height) return true;
        if (r.left < -1 || r.right > innerWidth + 1 || r.top < -1 || r.bottom > innerHeight + 1) return true;
        return !node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }).map(node => node.innerText || node.getAttribute('aria-label')));
      assert.deepEqual(clipped, [], width + ' ' + selector + ' clipped ' + clipped);
    };
    await wait();
    await shot('adwaita-list');
    await fits('.chat-type-filter [role=radio]');
    await fits('.chat-list-toolbar button');
    assert(await page.$eval('.conversation-rail', rail => {
      const list = rail.querySelector('.conversation-list').getBoundingClientRect();
      const bounds = rail.getBoundingClientRect();
      return list.left >= bounds.left - 1 && list.right <= bounds.right + 1;
    }), 'Adwaita chat list crossed the divider');
    await button('People');
    assert.equal(new URL(page.url()).searchParams.get('filter'), 'people');
    await button('Filters');
    await fits('.chat-list-filter-panel [data-ui="segmented"] button');
    await button('Production');
    assert.equal(new URL(page.url()).searchParams.get('fixtures'), 'production');
    const state = '.chat-list-filter-panel button[aria-label="State"]';
    await page.click(state,{delay:55});
    await page.waitForSelector('[data-ui=select-option]', {visible:true,timeout:3000});
    await page.click('[data-ui=select-option]');
    const clearState = '.chat-list-filter-panel [data-ui=select]:has(button[aria-label="State"]) button[aria-label="Clear"]';
    await page.waitForSelector(clearState, {visible:true,timeout:3000});
    assert.equal(await page.$eval(state,el=>el.textContent),'Left');
    await page.click(clearState);
    await page.waitForSelector(clearState, {hidden:true,timeout:3000});
    assert.equal(await page.$eval(state,el=>el.textContent),'Any state');
    assert.equal(await page.$eval(state,el=>el.getAttribute('aria-expanded')),'false');
    await cancel();
    await page.click('[aria-label="New chat"]');
    await wait(400);
    await fits('input[aria-label="Search people and groups"]');
    await fits('.conversation-suggestions button');
    await page.type('input[aria-label="Search people and groups"]', 'unlisted');
    await page.waitForSelector('.conversation-suggestions button', { visible: true, timeout: 3500 });
    await fits('.conversation-suggestions button');
    assert(await page.$eval('.conversation-suggestions button', node =>
      node.innerText.toLowerCase().includes('unlisted') && node.scrollWidth <= node.clientWidth + 1));
    await page.click('.new-chat-picker [data-ui="segmented"] button:last-child');
    if (width < 760) await page.setViewport({ width, height: 360 });
    await wait();
    await fits('#chat-number');
    assert(await page.$('.new-chat-picker button:disabled'));
    await page.type('#chat-number', '+12025550101');
    await wait();
    await fits('.new-chat-picker [data-ui="modal-footer"] button');
    assert.equal(await page.$('.new-chat-picker button:disabled'), null);
    await shot('adwaita-phone');
    await cancel();
    if (width < 760) await page.setViewport({ width, height: 800 });
    assert.deepEqual(errors, []);
    await browserContext.close();
    return;
  }
  if (process.env.GROUP_RETRY) {
    await go('/chats?chatId=club%40g.us');
    await page.locator('button[aria-label="Settings"]').click();
    const status = text => page.waitForFunction(t => document.body.innerText.includes(t), {timeout:5000}, text);
    await status('Could not load WhatsApp settings');
    await button('Permissions');
    const retry = '[role="status"] button';
    await page.click(retry);
    await status('Checking WhatsApp settings');
    assert(await page.$eval(retry, el => el.disabled && el.getAttribute('aria-busy') === 'true'));
    await page.click(retry);
    assert.equal(groupReads, 2);
    retryResponse.resolve();
    await status('Retry 1 failed');
    await status('Check that the selected account');
    await page.click(retry);
    await page.waitForSelector(retry, {hidden:true, timeout:5000});
    assert.equal(groupReads, 3);
    assert.equal(new URL(page.url()).searchParams.get('info'), 'permissions');
    await page.click('button[aria-label="Back to Settings"]');
    await status('Verified Riverside club');
    assert.deepEqual(errors, []);
    await browserContext.close();
    console.log('Settings retry verified at', width);
    return;
  }
  if (checkCommunity) {
    await go('/chats?chatId=' + encodeURIComponent(communityChatId));
    await page.waitForSelector('#panel-chat .community-chat-link', {visible:true});
    await page.$eval('#panel-chat .community-chat-link', row => { window.communityRow = row; });
    const firstInboxRead = inboxReads;
    const deadline = Date.now() + 5000;
    while (inboxReads < firstInboxRead + 3 && Date.now() < deadline) await wait(50);
    assert(inboxReads >= firstInboxRead + 3, 'Background inbox refresh must continue');
    assert.equal(communityReads, 1, 'Only the initial opening should query the live group list');
    assert(await page.$eval('#panel-chat .community-chat-link', row => row === window.communityRow));
    await button('Refresh groups');
    assert.equal(communityReads, 2, 'The explicit action should request a fresh live group list');
    assert.deepEqual(errors,[]);
    await browserContext.close();
    console.log('Community directory stayed stable at',width);
    return;
  }
  if(!process.env.PAGES_ONLY){
  await go('/chats?chatId=club%40g.us');
  await page.waitForFunction(()=>document.body.innerText.includes('Riverside club'),{timeout:5000});
  await wait(400);
  const reply=await shot('reply');
  if(!baseline){
    assert.match(reply,/Send as\s*Birch\s*Alba is not in this group/);
    const crewPicker = '.operator-context-switcher';
    if (width <= 760) { await go('/chats?inbox=list'); await wait(); }
    if (await page.$(crewPicker)) {
      await page.click(crewPicker);
      await wait();
      await page.focus('input[aria-label="Find a crew or bot"]');
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.evaluate(()=>document.activeElement.tagName),'BUTTON');
      await shot('context');
      await cancel();
      assert(await page.evaluate(selector => document.activeElement.matches(selector), crewPicker));
    } else assert(await page.$('.workspace-scope .context-static'));
    if (width <= 760) { await go('/chats?chatId=club%40g.us'); await wait(); }
  }
  const pluginFrame = async (selector, pluginName) => {
    const actual = await page.$eval(selector, element => ({
      border: getComputedStyle(element).borderTopStyle,
      background: getComputedStyle(element).backgroundColor,
      names: [...(element.closest('[data-ui=modal]') ?? element).querySelectorAll('.plugin-attribution')].map(tag=>tag.textContent.trim())
    }));
    assert.equal(actual.border,'dashed');
    assert.equal(actual.background,'rgba(0, 0, 0, 0)');
    assert(actual.names.includes(pluginName),JSON.stringify(actual));
  };
  if (process.env.INLINE_PANELS) {
    const pick = async (label, pluginName) => {
      await page.click('.whatsapp-composer button[aria-label*="ttach"]');
      await page.waitForSelector('[data-ui=dropdown-item]', {visible:true});
      const items = await page.evaluate(() => [...document.querySelectorAll('[data-ui=dropdown-item]')].map(item => {
        const tool = item.querySelector('.plugin-menu-label');
        return { label: tool?.firstChild?.textContent ?? item.innerText,
          plugin: tool?.querySelector('.plugin-attribution')?.textContent.trim() };
      }));
      assert.deepEqual(items.filter(item=>item.label===label).map(item=>item.plugin),[pluginName]);
      assert(!items.some(item=>item.label==='Who is coming?'));
      await page.evaluate(label=>[...document.querySelectorAll('[data-ui=dropdown-item]')].find(item=>
        (item.querySelector('.plugin-menu-label')?.firstChild?.textContent ?? item.innerText)===label).click(),label);
      await wait();
    };
    await pick('Poll'); await button('Managed poll'); await wait();
    const managed = await shot('inline-poll');
    assert.match(managed,/Publish poll/);
    assert.doesNotMatch(managed,/Previous polls/);
    await pluginFrame('[data-ui=modal] .plugin-contribution','Club Calendar');
    await page.keyboard.press('Escape'); await wait();
    await pick('Weather forecast','Weather'); await button('Prepare message');
    assert.match(await shot('inline-weather'), /16 °C/);
    await pluginFrame('.plugin-tool-panel','Weather');
    await page.keyboard.press("Escape"); await wait();
    await pick('Event'); await button('Who is coming?'); await button('Prepare message');
    assert.match(await shot('inline-event'), /Riverside walk RSVP/);
    await page.keyboard.press("Escape"); await wait();
    await page.click('button[aria-label="Settings"]'); await wait(600);
    assert(!await page.$('.whatsapp-info-block.is-plugin'));
    await button('Events'); await wait();
    assert.match(await shot('inline-calendar'), /Riverside walk/);
    assert.match(await page.$eval('.whatsapp-info-detail-header', el => el.textContent), /From Club Calendar/);
    await page.click('button[aria-label="Back to Settings"]'); await wait();
    await button('Members'); await wait();
    await page.click('section:not([hidden]) > div > .chat-panel-list [data-ui=collapse-header]'); await wait(500);
    assert.match(await shot('inline-members'), /Riverside walk/);
    await page.click('.member-list button.m-row-main'); await wait();
    await page.click('.member-list .chat-panel-list [data-ui=collapse-header]'); await wait(500);
    assert.match(await shot('inline-participant'), /Alex has confirmed attendance/);
    assert.match(await page.$eval('.member-list .chat-panel-disclosure', el => el.textContent), /From Club Calendar/);
    await page.click('button[aria-label="Back to Settings"]'); await wait();
  } else if (pluginAccessibility) {
    await page.click('button[aria-label="Settings"]');
    await wait(600);
  }
  if (process.env.INLINE_PANELS || pluginAccessibility) {
    await button('Permissions'); await wait();
    await page.click('section:not([hidden]) > div > .chat-panel-list [data-ui=collapse-header]'); await wait(500);
    const policy = await shot('inline-permissions');
    assert.match(policy,/Send archive notices/);
    if (!pluginAccessibility) {
      assert.match(policy, /From Club Calendar/);
      assert.match(policy,/See affected chats/);
    }
    assert.doesNotMatch(policy,/Additional notice option/);
    const archiveNotice = '[id="control-plugin.sample0.notices"] [role="switch"][aria-label="Send archive notices"]';
    const switchElement = await page.waitForSelector(archiveNotice, { visible: true, timeout: 5000 });
    if (pluginAccessibility) {
      const accessibleSwitch = await page.accessibility.snapshot({ root: switchElement });
      assert.equal(accessibleSwitch.role, 'switch');
      assert.equal(accessibleSwitch.name, 'Send archive notices');
      assert.equal(accessibleSwitch.checked, false);
    }
    await page.focus(archiveNotice);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.body.innerText.includes('Additional notice option'), { timeout: 5000 });
    await page.waitForFunction(selector =>
      document.activeElement?.matches(selector) && document.activeElement.getAttribute('aria-checked') === 'true'
      && document.activeElement.closest('[id="control-plugin.sample0.notices"]')
        .querySelector('[role="status"]').textContent.includes('Send archive notices. Saved'), { timeout: 5000 }, archiveNotice);
    assert.deepEqual(writes.filter(row=>row.key==='plugin.sample0.notices').map(row=>JSON.parse(row.data)),
      [{runtimeBindingId:'b1',unitId:'club',expectedValue:false,value:true}]);
    assert.equal(writes.filter(request=>['messages','create'].includes(request.key)).length,0);
    await go('/sample-settings?runtimeBindingId=b1&unitId=club');
    await page.waitForSelector('.plugin-config-editor', { visible: true, timeout: 5000 });
    assert.equal(await page.$('.plugin-contribution'),null,'Plugin settings must keep the standard workspace layout');
    assert.deepEqual(errors,[]);
    await browserContext.close();
    console.log(pluginAccessibility ? 'Plugin settings accessibility verified at' : 'Inline panels verified at', width);
    return;
  }
  if(process.env.CONTEXTUAL){
    const attach = async label => {
      await page.click('.whatsapp-composer button[aria-label*="ttach"], .whatsapp-composer button[aria-label^="Anex"]');
      await page.waitForSelector('[data-ui=dropdown-item]', { visible: true });
      await page.evaluate(label => [...document.querySelectorAll('[data-ui=dropdown-item]')].find(item => item.innerText === label).click(), label);
      await page.waitForSelector('.plugin-tool-panel');
    };
    await attach('Event from this profile');
    await page.type('.plugin-tool-field input', 'Riverside walk');
    await button('Prepare message');
    assert.match(await shot('plugin-event-preview'), /Riverside park/);
    await button('Change answers');
    assert.equal(await page.$eval('.plugin-tool-field input', node => node.value), 'Riverside walk');
    await button('Prepare message'); await button('Put in message box');
    await page.waitForSelector('input[aria-label="Event location"]');
    assert.equal(await page.$eval('input[aria-label="Event location"]', node => node.value), 'Riverside park');
    await attach('Who is coming?');
    await button('Prepare message');
    assert.match(await shot('plugin-rsvp-preview'), /Riverside walk RSVP/);
    await button('Put in message box');
    await button('Replace draft');
    assert.equal(await page.$eval('textarea[aria-label="Poll question"]', node => node.value), 'Riverside walk RSVP');
    for (const [label, capture, expected] of [['Forecast','plugin-forecast-preview',/16 °C/], ['Member news digest','plugin-digest-preview',/New walking routes/]]) {
      await attach(label);
      await button('Prepare message');
      assert.match(await shot(capture), expected);
      await page.keyboard.press("Escape");
    }
    await page.click('button[aria-label="Settings"]'); await wait(500);
    await button('Events');
    assert.match(await shot('plugin-events-settings'), /Riverside walk/);
    assert.match(await page.$eval('.whatsapp-info-detail-header', el => el.textContent), /From Event Manager/);
    await page.click('a[data-chat-return][href*="sample-tool"]');
    await page.waitForFunction(() => location.pathname === '/sample-tool');
    assert.equal(new URL(page.url()).searchParams.get('runtimeBindingId'), 'b1');
    await page.waitForFunction(() => document.body.innerText.includes('Bot Profile · Club profile'));
    assert.equal(await page.$('.plugin-contribution'),null,'The plugin workspace must use the standard page layout');
    await page.goBack();
    await page.waitForSelector('a[data-chat-return][href*="sample-tool"]', { visible: true });
    assert.match(new URL(page.url()).searchParams.get('info'), /events/);
    await page.waitForFunction(() => document.activeElement.matches('a[data-chat-return]'), { timeout: 3500 });
    assert.equal(writes.filter(request => request.key === 'messages').length, 0);
    await page.click('#tab-chat'); await wait();
  }
  if(process.env.EXTENDED){
    if(!baseline && width < 760){
      await page.click('.conversation-tools-slot button[aria-label="Chat tools"]');
      await button(lang.startsWith('pt') ? 'Histórico' : 'History');
      await wait();
      assert.match(await shot('history'), /Jump to page|Ir para a página/);
      await cancel();
    }
    await page.click('.whatsapp-composer button[aria-label*="ttach"], .whatsapp-composer button[aria-label^="Anex"]');
    await wait();await shot('attachments');await cancel();
    await go('/chats?inbox=list');
    await page.click('[aria-label="New chat"]');
    await wait();await shot('new-chat');await cancel();
  }
  await go('/chats?inbox=list');await button('Filters');await shot('filters');
  if(!baseline){
    await page.click('input[aria-label="Bot Profile"]');
    await wait();
    assert.match(await page.evaluate(()=>document.body.innerText),/Club profile/);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');await wait();
    await page.waitForFunction(() => new URL(location.href).searchParams.has('profileId'));
    await button('Clear filters');
    assert(!page.url().includes('profileId'));
  }
  await cancel();
  await go('/crews?crewId=demo&tab=members');await shot('roster');
  if(!baseline){
    await button('Remove');
    assert.match(await shot('remove'),/Birch will become/);
    await button('Remove and promote');
    await page.waitForSelector('[data-ui=form-item-message][data-status=error]',{timeout:2000});
    await page.type('[data-ui=modal] textarea','Membership review');
    const workers=fixtures['crew.overview'].result.crews[0].workers;
    workers.push({bindingId:'b2',binding:{...member,id:'b2',displayName:'Cedar'},duties:[],readiness:{groups:{gaps:[]}}});
    await button('Remove and promote');
    assert.match(await shot('changed'),/roster changed/);
    assert.equal(await page.$eval('[data-ui=modal] textarea',x=>x.value),'Membership review');
    await button('Remove and promote');
    assert.match(await page.evaluate(()=>document.body.innerText),/roster changed again/);
    workers.pop();
    await cancel();
  }
  await go(installedPluginsPath+'?view=updates');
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
  // Archive permissions now belong to plugins. The inline permissions flow covers changes.
  await go('/bots/units');
  const units=await shot('units');
  if(!baseline){
    assert.match(units,/Riverside club/);
    await page.click('input[type=checkbox]');
    await wait();
    assert.match(await shot('coverage-gaps'),/No matching managed units/);
  }
  await go('/operator-notifications');await shot('alerts');
  await page.click('[data-ui=directory-search-trigger]');
  await page.waitForSelector('input[aria-label="Search alerts"]',{visible:true});
  await page.type('input[aria-label="Search alerts"]','unknown');await wait(550);
  const empty=await shot('filtered');
  if(!baseline){
    assert.match(empty,/No matching alerts/);
    await button('Clear filters');
    assert.equal(await page.$eval('input[aria-label="Search alerts"]',el=>el.value),'');
    assert(!writes.some(x=>['crew.worker.remove','archive-policy','update-all'].includes(x.key)&&x.status===200));
  }
  }
  if(process.env.EXTENDED){
    for(const [label,path] of [
      ['coverage','/crews?crewId=demo&tab=coverage'],['roster-people','/crews?crewId=demo&tab=people&filters=open'],
      ['transfer','/crews?tab=move&unitId=club'],['profiles','/settings/bot-profiles'],
      ['accounts','/whatsapp-accounts-providers'],['connect','/whatsapp-accounts-providers?connect=external'],
      ['native','/native-ui'],['pool','/primary-device'],['installed','/plugin-catalog'],['store','/plugin-catalog?view=store'],
      ['sources','/plugin-catalog?view=sources'],['setup','/sample-settings?unitId=club&runtimeBindingId=b0'],['tools','/sample-settings?unitId=club&runtimeBindingId=b0&tab=tools&targetId=club%40g.us'],['queues','/operations/work?unitId=stale'],['activity','/operator-history'],
      ['health','/operator-notifications?focus=health'],['statistics','/operator-history?view=statistics'],['routing','/ai-routing?previewBot=b0'],
      ['languages','/installation/language-packs']
    ]){
      await go(path);
      if(label==='coverage')await wait(700);
      await shot(label);
      if(errors.length)break;
    }
  }
  if(process.env.COMPONENTS){
    const fixture=require('esbuild').buildSync({entryPoints:['tests/fixtures/console-components.jsx'],bundle:true,jsx:'automatic',
      minify:true,define:{'process.env.NODE_ENV':'"production"'},write:false});
    await page.evaluate(()=>{document.getElementById('root').hidden=true;document.body.appendChild(document.createElement('main')).id='sample'});
    await page.addScriptTag({content:fixture.outputFiles[0].text});
    for(const name of ['login','assign','placement','author','answers','time']){
      await page.evaluate(name=>window.openExample(name),name);
      await wait(480);
      if(name==='placement')await button('Edit');
      if(name==='answers'&&!baseline){
        await page.click('#sample input[type=radio]');
        await page.click('#sample input[type=checkbox]');
        assert.deepEqual(await page.evaluate(()=>window.answers),{attendance:'value0',time:['value0']});
      }
      if(name==='time'&&!baseline)assert(await page.$('input[type=time]'));
      await shot(name);
      if(name==='placement')await cancel();
    }
  }
  console.log('Missing', [...missing].join(', '),'requests',writes.map(x=>x.key));
  await browserContext.close();
  assert.deepEqual(errors,[]);
}
(async()=>{
  if(shots)fs.mkdirSync(shots,{recursive:true});
  const browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/chromium-browser',args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  try {for(const width of (process.env.WIDTHS||'1440').split(',').map(Number))await run(browser,width,process.env.LANG_TEST||'en');}
  finally {await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
