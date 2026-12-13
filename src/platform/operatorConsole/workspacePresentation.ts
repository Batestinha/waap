import type { OperatorConsoleModuleManifest, OperatorConsoleNavGroup, OperatorConsolePageDescriptor } from './types';

const workspaces = {
  whatsapp: { id: 'whatsapp', label: 'Chats', icon: 'whatsapp', order: 10 },
  bots: { id: 'bots', label: 'Bots', icon: 'bot', order: 20 },
  plugins: { id: 'plugins', label: 'WABS', icon: 'extension', order: 30 },
  accounts: { id: 'accounts', label: 'Accounts & Devices', icon: 'devices', order: 40 },
  nativeUi: { id: 'native-ui', label: 'Native UI', icon: 'whatsapp-qr', order: 50 },
  platform: { id: 'installation', label: 'Platform', icon: 'settings', order: 60 },
  operations: { id: 'operations', label: 'Operations', icon: 'activity', order: 70 }
} satisfies Record<string, OperatorConsoleNavGroup>;

const pages: Record<string, { workspace: keyof typeof workspaces; label: string; order: number; home?: boolean }> = {
  'whatsapp-accounts-providers': { workspace: 'accounts', label: 'Accounts', order: 1 },
  'container-runtime': { workspace: 'accounts', label: 'Runtime', order: 2 },
  'whatsapp-web': { workspace: 'nativeUi', label: 'Native UI', order: 3, home: false },
  'crew-chats': { workspace: 'whatsapp', label: 'Chat details', order: 9 },
  'chat-archive': { workspace: 'whatsapp', label: 'Chats', order: 10, home: true },
  units: { workspace: 'whatsapp', label: 'Communities & groups', order: 12 },
  'access-permissions': { workspace: 'whatsapp', label: 'People', order: 11 },
  groups: { workspace: 'whatsapp', label: 'Groups & communities', order: 12 },
  'plugin-catalog': { workspace: 'plugins', label: 'WABS', order: 20 },
  'installed-plugins': { workspace: 'platform', label: 'Plugins', order: 30 },
  'group-control-traffic': { workspace: 'accounts', label: 'Delivery', order: 30 },
  'ai-routing': { workspace: 'platform', label: 'AI Routing', order: 31.5 },
  'platform-language': { workspace: 'accounts', label: 'Language', order: 31 },
  'platform-messages': { workspace: 'accounts', label: 'Bot defaults', order: 32 },
  scopes: { workspace: 'bots', label: 'Bot Profiles', order: 24 },
  crews: { workspace: 'bots', label: 'Roster', order: 1 },
  'operator-statistics': { workspace: 'operations', label: 'Statistics', order: 43 },
  'operator-notifications': { workspace: 'operations', label: 'Attention', order: 40 },
  'operator-overview': { workspace: 'operations', label: 'Diagnostics', order: 41 },
  'primary-device': { workspace: 'accounts', label: 'Device pool', order: 41.5 },
  dovecote: { workspace: 'accounts', label: 'Number inventory', order: 41.6 }
};

/** Runtime is a tab of each account; its old page redirects there. */
const ACCOUNT_TAB_ALIASES = [
  { path: '/runtime/services', search: '?tab=linked' }
];

/** Owning backend metadata controls both primary and local navigation. */
export function workspacePresentation(module: OperatorConsoleModuleManifest): OperatorConsoleModuleManifest {
  const presented = module.pages.map(page => {
    const presentation = pages[page.id];
    if (!presentation) return module.id.startsWith('plugin:')
      ? { ...page, workspace: workspaces.bots, navHidden: true, navParentId: 'scopes', ...(page.renderer === 'pluginTool' ? {} : { contextPicker: 'account' as const }) } : page;
    const { navGroup: _group, navSection: _section, navParentId: _parent, ...rest } = page;
    return { ...rest, workspace: workspaces[presentation.workspace], navLabel: presentation.label,
      order: presentation.order, defaultPage: presentation.home ?? false,
      ...(page.id === 'operator-notifications' ? { title: 'Attention', description: 'Unresolved problems and the next action for each affected account, chat or plugin.' } : {}),
      ...(page.id === 'operator-overview' ? { title: 'Diagnostics', description: 'Health of the bots, their WhatsApp connections, the database and plugins.' } : {}),
      ...(page.id === 'group-control-traffic' ? { title: 'Sender delivery', navLabel: 'Delivery', navHidden: true,
        rendererOptions: { ...page.rendererOptions, accountSetting: true }, description: 'Read receipts, pacing and delivery budgets for this account.' } : {}),
      ...(page.id === 'platform-messages' ? { title: 'Fallback replies', navLabel: 'Fallback replies', navHidden: true,
        rendererOptions: { ...page.rendererOptions, accountSetting: true }, description: 'Core replies and notices for this sender.' } : {}),
      ...(['crew-chats', 'units', 'access-permissions'].includes(page.id) ? { contextPicker: 'crew' as const } : {}),
      ...(['group-control-traffic', 'platform-messages', 'platform-language'].includes(page.id) ? { contextPicker: 'account' as const } : {}),
      ...(page.id === 'crews' ? { title: 'Bots', description: 'Crew membership, availability and profile coverage.' } : {}),
      ...(['crew-chats','units','access-permissions','groups','container-runtime'].includes(page.id) ? { navHidden: true } : {}),
      // USER 12-11: Native UI is its own workspace, with both viewers (Primary and Linked device) and the bubble's way back.
      ...(page.id === 'whatsapp-web' ? { path: '/native-ui', routeAliases: [...(page.routeAliases ?? []), { path: page.path }], navHidden: false,
        contextPicker: 'account' as const, title: 'Native UI',
        description: 'The account\'s own WhatsApp screens: Primary, the primary device\'s screen, and Linked device, WhatsApp Web. Messages sent here skip the bot.' } : {}),
      ...(page.id === 'scopes' ? { title: 'Bot Profiles', path: '/settings/bot-profiles', routeAliases: [...(page.routeAliases ?? []), { path: page.path }, { path: '/settings/shared-settings' }], description: 'The settings a bot uses in its chats: plugins, language, timezone, archive policy and AI.' } : {}),
      ...(page.id === 'whatsapp-accounts-providers' ? { title: 'Accounts & Devices', navLabel: 'Accounts',
        description: 'WhatsApp numbers, their primary devices and linked devices.', navHidden: false, runtimeContext: 'hidden',
        accountNavigation: { label: 'Accounts', connectLabel: 'Connect account', settingsLabel: 'Account details', icon: 'qr-code', tabs: [
          { id: 'telephony', label: 'Telephony', icon: 'whatsapp' },
          { id: 'primary', label: 'Primary device', icon: 'runtime' },
          { id: 'linked', label: 'Linked devices', icon: 'whatsapp-qr' }
        ] }, routeAliases: [...(page.routeAliases ?? []), ...ACCOUNT_TAB_ALIASES] } : {}),
      ...(page.id === 'platform-language' ? { title: 'Fallback language', navLabel: 'Fallback language', navHidden: true,
        description: 'The language this account uses when a conversation has no preference.', rendererOptions: { ...page.rendererOptions, mode: 'settings', accountSetting: true } } : {}),
      // USER 12-11: Chats is one crew-wide composer. People and Communities & groups live in its list and its Settings.
      ...(page.id === 'chat-archive' ? { path: '/chats', routeAliases: [...(page.routeAliases ?? []), { path: page.path }], renderer: 'conversations',
        title: 'Chats', description: 'Every chat and person of the selected crew. Read, reply and see who serves each chat.', contextPicker: 'crew' as const,
        rendererOptions: { ...page.rendererOptions, sharedSettingsPath: '/settings/bot-profiles', rosterPath: '/bot/crews',
          conversationFilters: [{ id: 'all', label: 'All' }, { id: 'people', label: 'People' }, { id: 'community', label: 'Communities' }, { id: 'standalone', label: 'Groups' }],
          conversationPanels: [{ id: 'chat', label: 'Chat', targets: ['personal', 'group', 'community'] }, { id: 'settings', label: 'Settings', targets: ['personal', 'group', 'community'] }] } } : {}),
    } satisfies OperatorConsolePageDescriptor;
  });
  const archive=presented.find(page => page.id === 'chat-archive');
  for (const page of presented) if(page.id === 'access-permissions') {
    page.renderer='crewChats'; page.title='People'; page.description='Contacts and private conversations across the selected crew.'; page.rendererOptions={directory:'people'};
  }
  if (archive) archive.routeAliases = [...(archive.routeAliases ?? []), { path: '/bot/people/groups' }];
  if(archive)presented.push({...archive,id:'archive-settings',title:'Archive settings',navLabel:'Archive policy',path:'/settings/archive',routeAliases:[],workspace:workspaces.accounts,navHidden:true,contextPicker:'account',order:33,defaultPage:false,renderer:'chatArchive',rendererOptions:{...archive.rendererOptions,accountSetting:true,management:true,archiveView:'policy'}});
  if(archive)presented.push({...archive,id:'archive-management',title:'Archive management',navLabel:'Archive management',path:'/operations/archive',routeAliases:[],workspace:workspaces.operations,contextPicker:'account',order:42.5,defaultPage:false,renderer:'chatArchive',rendererOptions:{...archive.rendererOptions,management:true,archiveView:'management'}});
  const access=presented.find(page => page.id === 'access-permissions');
  if (access) {
    presented.push({ ...access, id: 'access-administration', title: 'Account administrators', navLabel: 'Administrators and access',
      description: 'Subowners of this account and its permission for plugins to suspend access.', path: '/settings/access', routeAliases: [],
      workspace: workspaces.accounts, contextPicker: 'account', navHidden: true, defaultPage: false, renderer: 'permissions',
      rendererOptions: { accountSetting: true }, order: 34 });
    presented.push({ ...access, id: 'person-access', title: 'Person access', navLabel: 'Person access',
      description: 'Rights and restrictions for the selected person on this account.', path: '/chats/person-access', routeAliases: [],
      contextPicker: 'account', navHidden: true, defaultPage: false, renderer: 'permissions', rendererOptions: { personAccess: true } });
  }
  const replies = presented.find(page => page.id === 'platform-messages');
  if (replies) presented.push({ ...replies, id: 'profile-replies', title: 'Profile replies', navLabel: 'Replies',
    description: 'Core replies and notices for this Bot Profile.', path: '/bots/profile-replies', routeAliases: [], workspace: workspaces.bots,
    rendererOptions: { ...replies.rendererOptions, accountSetting: false, profileOnly: true, allowAccountDefault: false } });
  const overview=presented.find(page => page.id === 'operator-overview');
  if(overview)presented.push({...overview,id:'operator-activity',title:'Activity',description:'What changed in this console, and what the bot and its plugins did.',navLabel:'Activity',path:'/operations/activity',routeAliases:[],renderer:'activity',order:40.5,rendererOptions:{}});
  if (overview) presented.push({ ...overview, id: 'work-queues', title: 'Work queues', navLabel: 'Work queues', description: 'Pending work reported by enabled plugins.',
    path: '/operations/work', routeAliases: [], renderer: 'workQueues', contextPicker: 'account', rendererOptions: {}, order: 40.25 });
  const language=presented.find(page => page.id === 'platform-language');
  if (language) presented.push({ ...language, id: 'language-packs', title: 'Language packs', navLabel: 'Language packs',
    description: 'Generate and validate packs. Select the account for installation or rollout.', path: '/installation/language-packs',
    routeAliases: [{ path: '/operations/language-packs' }, { path: '/accounts/language-packs' }], workspace: workspaces.platform,
    contextPicker: 'account', navHidden: false, defaultPage: false, order: 42, rendererOptions: { mode: 'tools' } });
  const ai = presented.find(page => page.id === 'ai-routing');
  if (ai) ai.routeAliases = [...(ai.routeAliases ?? []), { path: '/installation/general' }];
  return {...module,pages:presented};
}
