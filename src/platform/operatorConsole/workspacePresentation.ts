import type { OperatorConsoleModuleManifest, OperatorConsoleNavGroup, OperatorConsolePageDescriptor } from './types';

const workspaces = {
  accounts: { id: 'accounts', label: 'Accounts', icon: 'people', order: 10 },
  // Bot Profiles console (user 12-10): the crew's chats first, then its communities, the profile library, plugins
  // and the crew itself; settings and operations after.
  whatsapp: { id: 'whatsapp', label: 'Chats', icon: 'messages', order: 20 },
  communities: { id: 'communities', label: 'Communities & groups', icon: 'people', order: 22 },
  profiles: { id: 'profiles', label: 'Bot Profiles', icon: 'bot', order: 24 },
  plugins: { id: 'plugins', label: 'Plugins', icon: 'extension', order: 30 },
  crew: { id: 'crew', label: 'Crew', icon: 'runtime', order: 35 },
  settings: { id: 'settings', label: 'Settings', icon: 'settings', order: 40 },
  operations: { id: 'operations', label: 'Operations', icon: 'activity', order: 50 }
} satisfies Record<string, OperatorConsoleNavGroup>;

const pages: Record<string, { workspace: keyof typeof workspaces; label: string; order: number; home?: boolean }> = {
  'whatsapp-accounts-providers': { workspace: 'accounts', label: 'Accounts', order: 1 },
  'container-runtime': { workspace: 'accounts', label: 'Runtime', order: 2 },
  'whatsapp-web': { workspace: 'accounts', label: 'Native UI', order: 3 },
  'crew-chats': { workspace: 'whatsapp', label: 'Overview', order: 9, home: true },
  'chat-archive': { workspace: 'whatsapp', label: 'Conversations', order: 10 },
  units: { workspace: 'communities', label: 'Communities & groups', order: 12 },
  'access-permissions': { workspace: 'whatsapp', label: 'Contacts & bot access', order: 11 },
  groups: { workspace: 'whatsapp', label: 'Groups & communities', order: 12 },
  'plugin-catalog': { workspace: 'plugins', label: 'Library & WABS', order: 20 },
  'group-control-traffic': { workspace: 'settings', label: 'Delivery', order: 30 },
  'ai-routing': { workspace: 'settings', label: 'AI Routing', order: 31.5 },
  'platform-language': { workspace: 'settings', label: 'Language', order: 31 },
  'platform-messages': { workspace: 'settings', label: 'Bot replies', order: 32 },
  scopes: { workspace: 'profiles', label: 'Bot Profiles', order: 24 },
  crews: { workspace: 'crew', label: 'Crew', order: 36 },
  'operator-statistics': { workspace: 'operations', label: 'Statistics', order: 43 },
  'operator-notifications': { workspace: 'operations', label: 'Attention', order: 40 },
  'operator-overview': { workspace: 'operations', label: 'Diagnostics', order: 41 },
  'primary-device': { workspace: 'operations', label: 'Primary device', order: 41.5 },
  dovecote: { workspace: 'operations', label: 'Dovecote', order: 41.6 }
};

/** Runtime and WhatsApp Web are tabs of each account; their old pages redirect there. */
const ACCOUNT_TAB_ALIASES = [
  { path: '/runtime/services', search: '?tab=connection' },
  { path: '/platform/whatsapp-web', search: '?tab=web' }
];

/** Owning backend metadata controls both primary and local navigation. */
export function workspacePresentation(module: OperatorConsoleModuleManifest): OperatorConsoleModuleManifest {
  const presented = module.pages.map(page => {
    const presentation = pages[page.id];
    if (!presentation) return module.id.startsWith('plugin:')
      ? { ...page, workspace: workspaces.plugins, navHidden: true } : page;
    const { navGroup: _group, navSection: _section, navParentId: _parent, ...rest } = page;
    return { ...rest, workspace: workspaces[presentation.workspace], navLabel: presentation.label,
      order: presentation.order, defaultPage: presentation.home ?? false,
      ...(page.id === 'operator-notifications' ? { title: 'Attention', description: 'Unresolved problems and the next action for each affected account, chat or plugin.' } : {}),
      ...(page.id === 'operator-overview' ? { title: 'Diagnostics', description: 'Health of the bots, their WhatsApp connections, the database and plugins.' } : {}),
      ...(page.id === 'group-control-traffic' ? { title: 'Delivery', description: 'How quickly the bot works on WhatsApp, and which messages it marks as read.' } : {}),
      ...(page.id === 'platform-messages' ? { title: 'Bot replies', description: 'The words the bot uses in its own replies and notices.' } : {}),
      ...(['access-permissions','groups','container-runtime','whatsapp-web'].includes(page.id) ? { navHidden: true } : {}),
      ...(page.id === 'scopes' ? { title: 'Bot Profiles', path: '/settings/bot-profiles', routeAliases: [...(page.routeAliases ?? []), { path: page.path }, { path: '/settings/shared-settings' }], description: 'The settings a bot uses in its chats: plugins, language, timezone, archive policy and AI.' } : {}),
      ...(page.id === 'whatsapp-accounts-providers' ? { title: 'Account connections', navLabel: 'Account connections', description: 'WhatsApp connection, bot controls and WhatsApp Web for this account.',
        navHidden: true, runtimeContext: 'hidden', accountNavigation: { label: 'Crews', connectLabel: 'Connect account', settingsLabel: 'Account connections', icon: 'qr-code', tabs: [
          { id: 'connection', label: 'Connection', icon: 'sync-alt' },
          { id: 'web', label: 'Native UI', icon: 'whatsapp-qr' }
        ] },
        routeAliases: [...(page.routeAliases ?? []), ...ACCOUNT_TAB_ALIASES] } : {}),
      ...(page.id === 'platform-language' ? { title: 'Language', description: 'The language the bot speaks by default and in each conversation.', rendererOptions: { ...page.rendererOptions, mode: 'settings' } } : {}),
      ...(page.id === 'chat-archive' ? {renderer:'conversations',title:'Conversations',description:'Read and reply as one bot, and its WhatsApp settings for each chat.',rendererOptions:{...page.rendererOptions,sharedSettingsPath:'/settings/bot-profiles',conversationFilters:[{id:'all',label:'All'},{id:'personal',label:'Private'},{id:'community',label:'Communities'},{id:'standalone',label:'Standalone groups'},{id:'ignored',label:'Ignored'},{id:'left',label:'Left'},{id:'removed',label:'Kicked out'},{id:'unknown',label:'Unknown'}],conversationPanels:[{id:'chat',label:'Chat',targets:['personal','group','community']},{id:'whatsapp',label:'WhatsApp settings',targets:['personal','group','community']},{id:'scope',label:'Bot Profile',targets:['group','community']}]}} : {}),
      ...(page.id === 'plugin-catalog' ? { title: 'Plugins' } : {})
    } satisfies OperatorConsolePageDescriptor;
  });
  const archive=presented.find(page => page.id === 'chat-archive');
  if(archive) for (const page of presented) if(page.id === 'access-permissions') {
    page.renderer='conversations'; page.title='WhatsApp'; page.rendererOptions=archive.rendererOptions; page.refreshIntervalMs=archive.refreshIntervalMs;
  }
  if (archive) archive.routeAliases = [...(archive.routeAliases ?? []), { path: '/bot/people/groups' }];
  if(archive)presented.push({...archive,id:'archive-settings',title:'Archive settings',navLabel:'Archive policy',path:'/settings/archive',routeAliases:[],workspace:workspaces.settings,order:33,defaultPage:false,renderer:'chatArchive',rendererOptions:{...archive.rendererOptions,management:true,archiveView:'policy'}});
  if(archive)presented.push({...archive,id:'archive-management',title:'Archive management',navLabel:'Archive management',path:'/operations/archive',routeAliases:[],workspace:workspaces.operations,order:42.5,defaultPage:false,renderer:'chatArchive',rendererOptions:{...archive.rendererOptions,management:true,archiveView:'management'}});
  const access=presented.find(page => page.id === 'access-permissions');
  if(access)presented.push({...access,id:'access-administration',title:'Bot access administration',navLabel:'Bot access',path:'/settings/access',routeAliases:[],workspace:workspaces.settings,navHidden:false,defaultPage:false,renderer:'permissions',order:34});
  const overview=presented.find(page => page.id === 'operator-overview');
  if(overview)presented.push({...overview,id:'operator-activity',title:'Activity',description:'What changed in this console, and what the bot and its plugins did.',navLabel:'Activity',path:'/operations/activity',routeAliases:[],renderer:'activity',order:40.5,rendererOptions:{}});
  const language=presented.find(page => page.id === 'platform-language');
  if(language)presented.push({...language,id:'language-packs',title:'Language packs',description:'Generate, check and install translation packs for the bot.',navLabel:'Language packs',path:'/operations/language-packs',routeAliases:[],workspace:workspaces.operations,navHidden:false,defaultPage:false,order:42,rendererOptions:{...language.rendererOptions,mode:'tools'}});
  return {...module,pages:presented};
}
