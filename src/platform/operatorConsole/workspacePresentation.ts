import type { OperatorConsoleModuleManifest, OperatorConsoleNavGroup, OperatorConsolePageDescriptor } from './types';

const workspaces = {
  accounts: { id: 'accounts', label: 'Accounts', icon: 'people', order: 10 },
  whatsapp: { id: 'whatsapp', label: 'WhatsApp', icon: 'whatsapp', order: 20 },
  plugins: { id: 'plugins', label: 'Plugins', icon: 'extension', order: 30 },
  settings: { id: 'settings', label: 'Settings', icon: 'settings', order: 40 },
  operations: { id: 'operations', label: 'Operations', icon: 'activity', order: 50 }
} satisfies Record<string, OperatorConsoleNavGroup>;

const pages: Record<string, { workspace: keyof typeof workspaces; label: string; order: number; home?: boolean }> = {
  'whatsapp-accounts-providers': { workspace: 'accounts', label: 'Connections', order: 1 },
  'container-runtime': { workspace: 'accounts', label: 'Runtime', order: 2 },
  'whatsapp-web': { workspace: 'accounts', label: 'WhatsApp Web', order: 3 },
  'chat-archive': { workspace: 'whatsapp', label: 'Chats', order: 10, home: true },
  'access-permissions': { workspace: 'whatsapp', label: 'Contacts & bot access', order: 11 },
  groups: { workspace: 'whatsapp', label: 'Groups & communities', order: 12 },
  scopes: { workspace: 'whatsapp', label: 'Shared settings', order: 13 },
  'plugin-catalog': { workspace: 'plugins', label: 'Library & store', order: 20 },
  'group-control-traffic': { workspace: 'settings', label: 'Delivery', order: 30 },
  'platform-language': { workspace: 'settings', label: 'Language', order: 31 },
  'platform-messages': { workspace: 'settings', label: 'Bot replies', order: 32 },
  'operator-notifications': { workspace: 'operations', label: 'Attention', order: 40 },
  'operator-overview': { workspace: 'operations', label: 'Diagnostics', order: 41 }
};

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
      ...(page.id === 'operator-overview' ? { title: 'Diagnostics' } : {}),
      ...(['access-permissions','groups','scopes'].includes(page.id) ? { navHidden: true } : {}),
      ...(page.id === 'scopes' ? { title: 'Shared settings', description: 'Share plugin settings, access, language and archive policy across named scopes.' } : {}),
      ...(page.id === 'whatsapp-accounts-providers' ? { title: 'Accounts' } : {}),
      ...(page.id === 'chat-archive' ? {renderer:'conversations',title:'WhatsApp',description:'Conversations, WhatsApp settings and shared scope settings.',rendererOptions:{...page.rendererOptions,conversationFilters:[{id:'all',label:'All'},{id:'personal',label:'Private'},{id:'community',label:'Communities'},{id:'standalone',label:'Standalone groups'}],conversationPanels:[{id:'chat',label:'Chat',targets:['personal','group','community']},{id:'whatsapp',label:'WhatsApp settings',targets:['personal','group','community']},{id:'scope',label:'Scope settings',targets:['group','community']}]}} : {}),
      ...(page.id === 'plugin-catalog' ? { title: 'Plugins' } : {})
    } satisfies OperatorConsolePageDescriptor;
  });
  const archive=presented.find(page => page.id === 'chat-archive');
  if(archive) for (const page of presented) if(['access-permissions','groups','scopes'].includes(page.id)) {
    page.renderer='conversations'; page.title='WhatsApp'; page.rendererOptions=archive.rendererOptions; page.refreshIntervalMs=archive.refreshIntervalMs;
  }
  if(archive)presented.push({...archive,id:'archive-settings',title:'Archive settings',navLabel:'Archive policy',path:'/settings/archive',routeAliases:[],workspace:workspaces.settings,order:33,defaultPage:false,renderer:'chatArchive',rendererOptions:{...archive.rendererOptions,management:true}});
  const access=presented.find(page => page.id === 'access-permissions');
  if(access)presented.push({...access,id:'access-administration',title:'Bot access administration',navLabel:'Bot access',path:'/settings/access',routeAliases:[],workspace:workspaces.settings,navHidden:false,defaultPage:false,renderer:'permissions',order:34});
  const overview=presented.find(page => page.id === 'operator-overview');
  if(overview)presented.push({...overview,id:'operator-activity',title:'Activity',navLabel:'Activity',path:'/operations/activity',routeAliases:[],renderer:'workbench',order:40.5,rendererOptions:{sections:[{kind:'list',title:'Recent operator activity',valuePath:'recentActivity',preferredColumns:['action','actorLabel','targetLabel','createdAt']}]}});
  return {...module,pages:presented};
}
