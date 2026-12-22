import { NATIVE_CONTROL_IDS, TRAFFIC_CONTROL_GROUPS } from './trafficControlLayout';
import type { OperatorConsoleModuleManifest, OperatorConsoleNavGroup, OperatorConsolePageDescriptor } from './types';

const workspaces = {
  // USER 12-18: the default order. Operators rearrange it for themselves; their order is kept per account (workspaceOrder.ts).
  operations: { id: 'operations', label: 'Operations', icon: 'activity', order: 10 },
  whatsapp: { id: 'whatsapp', label: 'Management Units', icon: 'units', order: 20 },
  bots: { id: 'bots', label: 'Bots', icon: 'bot', order: 30 },
  nativeUi: { id: 'native-ui', label: 'WhatsApp Remote', icon: 'whatsapp', order: 50 },
  plugins: { id: 'plugins', label: 'Plugins', icon: 'plugins', order: 60 },
  accounts: { id: 'accounts', label: 'Accounts & Devices', mobileLabel: 'Accounts', icon: 'devices', order: 40 },
  ai: { id: 'ai', label: 'AI', icon: 'ai-routing', order: 70 }
} satisfies Record<string, OperatorConsoleNavGroup>;

const pages: Record<string, { workspace: keyof typeof workspaces; label: string; order: number; home?: boolean }> = {
  'whatsapp-accounts-providers': { workspace: 'accounts', label: 'Accounts', order: 1 },
  'container-runtime': { workspace: 'accounts', label: 'Runtime', order: 2 },
  'whatsapp-web': { workspace: 'nativeUi', label: 'WhatsApp Remote', order: 3, home: false },
  'crew-chats': { workspace: 'whatsapp', label: 'Chat details', order: 9 },
  'chat-archive': { workspace: 'whatsapp', label: 'Chats', order: 10 },
  units: { workspace: 'whatsapp', label: 'Communities & groups', order: 12 },
  'access-permissions': { workspace: 'whatsapp', label: 'People', order: 11 },
  groups: { workspace: 'whatsapp', label: 'Groups & communities', order: 12 },
  'plugin-catalog': { workspace: 'plugins', label: 'Store', order: 20 },
  'installed-plugins': { workspace: 'plugins', label: 'Installed', order: 30 },
  'group-control-traffic': { workspace: 'accounts', label: 'Pacing', order: 43 },
  'ai-routing': { workspace: 'ai', label: 'AI', order: 31.5 },
  'platform-language': { workspace: 'accounts', label: 'Language', order: 31 },
  'platform-messages': { workspace: 'accounts', label: 'Bot defaults', order: 32 },
  scopes: { workspace: 'whatsapp', label: 'Manage', order: 24 },
  crews: { workspace: 'bots', label: 'Roster', order: 1 },
  'operator-history': { workspace: 'operations', label: 'History', order: 41 },
  'operator-notifications': { workspace: 'operations', label: 'Attention', order: 40, home: true },
  'primary-device': { workspace: 'accounts', label: 'Device Pool', order: 41.5 },
  dovecote: { workspace: 'accounts', label: 'Numbers', order: 41.6 }
};

/** Runtime is a tab of each account; its old page redirects there. */
const ACCOUNT_TAB_ALIASES = [
  { path: '/runtime/services', search: '?tab=linked' }
];

/** Owning backend metadata controls both primary and local navigation. */
export function workspacePresentation(module: OperatorConsoleModuleManifest): OperatorConsoleModuleManifest {
  const presented: OperatorConsolePageDescriptor[] = module.pages.map(page => {
    const presentation = pages[page.id];
    if (!presentation) return module.id.startsWith('plugin:')
      ? { ...page, workspace: workspaces.whatsapp, navHidden: true, navParentId: 'scopes', contextPicker: 'unit' as const } : page;
    const { navGroup: _group, navSection: _section, navParentId: _parent, ...rest } = page;
    return { ...rest, workspace: workspaces[presentation.workspace], navLabel: presentation.label,
      order: presentation.order, defaultPage: presentation.home ?? false,
      ...(page.id === 'operator-notifications' ? { title: 'Attention', description: 'Unresolved problems and the next action for each, with the health of the bots, their connections, the database and plugins.' } : {}),
      ...(page.id === 'group-control-traffic' ? { title: 'Pacing', path: '/accounts/pacing', navHidden: false,
        runtimeContext: 'hidden' as const, routeAliases: [...(page.routeAliases ?? []), { path: page.path }, { path: '/platform/pacing' }],
        controlFilter: { ids: TRAFFIC_CONTROL_GROUPS.flatMap(group => group.ids) },
        rendererOptions: { ...page.rendererOptions, preferenceRows: true },
        description: 'One policy for all bots. Each account keeps its own counters and cooldowns.' } : {}),
      ...(['crew-chats', 'units', 'access-permissions', 'scopes', 'groups'].includes(page.id) ? { contextPicker: 'unit' as const } : {}),
      ...(page.id === 'crews' ? { title: 'Bots', description: 'Crew membership, availability and profile coverage.' } : {}),
      ...(page.id === 'dovecote' ? { title: 'Numbers' } : {}),
      ...(page.id === 'dovecote' && page.navHidden ? { navParentId: 'whatsapp-accounts-providers' } : {}),
      ...(['crew-chats','units','access-permissions','groups','container-runtime'].includes(page.id) ? { navHidden: true } : {}),
      // USER 12-11: WhatsApp Remote is its own workspace, with both viewers (Primary and Web) and the bubble's way back.
      ...(page.id === 'whatsapp-web' ? { path: '/native-ui', routeAliases: [...(page.routeAliases ?? []), { path: page.path }], navHidden: false,
        contextPicker: 'account' as const, title: 'WhatsApp Remote',
        description: 'The account\'s own WhatsApp screens: Primary, the primary device\'s screen, and Web, WhatsApp Web. Messages sent here skip the bot.' } : {}),
      ...(page.id === 'scopes' ? { title: 'Manage', navLabel: 'Manage', runtimeContext: 'hidden' as const, path: '/units/manage', routeAliases: [
        { path: '/bots/units' }, { path: '/operations/work', search: '?tab=work' },{ path: '/settings/bot-profiles' }, ...(page.routeAliases ?? []), { path: page.path }, { path: '/settings/shared-settings' },
        // A profile's replies are a tab of its editor; their old pages open it there.
        { path: '/bots/profile-replies', search: '?scopeTab=replies' }, { path: '/runtime/messages', search: '?scopeTab=replies' }], description: 'Manage responsibility, profiles, coverage and contact policies.' } : {}),
      ...(page.id === 'whatsapp-accounts-providers' ? { title: 'Accounts & Devices', navLabel: 'Accounts',
        description: 'WhatsApp numbers, their primary devices and linked devices.', navHidden: false, runtimeContext: 'hidden',
        accountNavigation: { label: 'Accounts', connectLabel: 'Connect account', settingsLabel: 'Account details', icon: 'qr-code', tabs: [
          { id: 'telephony', label: 'Telephony', icon: 'whatsapp' },
          { id: 'primary', label: 'Primary device', icon: 'runtime' },
          { id: 'linked', label: 'Linked devices', icon: 'whatsapp-qr' }
        ] }, routeAliases: [...(page.routeAliases ?? []), ...ACCOUNT_TAB_ALIASES] } : {}),
      // The inbox and management editor share the same selection.
      ...(page.id === 'chat-archive' ? { path: '/units', runtimeContext: 'hidden' as const, routeAliases: [{ path: '/chats' }, ...(page.routeAliases ?? []), { path: page.path }], renderer: 'conversations',
        title: 'Chats', description: 'Conversations and people in this management unit. Read, reply and see who serves each chat.', contextPicker: 'unit' as const,
        rendererOptions: { ...page.rendererOptions, sharedSettingsPath: '/settings/bot-profiles', rosterPath: '/bot/crews',
          conversationFilters: [{ id: 'all', label: 'All' }, { id: 'people', label: 'People' }, { id: 'community', label: 'Communities' }, { id: 'standalone', label: 'Groups' }, { id: 'unread', label: 'Unread' }, { id: 'favourites', label: 'Favorites' }],
          conversationPanels: [{ id: 'chat', label: 'Chat', targets: ['personal', 'group', 'community'] }, { id: 'settings', label: 'Settings', targets: ['personal', 'group', 'community'] }] } } : {}),
    } satisfies OperatorConsolePageDescriptor;
  });
  const archive=presented.find(page => page.id === 'chat-archive');
  for (const page of presented) if(page.id === 'access-permissions') {
    page.renderer='crewChats'; page.title='People'; page.description='Contacts and private conversations in the selected management unit.'; page.rendererOptions={directory:'people'};
  }
  if (archive) archive.routeAliases = [...(archive.routeAliases ?? []), { path: '/bot/people/groups' }, { path: '/operations/archive' }];
  const pacing = presented.find(page => page.id === 'group-control-traffic');
  if (pacing) presented.push({ ...pacing, id: 'message-formats', title: 'Message Formats', navLabel: 'Message Formats',
    order: 44, path: '/accounts/message-formats', routeAliases: [{ path: '/platform/message-formats' }], controlFilter: { ids: NATIVE_CONTROL_IDS },
    rendererOptions: { preferenceRows: true, mobileNavLabel: 'Formats' }, description: 'Choose which native WhatsApp formats all bots may send. Other messages use polls or text.' });
  const installed = presented.find(page => page.id === 'installed-plugins');
  if (installed) {
    installed.title = 'Installed';
    installed.routeAliases = [...(installed.routeAliases ?? []), { path: '/platform/plugins' }];
  }
  const ai = presented.find(page => page.id === 'ai-routing');
  if (ai) {
    ai.title = 'AI';
    ai.routeAliases = [...(ai.routeAliases ?? []), { path: '/installation/general' }, { path: '/settings/ai-routing' }];
  }
  const language = presented.find(page => page.id === 'platform-language');
  if (language && archive) archive.routeAliases = [...(archive.routeAliases ?? []),
    ...[language.path, '/operations/language-packs', '/accounts/language-packs', '/installation/language-packs']
      .map(path => ({ path, search: '?scopeTab=language' }))];
  return { ...module, pages: presented.filter(page => !['platform-language', 'platform-messages'].includes(page.id)).map(page => ({
    ...page, pageContext: page.contextPicker === 'account' ? 'bot' as const : page.contextPicker ?? 'general' as const
  })) };
}
