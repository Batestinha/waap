import { previewOperatorMessage, type OperatorPendingMessage } from '../../src/platform/operatorConsole/operatorPendingMessage';
// Offline screenshots of the Chats composer (USER 12-11). Sample data only (invented names); no server, no WhatsApp.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppearanceProvider, Application } from '@topomare/ui';
import { OperatorEditActivityProvider } from '../../src/platform/operatorConsole/client/src/app/editActivity';
import { WhatsAppWebOverlayProvider } from '../../src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { AccountContextProvider } from '../../src/platform/operatorConsole/client/src/app/AccountContext';
import { OperatorLayout } from '../../src/platform/operatorConsole/client/src/layout/OperatorLayout';
import { ChatNotificationOwner } from '../../src/platform/operatorConsole/client/src/pages/notifications/chatNotifications';
import { PageRouter } from '../../src/platform/operatorConsole/client/src/app/routes';
import { workspacePresentation } from '../../src/platform/operatorConsole/workspacePresentation';
import { NOTIFICATION_CATEGORIES } from '../../src/platform/operatorConsole/notificationPolicy';
import { filterInbox, pageInbox, sortInbox, type CrewInbox, type InboxChat, type InboxItem, type InboxOrganization } from '../../src/platform/operatorConsole/crewInboxContract';
import type { ChatServing } from '../../src/platform/operatorConsole/chatServingContract';
import type { Directory } from '../../src/platform/operatorConsole/client/src/pages/runtime/botLibrary';
import type { OperatorConsoleOverviewState } from '../../src/platform/operatorConsole/types';
import type { WhatsAppWebStatus } from '../../src/platform/operatorConsole/client/src/types';

const params = new URLSearchParams(location.search);
const livePreview = params.get('live');
const pendingScenario = params.get('pending');
const headerPhase = params.get('headerPhase');
const businessLabels = {
  mara: [{ id: '1', name: 'Paid', color: 2 }, { id: '2', name: 'New customer', color: 1 }, { id: '3', name: 'Follow up', color: 13 }]
};
let fixtureLabels = ['1', '3'];
const headerRequests: Array<{ kind: string; labelIds?: string[] }> = [];
const searchRequests: Array<{ query: string; chatId: string | null; cursor: string | null }> = [];
const searchAborts: string[] = [];
Object.assign(window, { fixtureHeaderRequests: headerRequests, fixtureSearchRequests: searchRequests, fixtureSearchAborts: searchAborts });
const anaId = '351910000412@s.whatsapp.net';
// The same person's other WhatsApp id, as stored messages carry it.
const anaAlias = '90000000000412@lid';
const neighbourId = 'neigh@g.us';
const liveMarker = '2026-12-11T11:54:00.000Z';
const draftChatId = '351910000158@s.whatsapp.net';
const storedDraft = { updatedAt: Date.now() - 15000,
  draft: { text: 'Can you bring a water bottle?', mentions: [], mentionAll: false, reply: null } };

const raw = [
  { id: 'chat-archive', path: '/whatsapp/archive', title: 'Conversations', navLabel: 'Conversations', renderer: 'chatArchive', runtimeContext: 'single-required' },
  { id: 'crew-chats', path: '/crew/chats', title: 'Chats', navLabel: 'Chats', renderer: 'crewChats', runtimeContext: 'single-required' },
  { id: 'units', path: '/crew/communities', title: 'Communities & groups', navLabel: 'Communities & groups', renderer: 'units', runtimeContext: 'single-required' },
  { id: 'access-permissions', path: '/bot/access', title: 'People', navLabel: 'People', renderer: 'permissions', runtimeContext: 'single-required' },
  { id: 'scopes', path: '/bot/scopes', title: 'Bot Profiles', navLabel: 'Bot Profiles', renderer: 'scopes', runtimeContext: 'single-required' },
  { id: 'crews', path: '/bot/crews', title: 'Bot crews', navLabel: 'Bot crews', renderer: 'crews', runtimeContext: 'hidden' },
  { id: 'platform-language', path: '/platform/language', title: 'Language', navLabel: 'Language', renderer: 'language', runtimeContext: 'single-required' },
  { id: 'whatsapp-accounts-providers', path: '/platform/whatsapp-accounts-providers', title: 'Account settings', navLabel: 'Account settings', navHidden: true,
    accountNavigation: { label: 'Accounts', connectLabel: 'Connect account' }, apiPath: '/api/v1/accounts', runtimeContext: 'hidden', renderer: 'whatsAppAccountsProviders' },
  { id: 'whatsapp-web', path: '/platform/whatsapp-web', title: 'WhatsApp Remote', navLabel: 'WhatsApp Remote', renderer: 'whatsAppWeb', runtimeContext: 'single-required' },
  ...(livePreview === 'preferences' ? [{
    id: 'operator-notifications', path: '/operator-console/notifications', title: 'Attention', navLabel: 'Attention',
    renderer: 'notifications', runtimeContext: 'hidden', apiPath: '/api/v1/operator-console/notifications',
    rendererOptions: { preferencesApiPath: '/api/v1/operator-console/notifications/preferences', summaryApiPath: '/api/v1/operator-console/notifications/summary' }
  }] : [])
].map((page, order) => ({ order, description: '', ...page }));
const pages: any = workspacePresentation({ id: 'fixture', pages: raw } as any).pages;
const manifest: any = { product: { name: 'WABP', version: 'fixture' }, modules: [{ id: 'fixture', pages, actions: [] }], navigation: {} };
const BIG = [['ria', 'Ria'], ['tome', 'Tomé'], ['vera', 'Vera'], ['luis', 'Luís'], ['nuno', 'Nuno'], ['iris', 'Íris']] as const;
const bots = [
  { runtimeBindingId: 'mara', label: 'Mara', whatsAppSessionId: 'mara', whatsAppAccountId: 'mara', whatsAppAccountDisplayName: 'Mara', running: true, whatsAppSessionState: pendingScenario === 'restarting' ? 'STARTING' : 'READY', crew: { role: 'employer', crewId: 'crew-1', employerBindingId: 'mara' } },
  { runtimeBindingId: 'gil', label: 'Gil', whatsAppSessionId: 'gil', whatsAppAccountId: 'account-gil', whatsAppAccountDisplayName: 'Gil', running: true, crew: { role: 'worker', crewId: 'crew-1', employerBindingId: 'mara' } },
  { runtimeBindingId: 'desk', label: 'Helpdesk', whatsAppSessionId: 'desk', whatsAppAccountId: 'desk', whatsAppAccountDisplayName: 'Helpdesk', running: false },
  ...BIG.filter(() => !new URLSearchParams(location.search).has('smallRoster')).map(([id, name], index) => ({ runtimeBindingId: id, label: name, whatsAppSessionId: id, whatsAppAccountId: id, whatsAppAccountDisplayName: name, running: index !== 4,
    crew: { role: index ? 'worker' : 'employer', crewId: 'crew-2', employerBindingId: 'ria' } }))
];

// ---- sample inbox ----
const both = (acts = true, extra: Record<string, unknown> = {}) => [{ bindingId: 'mara', present: true, acts }, { bindingId: 'gil', present: true, acts, ...extra }];
const at = (h: number) => new Date(Date.UTC(2026, 11, 11, 12) - h * 3600_000).toISOString();
const msg = (h: number, authorName: string, text: string) => ({ sentAt: at(h), authorName, text, type: 'text' });
const group = (id: string, title: string, extra: Partial<InboxChat> = {}): InboxChat => ({ id, kind: 'group', title, lastMessageAt: null, messageCount: 0,
  bots: both(), fixture: false, former: false, dismantled: false, ignored: false, defaultSender: 'mara', ...extra });
const person = (id: string, title: string, extra: Partial<InboxChat> = {}): InboxChat => ({ id: id + '@s.whatsapp.net', kind: 'personal', title, phone: '+' + id,
  lastMessageAt: null, messageCount: 0, bots: [{ bindingId: 'mara', present: false, acts: true }, { bindingId: 'gil', present: false, acts: true }],
  fixture: false, former: false, dismantled: false, ignored: false, defaultSender: 'mara', ...extra });
const withMsgs = (h: number, count: number, author: string, text: string) => ({ lastMessageAt: at(h), messageCount: count, lastMessage: msg(h, author, text) });
const walking = { type: 'community' as const, community: {
  unitId: 'u-walk',
  root: group('walk-root@g.us', 'Walking club', { kind: 'community', role: 'root', members: 214, unitId: 'u-walk' }),
  children: [
    group('walk-news@g.us', 'Walking club', { section: { id: 'main', label: 'Main groups', order: 0 }, role: 'announcement', members: 214, parentId: 'walk-root@g.us', ...withMsgs(30, 120, 'Mara', 'Saturday: meet at 9:00 at the station') }),
    group('walk-sat@g.us', 'Saturday walks', { section: { id: 'walk', label: 'Walks', order: 1 }, role: 'linked', members: 88, parentId: 'walk-root@g.us', ...withMsgs(0.4, 2771, 'Rita Alves', 'Can someone bring the map?') }),
    group('walk-sun@g.us', 'Sunday hikes', { section: { id: 'walk', label: 'Walks', order: 1 }, role: 'linked', members: 61, parentId: 'walk-root@g.us', ...withMsgs(5, 640, 'Tomás', 'Photos from today 📷') }),
    group('walk-trail@g.us', 'Trail runners', { section: { id: 'other', label: 'Other groups', order: 2 }, role: 'linked', members: 27, parentId: 'walk-root@g.us', bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: true, acts: false }], ...withMsgs(26, 210, 'Gil', 'Route for Thursday is up') }),
    group('walk-cars@g.us', 'Car sharing', { section: { id: 'other', label: 'Other groups', order: 2 }, role: 'adopted', members: 35, parentId: 'walk-root@g.us', bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: false, acts: false }], ...withMsgs(72, 98, 'Paula', 'Two seats from Sintra') })
  ],
  former: [
    { label: 'Former groups', chats: [group('walk-w25@g.us', 'Winter walks 2025', { former: true, dismantled: true, departure: 'dismantled', bots: [{ bindingId: 'mara', present: false, acts: false, departure: 'dismantled' }, { bindingId: 'gil', present: false, acts: false, departure: 'left' }], ...withMsgs(900, 1203, 'Mara', 'This group closes today. Thank you all!') }),
      group('walk-photo@g.us', 'Photo corner', { former: true, departure: 'left', bots: [{ bindingId: 'mara', present: false, acts: false, departure: 'left' }, { bindingId: 'gil', present: false, acts: false, departure: 'left' }], ...withMsgs(400, 77, 'Rui', 'Moving to the main group') })] }
  ] } };
const test = { type: 'community' as const, community: {
  unitId: 'u-test',
  root: group('test-root@g.us', 'Test community B', { kind: 'community', role: 'root', members: 4, fixture: true, unitId: 'u-test' }),
  children: [group('test-a@g.us', 'Test group A', { members: 4, fixture: true, role: 'linked', parentId: 'test-root@g.us', ...withMsgs(50, 12, 'Gil', 'Probe 12') })],
  former: [] } };
const items: InboxItem[] = [
  walking, test,
  { type: 'chat', chat: group('neigh@g.us', 'Neighbours', { members: 19, bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: false, acts: false }], ...withMsgs(2, 165, 'Bernardo', 'Lift works again') }) },
  { type: 'chat', chat: group('climb@g.us', 'Climbing partners', { members: 42, former: true, departure: 'left', bots: [{ bindingId: 'mara', present: false, acts: false, departure: 'left' }, { bindingId: 'gil', present: false, acts: false }], ...withMsgs(300, 512, 'Ana', 'See you at the crag') }) },
  { type: 'chat', chat: person('351910000412', 'Ana Ribeiro', { aliases: [anaAlias], bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: true, acts: true }], ...withMsgs(1, 44, 'Ana Ribeiro', 'Thanks! See you Saturday') }) },
  { type: 'chat', chat: person('351910000733', 'Rui Costa', { bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: false, acts: true }], ...withMsgs(8, 7, 'Mara', 'Your place on Sunday is confirmed') }) },
  { type: 'chat', chat: person('351910000158', 'Eva Lopes') },
  { type: 'chat', chat: person('351910000901', 'Bruno Matos') },
  { type: 'chat', chat: person('351910000222', 'Carla Dias', { defaultSender: 'gil', bots: [{ bindingId: 'mara', present: false, acts: true }, { bindingId: 'gil', present: true, acts: true }], ...withMsgs(20, 3, 'Gil', 'Here is the link to the form') }) },
  { type: 'chat', chat: person('351910000310', 'Duarte Silva') },
  { type: 'chat', chat: person('351910000555', 'Inês Rocha') }
];
const longNames = new URLSearchParams(location.search).has('longNames');
const inboxBots = [{ bindingId: 'mara', name: longNames ? 'Magnélson' : 'Mara', standing: 'employer' as const }, { bindingId: 'gil', name: longNames ? 'Giz.ela' : 'Gil', standing: 'worker' as const }];
const allChats = items.flatMap(item => item.type === 'chat' ? [item.chat] : [item.community.root, ...item.community.children, ...item.community.former.flatMap(g => g.chats)]);
const liveOrganization: InboxOrganization = {
  favouritesAvailable: true, listsAvailable: true,
  lists: [
    { key: 'mara:walks', name: 'Weekend walks', bindingId: 'mara' },
    { key: 'gil:climb', name: 'Climbing members', bindingId: 'gil' }
  ]
};
function livePerson(id: string, title: string, hours: number, extra: Partial<InboxChat> = {}): InboxChat {
  return person(id, title, { actionBindingId: 'mara', favourite: false, ...withMsgs(hours, 5, title, 'See you this weekend'), ...extra });
}
const liveChats: InboxChat[] = [
  livePerson('351910000412', 'Ana Ribeiro', 1, {
    pinned: true, unreadCount: 2, favourite: true, ...(headerPhase ? { blocked: headerPhase === 'unblock' } : {}), listKeys: ['mara:walks'],
    lastMessage: msg(1, 'Ana Ribeiro', 'See you Saturday!')
  }),
  livePerson('351910000733', 'Rui Costa', 0.02, {
    unreadCount: null, ...(headerPhase ? { blocked: true } : {}), mutedUntil: '2099-01-01T00:00:00Z',
    lastMessage: { ...msg(0.02, 'Mara', 'Your place is confirmed.'), delivery: 'delivered' }
  }),
  livePerson('351910000158', 'Eva Lopes', 0.03, { unreadCount: 0,
    drafts: [{ runtimeBindingId: 'mara', chatId: draftChatId, text: storedDraft.draft.text, updatedAt: storedDraft.updatedAt }] }),
  livePerson('351910000222', 'Carla Dias', 0.04, {
    unreadCount: 0, favourite: true, listKeys: ['gil:climb'],
    lastMessage: { ...msg(0.04, 'Mara', 'Here is the route.'), delivery: 'sent' }
  }),
  group(neighbourId, 'Neighbours', {
    actionBindingId: 'mara', members: 19, unreadCount: 3, mentioned: true, favourite: false,
    ...withMsgs(0.05, 165, 'Bernardo', 'The lift works again')
  }),
  livePerson('351910000310', 'Duarte Silva', 0.06, {
    unreadCount: 100, messageCount: 105, lastMessage: msg(0.06, 'Duarte Silva', 'Thanks for organising the walk.')
  }),
  livePerson('351910000901', 'Bruno Matos', 0.07, {
    unreadCount: 0, lastMessage: { ...msg(0.07, 'Mara', 'I’ve added you to the list.'), delivery: 'read' }
  }),
  livePerson('351910000555', 'Inês Rocha', 0.08, { archived: true, unreadCount: 0 })
];
const liveItems = liveChats.map(chat => ({ type: 'chat' as const, chat }));

function inbox(body: any): CrewInbox {
  if (livePreview) {
    const filtered = sortInbox(filterInbox(liveItems, body), body.sort ?? 'recent');
    const page = pageInbox(filtered, body);
    const chat = liveChats.find(candidate => candidate.id === body.chatId);
    return {
      crewId: 'crew-1', bots: inboxBots, organization: headerPhase ? { ...liveOrganization, businessLabels } : liveOrganization,
      items: page.items, total: filtered.length, nextCursor: page.nextCursor,
      counts: { people: 7, communities: 0, groups: 1, fixtures: 0, former: 0 },
      ...(chat ? { focus: { chat } } : {})
    };
  }

  if (body.crewId === 'desk') return { crewId: 'desk', bots: [{ bindingId: 'desk', name: 'Helpdesk', standing: 'solo' }], items: [], total: 0, nextCursor: null, counts: { people: 0, communities: 0, groups: 0, fixtures: 0, former: 0 } };
  if (body.crewId === 'crew-2') {
    const crew2 = sortInbox(filterInbox(items.filter(item => item.type === 'chat'), body), body.sort ?? 'recent');
    return { crewId: 'crew-2', bots: BIG.map(([bindingId, name], index) => ({ bindingId, name, standing: index ? 'worker' as const : 'employer' as const })),
      items: crew2, total: crew2.length, nextCursor: null, counts: { people: 7, communities: 0, groups: 2, fixtures: 0, former: 1 } };
  }
  if (headerPhase) {
    Object.assign(walking.community.children[1]!, {
      archived: false, pinned: false, unreadCount: 0, actionBindingId: 'mara',
      businessLabelIds: { mara: fixtureLabels }
    });
  }
  const filtered = sortInbox(filterInbox(items, body), body.sort ?? 'recent');
  const paged = pageInbox(filtered, body);
  const focusChat = body.chatId ? allChats.find(c => c.id === body.chatId || c.aliases?.includes(body.chatId)) : body.unitId ? allChats.find(c => c.unitId === body.unitId && c.kind === 'community') : undefined;
  const community = focusChat ? [walking, test].find(c => [c.community.root, ...c.community.children].some(x => x.id === focusChat.id))?.community : undefined;
  return { crewId: 'crew-1', bots: inboxBots, ...(headerPhase ? { organization: { ...liveOrganization, businessLabels } } : {}), items: paged.items, total: filtered.length, nextCursor: paged.nextCursor,
    counts: { people: 7, communities: 2, groups: 2, fixtures: 2, former: 3 }, ...(focusChat ? { focus: { chat: focusChat, community } } : {}) };
}
const profile = (id: string, name: string, source: any, via?: string) => ({ id, name, source, ...(via ? { via } : {}) });
function serving(body: any): ChatServing {
  const chat = allChats.find(c => c.id === body.chatId);
  const personal = chat?.kind === 'personal';
  const helpdesk = { key: 'desk', crewId: null, name: 'Helpdesk', solo: true, members: [{ bindingId: 'desk', name: 'Helpdesk', standing: 'solo' as const, present: true, acts: true, standsAside: false,
    profiles: [profile('p-help', 'Helpdesk', personal ? 'private' : 'direct')], language: { code: 'en', source: 'account' as const } }] };
  if (personal) return { chatId: body.chatId, kind: 'person', identityId: 'ana', fixture: { fixture: false, reason: null, source: null }, crews: [
    { key: 'crew-1', crewId: 'crew-1', name: 'Mara + Gil', solo: false, members: [
      { bindingId: 'mara', name: 'Mara', standing: 'employer', present: true, acts: true, standsAside: false, language: { code: 'pt', source: 'person' },
        profiles: [profile('p-walk', 'Walking club', 'community', 'Walking club'), profile('p-trail', 'Trail runners', 'community', 'Walking club'), profile('p-book', 'Book club', 'group', 'Book club')],
        choices: [{ pluginId: 'official.event-manager', label: 'Walking club · Trail runners', expiresAt: '2026-12-12T12:40:00Z' }] },
      { bindingId: 'gil', name: 'Gil', standing: 'worker', present: true, acts: true, standsAside: false, language: { code: 'pt', source: 'person' },
        profiles: [profile('p-walk', 'Walking club', 'community', 'Walking club'), profile('p-quiet', 'Quiet helper', 'private')] }] }, helpdesk] };
  return { chatId: body.chatId, kind: chat?.kind === 'community' ? 'community' : 'group',
    unit: chat?.unitId === 'u-test' || chat?.parentId === 'test-root@g.us' ? { id: 'u-test', kind: 'COMMUNITY', name: 'Test community B', origin: 'ROOT', rootChatId: 'test-root@g.us' }
      : { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', origin: chat?.kind === 'community' ? 'ROOT' : 'GOVERNOR_DERIVED', rootChatId: 'walk-root@g.us' },
    fixture: chat?.fixture ? { fixture: true, reason: 'marked', source: 'operator' } : { fixture: false, reason: null, source: null },
    crews: [{ key: 'crew-1', crewId: 'crew-1', name: 'Mara + Gil', solo: false, members: [
      { bindingId: 'mara', name: 'Mara', standing: 'employer', present: true, acts: true, standsAside: false, language: { code: 'pt', source: 'profile' },
        profiles: [profile('p-walk', 'Walking club', 'community')] },
      { bindingId: 'gil', name: 'Gil', standing: 'worker', present: true, acts: body.chatId !== 'walk-trail@g.us', standsAside: body.chatId === 'walk-trail@g.us', language: { code: 'pt', source: 'profile' },
        profiles: body.chatId === 'walk-trail@g.us' ? [] : [profile('p-quiet', 'Quiet helper', 'direct')] }] },
      ...(body.chatId === 'walk-sat@g.us' ? [{ ...helpdesk, members: [{ ...helpdesk.members[0]!, profiles: [profile('p-help', 'Helpdesk', 'direct')] }] }] : [])] };
}
// Long, mixed-case values catch both overflow and accidental label formatting of user data.
const communityIdentity = [
  ['name', 'Community name', 'Walking Club'],
  ['description', 'Community description', 'Join the walking group at https://example.invalid/AbCdEF0123456789-long_InviteCode']
].map(([key, label, currentValue], order) => ({
  descriptor: { id: 'community.' + key, section: 'Community Identity', order, label, description: label,
    implementation: 'implemented', currentValuePaths: [key], schema: { type: 'string' }, ui: { widget: 'text' } },
  availability: { visible: true, enabled: true }, currentValue
}));
const mainChat = { descriptor: {
  id: 'plugin.club.mainChat', label: 'Main chat', section: 'Groups', order: 1,
  description: 'Where the posts from the announcement group can be repeated so everyone can discuss them. Leave empty to use the community’s general chat.',
  configurable: true, restartRequirement: 'NO_RESTART', sensitivity: { sensitive: false },
  storage: { kind: 'plugin-profile-config', pluginId: 'club', path: 'mainChat' },
  schema: { type: 'string' }, ui: { widget: 'entity-picker', label: 'Group', placeholder: 'The general chat WhatsApp made' }
}, effectiveValue: 'Saturday walks and community announcements', validationWarnings: [] };

function surfaces(chatId: string) {
  const chat = allChats.find(c => c.id === chatId);
  const group = chat?.kind !== 'personal';
  const em = { pluginId: 'official.event-manager', pluginName: 'Event Manager' };
  const weather = { pluginId: 'official.weather', pluginName: 'Weather' };
  const news = { pluginId: 'official.bot-news', pluginName: 'Bot News' };
  const governor = { pluginId: 'official.community-governor', pluginName: 'Community Governor' };
  return { chatId, runtimeBindingId: 'mara', profileId: 'p-walk',
    panels: chat?.kind === 'community' ? [{
      id: 'directory', title: 'Main groups', pluginId: 'club', pluginName: 'Walking club', task: 'groups', placement: 'groups',
      order: 1, controlIds: [mainChat.descriptor.id], panelIds: [],
      contexts: [{ key: 'p-walk', label: 'Walking club', profileId: 'p-walk', target: 'community' }]
    }] : [],
    composerTools: [
      { ...em, id: 'event', contextKey: 'p-walk', label: 'Event from this profile', description: 'Next outing, with place and reminders', icon: 'calendar',
        input: { type: 'object', properties: { day: { type: 'enum', label: 'Day', required: true, enum: [{ value: 'sat', label: 'Saturday 13 Dec' }, { value: 'sun', label: 'Sunday 14 Dec' }] },
          place: { type: 'string', label: 'Meeting point', required: true } } }, defaults: { day: 'sat', place: 'Sintra station' } },
      ...(group ? [{ ...em, id: 'rsvp', label: 'Who is coming?', description: 'A poll for the next event', icon: 'list-checks', input: { type: 'object', properties: {} } }] : []),
      { ...weather, id: 'forecast', contextKey: 'p-walk', label: 'Forecast', description: 'Weather for a place and day', icon: 'cloud-sun',
        input: { type: 'object', properties: { place: { type: 'string', label: 'Place', required: true }, day: { type: 'enum', label: 'Day', enum: [{ value: 'today', label: 'Today' }, { value: 'sat', label: 'Saturday' }] } } },
        defaults: { place: 'Sintra', day: 'sat' } },
      ...(group ? [{ ...news, id: 'digest', label: 'Member news digest', description: 'This week in the group', icon: 'newspaper', input: { type: 'object', properties: {} } }] : [])
    ],
    settingsSections: group ? [
      { ...em, id: 'events', title: 'Group events', placement: 'own', order: 1, description: 'Events this group gets from the Walking club profile.',
        rows: [{ label: 'Next event', value: 'Saturday walk · 13 Dec, 09:00', hint: 'Sintra station' }, { label: 'Reminders', value: 'Day before, 18:00' }, { label: 'Calendar', value: '4 events this month' }],
        links: [{ label: 'Open in Bot Profiles', href: '/settings/bot-profiles?unitId=p-walk&runtimeBindingId=mara' }] },
      { ...weather, id: 'description', title: 'Forecast in the description', placement: 'profile', order: 2,
        rows: [{ label: 'Place', value: 'Sintra' }, { label: 'Updates', value: 'Every morning at 07:00', hint: 'Added to the end of the group description' }] },
      { ...governor, id: 'checks', title: 'Member checks', placement: 'members', order: 3,
        rows: [{ label: 'New members', value: 'Must be in the announcements group' }, { label: 'Last check', value: '11 Dec, 06:00 · 2 removed' }] }
    ] : [
      { ...em, id: 'person-events', title: 'Events for this person', placement: 'own', order: 1,
        rows: [{ label: 'Signed up', value: 'Saturday walk · 13 Dec' }, { label: 'Asked once', value: 'Walking club · Trail runners' }] }
    ] };
}
function draft(body: any) {
  if (body.toolId === 'event') return { draft: { kind: 'event', title: 'Saturday walk', startsAt: '2026-12-13T09:00:00Z', endsAt: '2026-12-13T13:00:00Z',
    description: `Meeting point: ${body.input.place ?? 'Sintra station'}. Bring water and a snack.` }, note: 'From the Walking club profile: 4 h, reminder the day before.' };
  if (body.toolId === 'rsvp') return { draft: { kind: 'poll', question: 'Saturday walk · who is coming?', options: ['Yes', 'Maybe', 'Not this time'] } };
  if (body.toolId === 'digest') return { draft: { kind: 'text', text: '*This week in Walking club*\n• 12 new members\n• Trail runners meet Thursdays\n• Photo of the week by Rita' } };
  return { draft: { kind: 'text', text: `*Forecast for ${body.input.place ?? 'Sintra'}, Saturday*\n☀️ Sunny, 9–14 °C, light wind from the north. Good walking weather.` },
    note: 'Weather data from the profile\'s forecast source.' };
}
const picture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAD0lEQVR4nGNgyPREIGQOAEYiBZHhm6FNAAAAAElFTkSuQmCC';
const PORTRAIT: Record<string, [string, string, string]> = { mara: ['#2f6f5e', '#f1c7a3', '#3b2a20'], gil: ['#3d4f8f', '#d9a27c', '#1f1a17'],
  desk: ['#6b5b2e', '#e6e0cf', '#6b5b2e'], ria: ['#7a3f5f', '#e8b996', '#5a2d1c'], tome: ['#2e5f7a', '#c48a63', '#2a1d14'], vera: ['#5f4a8a', '#f0cfb2', '#c9772f'],
  luis: ['#4a6b2e', '#b97f5a', '#1d1713'], nuno: ['#5a5a5a', '#d6a785', '#40342b'], iris: ['#8a5a2e', '#f2d2bb', '#232323'] };
// Sample bot pictures: a simple bust on a colour, so the crew bar shows real pictures rather than letters.
function portrait(id: string): string {
  const [ground, skin, hair] = PORTRAIT[id] ?? ['#444', '#ccc', '#222'];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${ground}"/><circle cx="32" cy="27" r="12" fill="${skin}"/>`
    + `<path d="M20 25c0-9 6-14 12-14s12 5 12 14c-3-5-8-6-12-6s-9 1-12 6z" fill="${hair}"/><path d="M12 64c2-13 10-19 20-19s18 6 20 19z" fill="${skin}" opacity=".9"/></svg>`;
  return 'data:image/svg+xml;base64,' + btoa(svg);
}
const accountsData = (() => {
  const accounts = bots.map(bot => ({ whatsAppAccountId: bot.whatsAppAccountId, displayName: bot.whatsAppAccountDisplayName,
    appType: 'personal', profilePictureUrl: portrait(bot.runtimeBindingId), phoneNumber: null,
    wid: bot.whatsAppAccountId, formattedPhoneNumber: null, sessionIds: [bot.whatsAppSessionId], providerLinks: [] }));
  const runtimes = bots.map(bot => ({ runtimeBindingId: bot.runtimeBindingId, whatsAppAccountId: bot.whatsAppAccountId,
    whatsAppSessionId: bot.whatsAppSessionId, whatsAppSessionState: 'READY', whatsAppSessionWid: bot.whatsAppAccountId,
    whatsAppSessionLastReadyAt: null, settings: { waPrimaryTransportProvider: 'whatsmeow' }, bot: { running: bot.running } }));
  return { accounts, runtimes, sessions: [], transportProviders: [], launcher: {} };
})();
type ManagedUnit = Directory['units']['managed'][number];
function managedUnit(id: string, name: string, kind: ManagedUnit['kind'], profileId: string, rootChatId: string | null, chatIds: string[]): ManagedUnit {
  return {
    id, name, kind, rootChatId, ownerIdentityId: kind === 'PERSONAL' ? 'ana' : null, responsible: 'Mara + Gil', gaps: 0, duties: [],
    chats: chatIds.map(chatId => ({ id: chatId, chatId, unitId: id, name: allChats.find(chat => chat.id === chatId)?.title ?? name,
      lifecycle: 'Current', origin: chatId === rootChatId ? 'ROOT' : 'GOVERNOR_DERIVED', derivedByPluginId: null, createdAt: new Date(at(0)), updatedAt: new Date(at(0)) })),
    owner: { selfChatEnabled: false, ordinarySelfPlugins: [], admission: 'PRIVATE', assistancePolicy: 'APPROVAL', state: 'ACTIVE', startsAt: null, endsAt: null, enquiryReply: null, grants: [], channels: [], audiences: [], unitId: id, revision: 1, privateReadReceipts: false, groupReadReceipts: false, crewId: 'crew-1', soloBotId: null, publicName: null, acceptStrangers: false, defaultProfileId: profileId, specialists: [] },
    members: inboxBots.map(bot => ({ botId: bot.bindingId, name: bot.name, bindingId: bot.bindingId, ready: true, specialist: false,
      profileId, gaps: 0, coverage: [] })),
    profiles: [{ id: profileId, name, importedFrom: null, retired: false }]
  };
}
const directory: Directory = {
  units: { crews: [{ id: 'crew-1', name: 'Mara + Gil' }], unassigned: [], managed: [
    managedUnit('u-walk', 'Walking club', 'COMMUNITY', 'p-walk', 'walk-root@g.us',
      [walking.community.root.id, ...walking.community.children.map(chat => chat.id)]),
    managedUnit('direct:person:ana', 'Ana Ribeiro', 'PERSONAL', 'p-ana', null, [])
  ] },
  accounts: bots.map(bot => ({ id: bot.whatsAppAccountId, name: bot.label, bindingId: bot.runtimeBindingId, running: bot.running,
    state: 'READY', envFile: undefined, retiredAt: null, restrictions: [], chats: 0, privateAssignments: 0, ready: false })),
  bots: [], profiles: [], plugins: [], pendingVoices: 0
};
const overview: OperatorConsoleOverviewState = {
  generatedAt: at(0), overallStatus: 'ok',
  summary: { totalAccounts: 0, totalRuntimes: 0, runningRuntimes: 0, whatsappReadyRuntimes: 0,
    actionRequired: 0, installedPlugins: 0, pluginUpdates: 0, recentAuditEvents: 0 },
  health: { operatorConsole: { ok: true, service: 'operator-console' }, database: { ok: true, connected: true, migrated: true },
    runtimeBridge: { available: 0, unavailable: 0 } },
  runtimes: [], plugins: { installed: 0, updatesAvailable: 0, incompatible: 0, skippedRuntimePlugins: 0, registryIssues: 0, dangerousInstalled: 0, rows: [] },
  incidents: [], recentActivity: []
};
declare global {
  interface Window {
    fixtureTheme?: 'light' | 'dark';
    fixtureTranscripts?: Record<string, { html: string; total: number }>;
    fixtureWebStatus: WhatsAppWebStatus;
    fixtureStickerRateLimited?: boolean;
    fixtureMessageActions?: typeof phaseEvents;
    emitFixtureTyping?: () => Promise<boolean>;
    advanceFixtureSend?: (stage: 'sent' | 'archived') => void;
  }
}

const localFetch = window.fetch.bind(window);
if (livePreview === 'list') {
  window.emitFixtureTyping = async () => (await localFetch('/fixture/typing', { method: 'POST' })).status === 204;
}
let notificationPreferences = { enabled: true, sound: true, hidePreview: true };
let attentionCategories = NOTIFICATION_CATEGORIES.slice(0, 3).map(category => ({ ...category, enabled: Boolean(category.enabled) }));
if (livePreview === 'preferences') {
  Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'denied' } });
}

const composerShot = params.get('composer');
const phase = params.get('messageActions') ?? (headerPhase && !livePreview ? 'header' : null);
const phaseChat = 'walk-sat@g.us';
const phaseTimes = new Map([['phase-starred', 40], ['phase-react', 41], ['phase-media', 42], ['phase-poll', 43],
  ['phase-pin', 44], ['phase-delete', 45], ['phase-edit', 46]]);
const phaseText = new Map([['phase-starred', 'Bring a spare map.'], ['phase-react', 'Meet by the north entrance.'],
  ['phase-media', 'Route map'], ['phase-poll', 'Which path should we take?'], ['phase-pin', 'Wear walking shoes.'],
  ['phase-delete', 'Old meeting point'], ['phase-edit', 'Meet at nine.']]);
const phaseStars = new Set(['phase-starred', ...(phase === 'starred-crew' || phase === 'starred-chat' ? ['phase-edit'] : [])]);
const phaseExpiry = () => new Date(Date.now() + 86400000).toISOString();
const phasePins = new Map<string, string>(phase === 'pinned' ? [['phase-pin', phaseExpiry()], ['phase-starred', phaseExpiry()]] : []);
const phaseEvents: Array<{ action: string; messageId: string; requestId: string; destinationChatId?: string; options?: string[] }> = [];
window.fixtureMessageActions = phaseEvents;
const phaseReceipts = new Set<string>();
let phaseReaction = '👍';
let phaseVote: string[] = [];
let phaseForwardFailed = false;
// The app passes one function for its whole life; a new one per render would reload the transcript.
const authLost = () => undefined;

function phaseDetail(id: string) {
  return {
    timestamp: new Date(Date.UTC(2026, 11, 11, 11, phaseTimes.get(id) ?? 0)).toISOString(),
    bodyText: phaseText.get(id) ?? '', authorIdentity: { displayName: ['phase-poll', 'phase-delete', 'phase-edit'].includes(id) ? 'Mara' : id === 'phase-media' ? 'Tomás' : 'Rita Alves' },
    media: id === 'phase-media' ? [{ id: 'phase-map', filename: 'route-map.pdf', hasBinary: true, availability: 'retained' }] : [],
    ...(id === 'phase-poll' ? { payload: { kind: 'poll', poll: { options: [
      { id: 'north', name: 'North trail' }, { id: 'south', name: 'South trail' }
    ] } } } : {})
  };
}

const pendingDelivery = new Map<string, OperatorPendingMessage & { chatId: string; runtimeBindingId: string }>();
if (composerShot === 'camera-refused') {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    getUserMedia: async () => { throw new DOMException('Fixture camera permission denied', 'NotAllowedError'); }
  } });
}

if (composerShot?.startsWith('recorder-')) {
  // A local tone makes the microphone meter and playback deterministic without microphone permission.
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    async getUserMedia() {
      const context = new AudioContext();
      const tone = context.createOscillator();
      const destination = context.createMediaStreamDestination();
      tone.connect(destination);
      tone.start();
      for (const track of destination.stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => { stop(); tone.stop(); void context.close(); };
      }
      return destination.stream;
    },
  } });
  class FixtureRecorder {
    static isTypeSupported = () => false;
    readonly mimeType = 'audio/wav';
    state: RecordingState = 'inactive';
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onpause: (() => void) | null = null;
    onresume: (() => void) | null = null;
    onstop: (() => void) | null = null;
    private emitted = false;
    start() { this.state = 'recording'; }
    requestData() {
      if (this.emitted) return;
      this.emitted = true;
      const frameCount = 8_000 * 3;
      const bytes = new ArrayBuffer(44 + frameCount * 2);
      const wav = new DataView(bytes);
      const mark = (offset: number, tag: string) => {
        for (let index = 0; index < tag.length; index += 1) wav.setUint8(offset + index, tag.charCodeAt(index));
      };
      mark(0, 'RIFF'); wav.setUint32(4, bytes.byteLength - 8, true);
      mark(8, 'WAVE'); mark(12, 'fmt '); wav.setUint32(16, 16, true);
      wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
      wav.setUint32(24, 8_000, true); wav.setUint32(28, 16_000, true);
      wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
      mark(36, 'data'); wav.setUint32(40, frameCount * 2, true);
      for (let sample = 0; sample < frameCount; sample += 1) {
        wav.setInt16(44 + sample * 2, Math.sin(sample * 2 * Math.PI * 220 / 8_000) * 2400, true);
      }
      queueMicrotask(() => this.ondataavailable?.({ data: new Blob([bytes], { type: this.mimeType }) }));
    }
    pause() { this.state = 'paused'; queueMicrotask(() => this.onpause?.()); }
    resume() { this.state = 'recording'; queueMicrotask(() => this.onresume?.()); }
    stop() {
      this.state = 'inactive';
      this.requestData();
      queueMicrotask(() => this.onstop?.());
    }
  }
  Object.defineProperty(window, 'MediaRecorder', { configurable: true, value: FixtureRecorder });
}

(window as any).fetch = async (url: string, opts: any = {}) => {
  const u = new URL(String(url), location.origin), path = u.pathname, body = typeof opts.body === 'string' ? JSON.parse(opts.body) : {};
  const ok = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  if (path === '/emojiData.json') return localFetch(url, opts);
  if (path === '/api/v1/accounts') return ok(accountsData);
  if (path === '/api/v1/bots') return ok({ ...directory, bots: bots.map(bot => ({
    id: bot.runtimeBindingId, name: bot.label, avatar: picture, whatsAppAccountId: bot.whatsAppAccountId
  })) });
  if (path === '/api/v1/operator-console/overview') return ok(overview);
  if (path === '/api/v1/operator-console/chat-notification-preferences') {
    if (opts.method === 'PATCH') notificationPreferences = { ...notificationPreferences, ...body };
    return ok(notificationPreferences);
  }
  if (path === '/api/v1/operator-console/notifications/preferences') {
    if (opts.method === 'PATCH') attentionCategories = attentionCategories.map(category => ({ ...category, enabled: body.categories?.[category.id] ?? category.enabled }));
    return ok({ categories: attentionCategories });
  }
  if (path === '/api/v1/operator-console/notifications') return ok({
    notifications: [], nextCursor: null, generatedAt: at(0), summary: { active: 0, unread: 0, critical: 0, warning: 0, collection: { stale: false } }
  });
  if (path.includes('/notifications')) return ok({ unread: 0, active: 0, actionable: 0, notifications: [] });
  if (path === '/api/v1/scopes/list') return ok([{ id: 'p-walk', name: 'Walking club' }, { id: 'p-quiet', name: 'Quiet helper' }, { id: 'p-trail', name: 'Trail runners' }]);
  if (path === '/api/v1/scopes/tree') return ok({ roots: [{ id: 'p-walk', name: 'Walking club', kind: 'GROUP', children: [] }] });
  if (path === '/api/v1/operator-console/controls' && u.searchParams.get('pluginId') === 'club') return ok({ controls: [mainChat] });
  if (path === '/api/v1/scopes/detail') return ok({ id: 'p-walk', name: 'Walking club', kind: 'GROUP' });
  const action = path.startsWith('/api/v1/operator-console/actions/') ? path.split('/').pop() : null;
  if (action === 'crew.inbox') return ok({ result: inbox(body) });
  if (action === 'chat.serving') return ok({ result: serving(body) });
  if (action === 'profile.usage') return ok({ result: { botProfileId: 'p-walk', bots: [
    { bindingId: 'mara', crewId: 'crew-1', name: 'Mara', standing: 'employer', privatePeople: 1,
      chats: Array.from({ length: 32 }, (_, i) => ({ chatId: `walk-${i + 1}@g.us`, displayName: `Walk group ${i + 1}`,
        direct: true, derived: false, acts: true })) }
  ] } });
  if (path === '/api/v1/operator-console/chat-surfaces') return ok(surfaces(u.searchParams.get('chatId') ?? ''));
  if (path === '/api/v1/operator-console/chat-surfaces/draft') return ok(draft(body));
  const chatId = u.searchParams.get('chatId');
  if (path === '/api/v1/whatsapp/message-search') {
    const query = u.searchParams.get('query') ?? '';
    const cursor = u.searchParams.get('cursor');
    searchRequests.push({ query, chatId, cursor });
    if (query === 'slow') {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 1200);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          searchAborts.push(query);
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    }
    const hit = (id: string, before: string, match: string, after: string, chat = { chatId: phaseChat, title: 'Saturday walks' }) => ({
      id, runtimeBindingId: 'mara', ...chat,
      sender: phaseDetail(id).authorIdentity.displayName, timestamp: phaseDetail(id).timestamp,
      snippet: { before, match, after }
    });
    const text = query.toLowerCase();
    const results = cursor ? [hit('phase-starred', 'Bring a spare ', 'map', '.', { chatId: anaAlias, title: 'Ana Ribeiro' })] :
      text === 'meet' ? [hit('phase-edit', '', 'Meet', ' at nine.'), hit('phase-react', '', 'Meet', ' by the north entrance.')] :
      text === 'map' || text === 'ma' ? [hit('phase-media', 'Route ', query, text === 'ma' ? 'p' : '')] : [];
    return ok({ items: results, nextCursor: !chatId && !cursor && text === 'map' ? 'next-search' : null,
      total: chatId ? results.length : null, recent: text.length === 2 });
  }
  if (headerPhase && path === '/api/v1/whatsapp/chat-actions') {
    headerRequests.push(body.operation);
    if (body.operation?.kind === 'labels') {
      fixtureLabels = body.operation.labelIds;
      return ok({ completed: true });
    }
  }
  if (path === '/api/v1/whatsapp/composer-draft') {
    if (opts.method === 'PUT') return ok({ accepted: true });
    return ok({ stored: livePreview && chatId === draftChatId && u.searchParams.get('runtimeBindingId') === 'mara' ? storedDraft : null });
  }
  if (path === '/api/v1/whatsapp/link-preview') return ok({
    preview: body.url === 'https://walks.example/trail-map' ? { title: 'Saturday trail map', description: 'Route, meeting point and water stops' } : null
  });
  if (phase === 'unread-actions' && path === '/api/v1/whatsapp/opening-unread') return ok({
    members: [], unread: { marker: '2026-12-11T11:15:00Z', count: 15, archiveBindingId: 'mara',
      page: { page: 2, cursor: 'fixture-unread', snapshot: at(0), messageId: 'phase-earlier-16' } }
  });
  if (path === '/api/v1/whatsapp/opening-unread') return ok({
    members: chatId === neighbourId && livePreview ? ['Bernardo Lima', 'Eva Lopes', 'Rui Costa'] : [],
    unread: livePreview && chatId === anaId ? {
      marker: liveMarker, count: 2, archiveBindingId: 'mara',
      page: { messageId: 'fixture-incoming-1', cursor: null, page: 1, snapshot: at(0) }
    } : null
  });
  if (path === '/api/v1/whatsapp/presence') {
    if (opts.method === 'POST' || !livePreview) return ok([]);
    const expiresAt = Date.now() + 60_000;
    if (chatId === anaId) return ok([{ kind: livePreview === 'typing' ? 'typing' : 'online', expiresAt }]);
    if (chatId === neighbourId) return ok([{ kind: 'typing', name: 'Bernardo Lima', expiresAt }]);
    return ok([]);
  }
  if (phase && path === '/api/v1/chat/archive/view') {
    const source = phase === 'read-only' ? window.fixtureTranscripts?.phaseReadOnly : window.fixtureTranscripts?.phaseMessages;
    if (!source) return ok({});
    let html = source.html.replaceAll('Meet at nine.', phaseText.get('phase-edit') ?? 'Meet at nine.');
    for (const [key, name] of [['north', 'North trail'], ['south', 'South trail']] as const) {
      html = html.replace(`data-archive-poll-option-key="${key}" data-archive-poll-option-name="${name}" data-archive-poll-selected="false"`,
        `data-archive-poll-option-key="${key}" data-archive-poll-option-name="${name}" data-archive-poll-selected="${phaseVote.includes(name)}"`);
    }
    return ok({ schemaVersion: 1, html, total: u.searchParams.get('mediaOnly') === 'true' ? 1 : source.total, ...(headerPhase ? { mediaTotal: 1 } : {}),
      pageInfo: { nextCursor: null, hasNextPage: false, snapshot: at(0) } });
  }
  if (phase && path.startsWith('/api/v1/chat/archive/messages/')) return ok(phaseDetail(decodeURIComponent(path.split('/').at(-1) ?? '')));
  if (phase && path === '/api/v1/chat/archive/message-location') return ok({ schemaVersion: 1,
    messageId: u.searchParams.get('messageId'), cursor: null, page: 1, snapshot: at(0) });
  // Each bot has its own copy of a group message; only the employer's, read for the sender, is in the transcript.
  if (phase && path === '/api/v1/chat/archive/pinned') return ok({
    items: u.searchParams.get('runtimeBindingId') !== 'mara' || !u.searchParams.get('viewerBindingId') ? [] : [...phasePins].map(([id, expiresAt]) => ({ id, text: phaseText.get(id), senderName: 'Rita Alves', expiresAt }))
  });
  if (phase && path === '/api/v1/chat/archive/starred') {
    const cursor = u.searchParams.get('cursor');
    const bot = u.searchParams.get('runtimeBindingId');
    return ok({ items: cursor ? [{ id: 'phase-media', chatId: phaseChat, chatTitle: 'Saturday walks', time: phaseDetail('phase-media').timestamp,
      text: 'Document', senderName: 'Tomás' }] : bot === 'mara' ? [...phaseStars].map(id => ({
      id, chatId: phaseChat, chatTitle: 'Saturday walks', time: phaseDetail(id).timestamp, text: phaseText.get(id),
      senderName: phaseDetail(id).authorIdentity.displayName
    })) : [], nextCursor: !cursor && bot === 'mara' ? 'phase-next' : null });
  }
  if (phase && path === '/api/v1/chat/archive/reactions') return ok({ groups: [
    { emoji: '👍', people: [{ name: 'Rita Alves', own: false }, ...(phaseReaction === '👍' ? [{ name: 'Mara', own: true }] : [])] },
    ...(phaseReaction && phaseReaction !== '👍' ? [{ emoji: phaseReaction, people: [{ name: 'Mara', own: true }] }] : [])
  ] });
  if (phase && path === '/api/v1/chat/archive/delivery') {
    if (!body.includeMarks) return ok({});
    return ok({ delivery: {}, marks: Object.fromEntries([...phaseTimes.keys()].map(id => [id, {
      starred: phaseStars.has(id), pinExpiresAt: phasePins.get(id) ?? null
    }])), pollSelections: {} });
  }
  if (phase && path === '/api/v1/chat/archive/media/phase-map/download') return new Response('PDF fixture', {
    headers: { 'content-type': 'application/pdf' }
  });
  if (phase && path === '/api/v1/whatsapp/message-menu') {
    const id = u.searchParams.get('latestOwn') ? 'phase-edit' : u.searchParams.get('messageId') ?? '';
    const detail = phaseDetail(id);
    return ok({ text: detail.bodyText, message: { id, providerMessageId: 'message-' + id, chatId, senderName: detail.authorIdentity.displayName }, actions: [
      { id: 'react', label: 'React' }, { id: 'forward', label: 'Forward' },
      { id: phaseStars.has(id) ? 'unstar' : 'star', label: phaseStars.has(id) ? 'Unstar' : 'Star' },
      { id: phasePins.has(id) ? 'unpin-message' : 'pin-message', label: phasePins.has(id) ? 'Unpin' : 'Pin' },
      { id: 'delete-local', label: 'Delete for me', danger: true },
      ...(headerPhase === 'report' && id === 'phase-react' ? [{ id: 'report-to-admins', label: 'Report to admins', danger: true }] : []),
      ...(['phase-edit', 'phase-delete'].includes(id) ? [{ id: 'delete-everyone', label: 'Delete for everyone', danger: true }] : []),
      ...(id === 'phase-edit' ? [{ id: 'edit', label: 'Edit message' }] : [])
    ] });
  }
  if (phase && path === '/api/v1/whatsapp/chat-actions' && body.operation?.kind === 'message') {
    const { operation, requestId } = body;
    const id = operation.messageId.replace(/^message-/, '');
    if (phaseReceipts.has(requestId)) return ok({ completed: true });
    phaseEvents.push({ ...operation, requestId });
    if (operation.action === 'forward') {
      await new Promise(resolve => setTimeout(resolve, phase === 'forward-progress' || phase === 'forward-stop' ? 1200 : 140));
      if (phase === 'forward-result' && !phaseForwardFailed) {
        phaseForwardFailed = true;
        return new Response(JSON.stringify({ error: 'Destination unavailable.' }), { status: 409 });
      }
    }
    if (operation.action === 'react') {
      if (phase === 'reaction-rollback') {
        await new Promise(resolve => setTimeout(resolve, 750));
        return new Response(JSON.stringify({ error: 'Reaction refused.' }), { status: 409 });
      }
      phaseReaction = operation.emoji;
    }
    if (operation.action === 'edit') phaseText.set(id, operation.text);
    if (operation.action === 'vote') {
      if (phase === 'vote-failed') return new Response(JSON.stringify({ error: 'Vote refused.' }), { status: 409 });
      phaseVote = operation.options;
    }
    if (operation.action === 'star') phaseStars.add(id);
    if (operation.action === 'unstar') phaseStars.delete(id);
    if (operation.action === 'pin-message') phasePins.set(id, phaseExpiry());
    if (operation.action === 'unpin-message') phasePins.delete(id);
    phaseReceipts.add(requestId);
    return ok({ completed: true });
  }
  if (path === '/api/v1/chat/archive/view') {
    return ok({ schemaVersion: 1, ...(window.fixtureTranscripts?.[chatId ?? ''] ?? window.fixtureTranscripts?.empty),
      pageInfo: { nextCursor: null, hasNextPage: false, snapshot: at(0) } });
  }
  if (path === '/api/v1/chat/archive/messages') return ok({ items: [] });
  if (path === '/api/v1/groups/tree') return ok({ ok: true, groups: [], communities: [], standaloneGroups: [], orphanChildGroups: [], bindings: [], selectedBinding: null, lifecycle: [], historicalRelationships: [] });
  if (path === '/api/v1/groups/walk-root%40g.us/live') return ok({ status: null, metadata: { displayName: 'Walking club' },
    linkedGroups: walking.community.children.map(chat => ({ chatId: chat.id, displayName: chat.title, isCommunityAnnounce: chat.role === 'announcement' })),
    participants: [], nativeControls: { targetKind: 'community', controls: communityIdentity, role: { evidence: [] } } });
  if (path.startsWith('/api/v1/groups/') && path.endsWith('/live')) return ok({ status: null, metadata: { displayName: 'Saturday walks', raw: { description: 'Walks every Saturday. Meeting points in the pinned message.' } },
    participants: Array.from({ length: 88 }, (_, i) => ({ wid: `p${i}@s.whatsapp.net`, identityId: `member-${i}`, isAdmin: i < 3 })),
    capabilities: { botIsMember: true }, nativeControls: { targetKind: 'community_child', controls: [], role: { evidence: [] } } });
  if (path === '/api/v1/whatsapp/contacts') return ok({ rows: [
    { wid: '351910000201@s.whatsapp.net', displayName: 'Rita Alves' },
    { wid: '351910000202@lid', displayName: 'Tomás Pereira', aliases: ['351910000202@s.whatsapp.net'] },
    { wid: '351910000203@s.whatsapp.net', displayName: 'Íris Rocha' },
    { wid: '351910000204@lid', displayName: 'Inês Dias' },
    ...Array.from({ length: 420 }, (_, index) => ({
      wid: `35192000${String(index).padStart(4, '0')}@s.whatsapp.net`,
      displayName: `Walks contact ${index + 1}`,
    })),
  ] });
  if (path === '/api/v1/whatsapp/quick-replies') return ok([
    { shortcut: 'thanks', text: 'Thanks for getting in touch. See you at the station!' },
    { shortcut: 'trail', text: 'The walk starts at 09:00. Bring water and a warm layer.' },
  ]);
  if (path === '/api/v1/whatsapp/stickers/recent') return ok([
    { id: '9254bb68-c553-4276-9ada-268be0d9bd01', filename: 'Trail.webp', mimeType: 'image/webp', sizeBytes: 1200 },
    { id: '9254bb68-c553-4276-9ada-268be0d9bd02', filename: 'Hill.webp', mimeType: 'image/webp', sizeBytes: 1400 },
  ]);
  if (path === '/api/v1/whatsapp/stickers/favorites') return ok({
    items: ['a', 'b', 'c'].map(value => ({ id: value.repeat(64) })), hasMore: false, nextOffset: 3, total: 3,
  });
  const favoriteImage = /^\/api\/v1\/whatsapp\/stickers\/favorites\/([a-f0-9]+)\/image$/.exec(path);
  if (favoriteImage) {
    if (composerShot === 'stickers-waiting') {
      if (favoriteImage[1] === 'b'.repeat(64)) {
        window.fixtureStickerRateLimited = true;
        return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      }
      if (favoriteImage[1] === 'c'.repeat(64)) return new Response(null, { status: 404 });
    }
    return localFetch(path + u.search, opts);
  }
  if (path.endsWith('/attachment') && path.startsWith('/api/v1/whatsapp/stickers/favorites/')) return ok({
    id: '9254bb68-c553-4276-9ada-268be0d9bd01', filename: 'Trail.webp', mimeType: 'image/webp', sizeBytes: 1200,
  });
  if (path === '/api/v1/chat/archive/delivery') return ok({});
  if (path === '/api/v1/whatsapp/messages' && (pendingScenario || composerShot === 'recorder-failed' || composerShot === 'tray-retry')) {
    const { requestId, content, runtimeBindingId, chatId } = body;
    const reason = composerShot === 'recorder-failed' ? 'The voice message could not be delivered.'
      : composerShot === 'tray-retry' && content.kind === 'document' ? 'The document could not be delivered.'
      : pendingScenario === 'failed' ? 'WhatsApp refused the message.' : undefined;
    const row: OperatorPendingMessage & { chatId: string; runtimeBindingId: string } = {
      ...previewOperatorMessage(content), createdAt: Date.now(), chatId, runtimeBindingId, requestId, outboxId: requestId,
      status: reason ? 'failed' as const : 'pending' as const, reason, canRetry: Boolean(reason) };
    pendingDelivery.set(requestId, row);
    if (pendingScenario === 'sending') window.advanceFixtureSend = stage => {
      if (stage === 'sent') { row.status = 'sent'; return; }
      const replay = window.fixtureTranscripts?.archivedOwnSend;
      const frame = document.querySelector<HTMLIFrameElement>('.conversation-history iframe');
      if (!replay || !frame?.contentWindow) throw new Error('Archived send fixture is missing');
      const html = replay.html.replaceAll('fixture-send-request', requestId)
        .replace(/data-archive-timestamp="\d+"/g, `data-archive-timestamp="${row.createdAt}"`)
        .replace(/data-archive-day="[^"]+"/g, `data-archive-day="${new Date(row.createdAt).toISOString().slice(0, 10)}"`);
      frame.contentWindow.postMessage({ channel: 'topomare.archive', version: 1, type: 'append-live',
        requestId: 900, previousHeadId: 'fixture-walk-3', html }, '*');
    };
    return ok({ outboxId: requestId, status: 'queued' });
  }
  if (path === '/api/v1/whatsapp/delivery') {
    const binding = u.searchParams.get('runtimeBindingId');
    return ok([...pendingDelivery.values()].filter(row => row.chatId === chatId && row.runtimeBindingId === binding));
  }
  if (path === '/api/v1/whatsapp/attachments' && opts.method === 'POST') return ok({
    id: crypto.randomUUID(), filename: u.searchParams.get('filename'),
    mimeType: u.searchParams.get('sticker') === 'true' ? 'image/webp' : u.searchParams.get('mimeType'), sizeBytes: opts.body.size
  });
  if (path === '/api/v1/whatsapp/message-menu' && chatId === 'walk-sat@g.us' &&
    /fixture-walk-[12]/.test(u.searchParams.get('messageId') ?? '')) {
    const active = u.searchParams.get('messageId')?.includes('fixture-walk-1');
    const text = active ? 'Can someone bring the map?' : 'I have one from last time 🗺️';
    return ok({ text, actions: [
      { id: 'reply', label: 'Reply' },
      active ? { id: 'unstar', label: 'Unstar' } : { id: 'star', label: 'Star' },
      active ? { id: 'unpin-message', label: 'Unpin' } : { id: 'pin-message', label: 'Pin' },
      active ? { id: 'unkeep', label: 'Stop keeping' } : { id: 'keep', label: 'Keep' }
    ], message: { providerMessageId: active ? 'message-fixture-walk-1' : 'message-fixture-walk-2',
      chatId, senderName: active ? 'Rita' : 'Tomás', text } });
  }
  if (path === '/api/v1/whatsapp/message-menu' && chatId === 'walk-sat@g.us' &&
    (u.searchParams.get('latestOwn') === 'true' || u.searchParams.get('messageId') === 'fixture-walk-3')) {
    const text = 'Saturday: meet at 9:00 at the station. Forecast: sun, 14 °C.';
    return ok({ text, actions: [{ id: 'edit', label: 'Edit message' }],
      message: { providerMessageId: 'message-fixture-walk-3', chatId, senderName: 'Mara', text } });
  }
  if (path === '/api/v1/whatsapp/native-capabilities') return ok({ controls: [] });
  if (path === '/api/v1/whatsapp/capabilities') return ok({ mentionOptions: u.searchParams.get('chatId') === 'walk-sat@g.us' ? [
    { value: '351910000201@s.whatsapp.net', label: 'Rita Alves' },
    { value: '351910000202@s.whatsapp.net', label: 'Tomás Pereira' },
    { value: '351910000203@s.whatsapp.net', label: 'Mara Lopes' }
  ] : [], refreshIntervalMs: 60000, canSend: true, quickReplies: true, nativeMethods: ['sendNativeAlbumPart', ...(headerPhase ? ['operateNativeGroupSettings', 'operateNativeChatSettings',
      'operateNativeContact', 'setGroupDisappearingMessages'] : [])],
    ...(headerPhase ? { group: { botIsMember: true, canChangeInfo: headerPhase !== 'limited-group' }, chatControls: [{ id: 'delete' }, { id: 'labels', availability: { enabled: true } }] } : {}),
    messageKinds: ['text', 'media', 'document', 'poll', 'event', 'location', 'contacts', 'sticker'],
    attachmentControls: [{ key: 'media', label: 'Photo or video' }, { key: 'camera', label: 'Camera' }, { key: 'document', label: 'Document' }, { key: 'poll', label: 'Poll' }, { key: 'event', label: 'Event' }, { key: 'location', label: 'Location' }, { key: 'contacts', label: 'Contact' }, { key: 'sticker', label: 'New sticker' }],
    chatActions: true, contactActions: true });
  if (path === '/api/v1/whatsapp/native-controls') return ok({ controls: [] });
  if (path === '/api/v1/whatsapp-web/status') return ok(window.fixtureWebStatus);
  if (path === '/api/v1/whatsapp-web/compatibility-target') return ok({ targets: [] });
  if (path === '/api/v1/whatsapp-web/compatibility') return ok({ installed: { revision: 'c3a4f1e09b2d7a55', consoleRevision: null } });
  if (path.startsWith('/api/v1/primary-device/workspace-link')) return ok({ link: null });
  if (path === '/api/v1/whatsapp/chat-actions') return body.operation?.action === 'edit' ? ok({}) :
    ok({ muted: false, archived: false, pinned: false, disappearingSeconds: 0 });
  return ok({});
};

// A visit that came from the floating window's "Open in WhatsApp Remote": the page and window it left.
if (new URLSearchParams(location.search).get('from') === 'bubble') sessionStorage.setItem('operator-console.native-ui.bubble-return.v1',
  JSON.stringify({ path: '/chats?runtimeBindingId=mara&chatId=walk-sat%40g.us', label: 'Chats', runtimeBindingId: 'mara', overlay: { x: 980, y: 140, width: 398, height: 760, minimized: false, layout: 'phone' } }));

createRoot(document.getElementById('root')!).render(
  <AppearanceProvider app="wabp-console" theme={window.fixtureTheme ?? 'light'}>
    <Application>
      <OperatorEditActivityProvider>
        <BrowserRouter><FixtureRuntime /></BrowserRouter>
      </OperatorEditActivityProvider>
    </Application>
  </AppearanceProvider>
);

function FixtureRuntime() {
  const [selected, setSelected] = React.useState(new URLSearchParams(location.search).get('runtimeBindingId') ?? 'mara');
  const runtimeContext: any = { state: { bots, counts: { total: bots.length, running: bots.filter(bot => bot.running).length } }, selectedRuntimeBindingId: selected, setSelectedRuntimeBindingId: setSelected, reload: async () => { }, loading: false };
  return <AccountContextProvider pages={pages} runtimeContext={runtimeContext} refreshKey={0} onAuthLost={authLost}>{selectedRuntime =>
    <OperatorLayout manifest={manifest} pages={pages} runtimeContext={selectedRuntime} refresh={() => { }} logout={() => { }}><WhatsAppWebOverlayProvider runtimeContext={selectedRuntime} pages={pages}><ChatNotificationOwner.Provider value={livePreview === 'preferences' ? 'fixture:operator' : ''}><Routes>
      <Route path="*" element={<PageRouter canAggregate={Boolean(livePreview || headerPhase)} manifest={manifest} pages={pages} refreshKey={0} runtimeContext={selectedRuntime} onAuthLost={authLost} />} />
    </Routes></ChatNotificationOwner.Provider></WhatsAppWebOverlayProvider></OperatorLayout>}</AccountContextProvider>;
}
