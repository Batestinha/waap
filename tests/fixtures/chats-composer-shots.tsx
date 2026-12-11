// Offline screenshots of the Chats composer (USER 12-11). Sample data only (invented names); no server, no WhatsApp.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App, ConfigProvider } from 'antd';
import { consoleTheme } from '../../src/platform/operatorConsole/client/src/app/consoleTheme';
import { WhatsAppWebOverlayProvider } from '../../src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { AccountContextProvider } from '../../src/platform/operatorConsole/client/src/app/AccountContext';
import { OperatorLayout } from '../../src/platform/operatorConsole/client/src/layout/OperatorLayout';
import { PageRouter } from '../../src/platform/operatorConsole/client/src/app/routes';
import { workspacePresentation } from '../../src/platform/operatorConsole/workspacePresentation';
import { filterInbox, pageInbox, sortInbox, type CrewInbox, type InboxChat, type InboxItem } from '../../src/platform/operatorConsole/crewInboxContract';
import type { ChatServing } from '../../src/platform/operatorConsole/chatServingContract';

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
  { id: 'whatsapp-web', path: '/platform/whatsapp-web', title: 'Native UI', navLabel: 'Native UI', renderer: 'whatsAppWeb', runtimeContext: 'single-required' }
].map((page, order) => ({ order, description: '', ...page }));
const pages: any = workspacePresentation({ id: 'fixture', pages: raw } as any).pages;
const manifest: any = { product: { name: 'WABP', version: 'fixture' }, modules: [{ id: 'fixture', pages, actions: [] }], navigation: {} };
const BIG = [['ria', 'Ria'], ['tome', 'Tomé'], ['vera', 'Vera'], ['luis', 'Luís'], ['nuno', 'Nuno'], ['iris', 'Íris']] as const;
const bots = [
  { runtimeBindingId: 'mara', label: 'Mara', whatsAppSessionId: 'mara', whatsAppAccountId: 'mara', whatsAppAccountDisplayName: 'Mara', running: true, crew: { role: 'employer', crewId: 'crew-1', employerBindingId: 'mara' } },
  { runtimeBindingId: 'gil', label: 'Gil', whatsAppSessionId: 'gil', whatsAppAccountId: 'gil', whatsAppAccountDisplayName: 'Gil', running: true, crew: { role: 'worker', crewId: 'crew-1', employerBindingId: 'mara' } },
  { runtimeBindingId: 'desk', label: 'Helpdesk', whatsAppSessionId: 'desk', whatsAppAccountId: 'desk', whatsAppAccountDisplayName: 'Helpdesk', running: false },
  ...BIG.map(([id, name], index) => ({ runtimeBindingId: id, label: name, whatsAppSessionId: id, whatsAppAccountId: id, whatsAppAccountDisplayName: name, running: index !== 4,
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
    group('walk-news@g.us', 'Walking club', { role: 'announcement', members: 214, parentId: 'walk-root@g.us', ...withMsgs(30, 120, 'Mara', 'Saturday: meet at 9:00 at the station') }),
    group('walk-sat@g.us', 'Saturday walks', { role: 'linked', members: 88, parentId: 'walk-root@g.us', ...withMsgs(0.4, 2771, 'Rita Alves', 'Can someone bring the map?') }),
    group('walk-sun@g.us', 'Sunday hikes', { role: 'linked', members: 61, parentId: 'walk-root@g.us', ...withMsgs(5, 640, 'Tomás', 'Photos from today 📷') }),
    group('walk-trail@g.us', 'Trail runners', { role: 'linked', members: 27, parentId: 'walk-root@g.us', bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: true, acts: false }], ...withMsgs(26, 210, 'Gil', 'Route for Thursday is up') }),
    group('walk-cars@g.us', 'Car sharing', { role: 'adopted', members: 35, parentId: 'walk-root@g.us', bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: false, acts: false }], ...withMsgs(72, 98, 'Paula', 'Two seats from Sintra') })
  ],
  former: [
    { label: 'Retired', pluginId: 'Community Governor', chats: [group('walk-w25@g.us', 'Winter walks 2025', { former: true, dismantled: true, departure: 'dismantled', bots: [{ bindingId: 'mara', present: false, acts: false, departure: 'dismantled' }, { bindingId: 'gil', present: false, acts: false, departure: 'left' }], ...withMsgs(900, 1203, 'Mara', 'This group closes today. Thank you all!') })] },
    { label: 'Former groups', chats: [group('walk-photo@g.us', 'Photo corner', { former: true, departure: 'left', bots: [{ bindingId: 'mara', present: false, acts: false, departure: 'left' }, { bindingId: 'gil', present: false, acts: false, departure: 'left' }], ...withMsgs(400, 77, 'Rui', 'Moving to the main group') })] }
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
  { type: 'chat', chat: person('351910000412', 'Ana Ribeiro', { bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: true, acts: true }], ...withMsgs(1, 44, 'Ana Ribeiro', 'Thanks! See you Saturday') }) },
  { type: 'chat', chat: person('351910000733', 'Rui Costa', { bots: [{ bindingId: 'mara', present: true, acts: true }, { bindingId: 'gil', present: false, acts: true }], ...withMsgs(8, 7, 'Mara', 'Your place on Sunday is confirmed') }) },
  { type: 'chat', chat: person('351910000158', 'Eva Lopes') },
  { type: 'chat', chat: person('351910000901', 'Bruno Matos') },
  { type: 'chat', chat: person('351910000222', 'Carla Dias', { defaultSender: 'gil', bots: [{ bindingId: 'mara', present: false, acts: true }, { bindingId: 'gil', present: true, acts: true }], ...withMsgs(20, 3, 'Gil', 'Here is the link to the form') }) },
  { type: 'chat', chat: person('351910000310', 'Duarte Silva') },
  { type: 'chat', chat: person('351910000555', 'Inês Rocha') }
];
const inboxBots = [{ bindingId: 'mara', name: 'Mara', standing: 'employer' as const }, { bindingId: 'gil', name: 'Gil', standing: 'worker' as const }];
const allChats = items.flatMap(item => item.type === 'chat' ? [item.chat] : [item.community.root, ...item.community.children, ...item.community.former.flatMap(g => g.chats)]);
function inbox(body: any): CrewInbox {
  if (body.crewId === 'desk') return { crewId: 'desk', bots: [{ bindingId: 'desk', name: 'Helpdesk', standing: 'solo' }], items: [], total: 0, nextCursor: null, counts: { people: 0, communities: 0, groups: 0, fixtures: 0, former: 0 } };
  if (body.crewId === 'crew-2') {
    const crew2 = sortInbox(filterInbox(items.filter(item => item.type === 'chat'), body), body.sort ?? 'recent');
    return { crewId: 'crew-2', bots: BIG.map(([bindingId, name], index) => ({ bindingId, name, standing: index ? 'worker' as const : 'employer' as const })),
      items: crew2, total: crew2.length, nextCursor: null, counts: { people: 7, communities: 0, groups: 2, fixtures: 0, former: 1 } };
  }
  const filtered = sortInbox(filterInbox(items, body), body.sort ?? 'recent');
  const paged = pageInbox(filtered, body);
  const focusChat = body.chatId ? allChats.find(c => c.id === body.chatId) : body.unitId ? allChats.find(c => c.unitId === body.unitId && c.kind === 'community') : undefined;
  const community = focusChat ? [walking, test].find(c => [c.community.root, ...c.community.children].some(x => x.id === focusChat.id))?.community : undefined;
  return { crewId: 'crew-1', bots: inboxBots, items: paged.items, total: filtered.length, nextCursor: paged.nextCursor,
    counts: { people: 7, communities: 2, groups: 2, fixtures: 2, former: 3 }, ...(focusChat ? { focus: { chat: focusChat, community } } : {}) };
}
const profile = (id: string, name: string, source: any, via?: string) => ({ id, name, source, ...(via ? { via } : {}) });
function serving(body: any): ChatServing {
  const chat = allChats.find(c => c.id === body.chatId);
  const personal = chat?.kind === 'personal';
  const helpdesk = { key: 'desk', crewId: null, name: 'Helpdesk', solo: true, members: [{ bindingId: 'desk', name: 'Helpdesk', standing: 'solo' as const, present: true, acts: true, standsAside: false,
    profiles: [profile('p-help', 'Helpdesk', personal ? 'private' : 'direct')], language: { code: 'en', source: 'account' as const } }] };
  if (personal) return { chatId: body.chatId, kind: 'person', identityId: 'ana', fixture: { fixture: false, reason: null, source: null }, crews: [
    { key: 'crew-1', crewId: 'crew-1', name: 'Mara + Gil', solo: false, distribution: 'crewOrder', members: [
      { bindingId: 'mara', name: 'Mara', standing: 'employer', present: true, acts: true, standsAside: false, language: { code: 'pt', source: 'person' },
        profiles: [profile('p-walk', 'Walking club', 'community', 'Walking club'), profile('p-trail', 'Trail runners', 'community', 'Walking club'), profile('p-book', 'Book club', 'group', 'Book club')],
        choices: [{ pluginId: 'official.event-manager', label: 'Walking club · Trail runners', expiresAt: '2026-12-12T12:40:00Z' }] },
      { bindingId: 'gil', name: 'Gil', standing: 'worker', present: true, acts: true, standsAside: false, language: { code: 'pt', source: 'person' },
        profiles: [profile('p-walk', 'Walking club', 'community', 'Walking club'), profile('p-quiet', 'Quiet helper', 'private')] }] }, helpdesk] };
  return { chatId: body.chatId, kind: chat?.kind === 'community' ? 'community' : 'group',
    unit: chat?.unitId === 'u-test' || chat?.parentId === 'test-root@g.us' ? { id: 'u-test', kind: 'COMMUNITY', name: 'Test community B', origin: 'ROOT', rootChatId: 'test-root@g.us' }
      : { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', origin: chat?.kind === 'community' ? 'ROOT' : 'GOVERNOR_DERIVED', rootChatId: 'walk-root@g.us' },
    fixture: chat?.fixture ? { fixture: true, reason: 'marked', source: 'operator' } : { fixture: false, reason: null, source: null },
    crews: [{ key: 'crew-1', crewId: 'crew-1', name: 'Mara + Gil', solo: false, distribution: 'synergetic', members: [
      { bindingId: 'mara', name: 'Mara', standing: 'employer', present: true, acts: true, standsAside: false, language: { code: 'pt', source: 'profile' },
        profiles: [profile('p-walk', 'Walking club', 'community')] },
      { bindingId: 'gil', name: 'Gil', standing: 'worker', present: true, acts: body.chatId !== 'walk-trail@g.us', standsAside: body.chatId === 'walk-trail@g.us', language: { code: 'pt', source: 'profile' },
        profiles: body.chatId === 'walk-trail@g.us' ? [] : [profile('p-quiet', 'Quiet helper', 'direct')] }] },
      ...(body.chatId === 'walk-sat@g.us' ? [{ ...helpdesk, members: [{ ...helpdesk.members[0]!, profiles: [profile('p-help', 'Helpdesk', 'direct')] }] }] : [])] };
}
function surfaces(chatId: string) {
  const chat = allChats.find(c => c.id === chatId);
  const group = chat?.kind !== 'personal';
  const em = { pluginId: 'official.event-manager', pluginName: 'Event Manager' };
  const weather = { pluginId: 'official.weather', pluginName: 'Weather' };
  const news = { pluginId: 'official.bot-news', pluginName: 'Bot News' };
  const governor = { pluginId: 'official.community-governor', pluginName: 'Community Governor' };
  return { chatId, runtimeBindingId: 'mara', profileId: 'p-walk',
    composerTools: [
      { ...em, id: 'event', label: 'Event from this profile', description: 'Next outing, with place and reminders', icon: 'calendar',
        input: { type: 'object', properties: { day: { type: 'enum', label: 'Day', required: true, enum: [{ value: 'sat', label: 'Saturday 13 Dec' }, { value: 'sun', label: 'Sunday 14 Dec' }] },
          place: { type: 'string', label: 'Meeting point', required: true } } }, defaults: { day: 'sat', place: 'Sintra station' } },
      ...(group ? [{ ...em, id: 'rsvp', label: 'Who is coming?', description: 'A poll for the next event', icon: 'list-checks', input: { type: 'object', properties: {} } }] : []),
      { ...weather, id: 'forecast', label: 'Forecast', description: 'Weather for a place and day', icon: 'cloud-sun',
        input: { type: 'object', properties: { place: { type: 'string', label: 'Place', required: true }, day: { type: 'enum', label: 'Day', enum: [{ value: 'today', label: 'Today' }, { value: 'sat', label: 'Saturday' }] } } },
        defaults: { place: 'Sintra', day: 'sat' } },
      ...(group ? [{ ...news, id: 'digest', label: 'Member news digest', description: 'This week in the group', icon: 'newspaper', input: { type: 'object', properties: {} } }] : [])
    ],
    settingsSections: group ? [
      { ...em, id: 'events', title: 'Group events', placement: 'own', order: 1, description: 'Events this group gets from the Walking club profile.',
        rows: [{ label: 'Next event', value: 'Saturday walk · 13 Dec, 09:00', hint: 'Sintra station' }, { label: 'Reminders', value: 'Day before, 18:00' }, { label: 'Calendar', value: '4 events this month' }],
        links: [{ label: 'Open in Bot Profiles', href: '/settings/bot-profiles?scopeId=p-walk&runtimeBindingId=mara' }] },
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
const cell = (profileValue: any, extra = {}) => ({ present: true, standsAside: false, acts: true, profile: profileValue, departure: null, ...extra });
const walk = { id: 'p-walk', name: 'Walking club', follows: true };
const unitDetail = { unit: { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', rootChatId: 'walk-root@g.us', fixture: false },
  bots: [{ bindingId: 'mara', name: 'Mara', standing: 'employer' }, { bindingId: 'gil', name: 'Gil', standing: 'worker' }],
  chats: walking.community.children.map(c => ({ chatId: c.id, displayName: c.title, origin: c.role === 'adopted' ? 'GOVERNOR_ADOPTED' : 'GOVERNOR_DERIVED', members: c.members ?? 0,
    cells: { mara: cell(walk), gil: c.id === 'walk-trail@g.us' ? cell(null, { standsAside: true, acts: false }) : cell({ id: 'p-quiet', name: 'Quiet helper', follows: false }) },
    distribution: null, former: false, dismantled: null, fixture: { fixture: false, reason: null, source: null } })),
  layout: { mara: [{ botProfileId: 'p-walk', name: 'Walking club', chats: ['Walking club', 'Saturday walks', 'Sunday hikes', 'Trail runners', 'Car sharing'] }],
    gil: [{ botProfileId: 'p-walk', name: 'Walking club', chats: ['Walking club'] }, { botProfileId: 'p-quiet', name: 'Quiet helper', chats: ['Saturday walks', 'Sunday hikes', 'Car sharing'] }] },
  plugins: [{ pluginId: 'official.event-manager', profiles: ['Walking club'] }, { pluginId: 'official.weather', profiles: ['Walking club', 'Quiet helper'] }],
  members: { total: 214, admins: 6, inSeveralChats: 97 }, roles: [{ role: 'organiser', people: 4 }, { role: 'moderator', people: 2 }] };
const picture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAD0lEQVR4nGNgyPREIGQOAEYiBZHhm6FNAAAAAElFTkSuQmCC';
const transcript = `<!doctype html><meta charset="utf-8"><style>body{font:14px system-ui;background:#0b1410;color:#e8efe9;margin:0;padding:16px}
.m{max-width:420px;margin:8px 0;padding:8px 12px;border-radius:10px;background:#1c2e25}.m.me{margin-left:auto;background:#1f5240}.a{color:#58c59d;font-size:12px}.t{color:#93ab9f;font-size:11px;margin-left:8px}</style>
<div class="m"><span class="a">Rita Alves</span><span class="t">11:02</span><div>Can someone bring the map?</div></div>
<div class="m"><span class="a">Tomás</span><span class="t">11:05</span><div>I have one from last time 🗺️</div></div>
<div class="m me"><span class="a">Mara</span><span class="t">11:09</span><div>Saturday: meet at 9:00 at the station. Forecast: sun, 14 °C.</div></div>`;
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
  const accounts = [['mara', 'Mara'], ['gil', 'Gil'], ['desk', 'Helpdesk'], ...BIG].map(([id, name]) => ({ whatsAppAccountId: id, displayName: name, appType: 'personal', profilePictureUrl: portrait(id!),
    phoneNumber: null, wid: id, formattedPhoneNumber: null, sessionIds: [id], providerLinks: [] }));
  const runtimes = accounts.map(({ whatsAppAccountId: id }) => ({ runtimeBindingId: id, whatsAppAccountId: id, whatsAppSessionId: id, whatsAppSessionState: 'READY',
    whatsAppSessionWid: id, whatsAppSessionLastReadyAt: null, settings: { waPrimaryTransportProvider: 'whatsmeow' }, bot: { running: id !== 'desk' && id !== 'nuno' } }));
  return { accounts, runtimes, sessions: [], transportProviders: [], launcher: {} };
})();
(window as any).fetch = async (url: string, opts: any = {}) => {
  const u = new URL(String(url), location.origin), path = u.pathname, body = opts.body ? JSON.parse(opts.body) : {};
  const ok = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  if (path === '/api/v1/accounts') return ok(accountsData);
  if (path.includes('/notifications')) return ok({ unread: 0, active: 0, actionable: 0, notifications: [] });
  if (path === '/api/v1/scopes/list') return ok([{ id: 'p-walk', name: 'Walking club' }, { id: 'p-quiet', name: 'Quiet helper' }, { id: 'p-trail', name: 'Trail runners' }]);
  const action = path.startsWith('/api/v1/operator-console/actions/') ? path.split('/').pop() : null;
  if (action === 'crew.inbox') return ok({ result: inbox(body) });
  if (action === 'chat.serving') return ok({ result: serving(body) });
  if (action === 'unit.detail') return ok({ result: unitDetail });
  if (path === '/api/v1/operator-console/chat-surfaces') return ok(surfaces(u.searchParams.get('chatId') ?? ''));
  if (path === '/api/v1/operator-console/chat-surfaces/draft') return ok(draft(body));
  if (path === '/api/v1/chat/archive/view') return ok({ schemaVersion: 1, html: transcript, total: 3, pageInfo: { nextCursor: null, hasNextPage: false } });
  if (path === '/api/v1/chat/archive/messages') return ok({ items: [] });
  if (path === '/api/v1/groups/tree') return ok({ ok: true, groups: [], communities: [], standaloneGroups: [], orphanChildGroups: [], bindings: [], selectedBinding: null, lifecycle: [], historicalRelationships: [] });
  if (path.startsWith('/api/v1/groups/') && path.endsWith('/live')) return ok({ status: null, metadata: { displayName: 'Saturday walks', raw: { description: 'Walks every Saturday. Meeting points in the pinned message.' } },
    participants: Array.from({ length: 88 }, (_, i) => ({ wid: `p${i}@s.whatsapp.net`, isAdmin: i < 3 })), nativeControls: { targetKind: 'community_child', controls: [], role: { evidence: [] } } });
  if (path === '/api/v1/whatsapp/contacts') return ok({ rows: [] });
  if (path === '/api/v1/whatsapp/delivery') return ok([]);
  if (path === '/api/v1/whatsapp/native-capabilities') return ok({ controls: [] });
  if (path === '/api/v1/whatsapp/capabilities') return ok({ mentionOptions: [], refreshIntervalMs: 60000, canSend: true, messageKinds: ['text', 'media', 'document', 'poll', 'event', 'location', 'contacts'],
    attachmentControls: [{ key: 'media', label: 'Photo or video' }, { key: 'document', label: 'Document' }, { key: 'poll', label: 'Poll' }, { key: 'event', label: 'Event' }, { key: 'location', label: 'Location' }, { key: 'contacts', label: 'Contact' }],
    chatActions: true, contactActions: true });
  if (path === '/api/v1/whatsapp/native-controls') return ok({ controls: [] });
  if (path === '/api/v1/whatsapp-web/status') return ok(webStatus);
  if (path === '/api/v1/whatsapp-web/compatibility-target') return ok({ targets: [] });
  if (path === '/api/v1/whatsapp-web/compatibility') return ok({ installed: { revision: 'c3a4f1e09b2d7a55', consoleRevision: null } });
  if (path.startsWith('/api/v1/primary-device/workspace-link')) return ok({ link: null });
  if (path === '/api/v1/whatsapp/chat-actions') return ok({ muted: false, archived: false, pinned: false, disappearingSeconds: 0 });
  return ok({});
};

const webStatus = { state: 'running', running: true, starting: false, whatsAppSessionId: 'mara', activeWhatsAppSessionId: 'mara', viewerCount: 1, controllerViewerId: null,
  interactiveSurface: null, lastFrameAt: new Date(Date.now() - 4000).toISOString(), lastError: null, url: 'https://web.whatsapp.com/', title: 'WhatsApp',
  profilePath: '/app/data/operator-console-whatsapp-web/mara', expectedAccountWid: '351910000101@s.whatsapp.net', expectedAccountPhoneNumber: '+351 910 000 101',
  observedWid: '351910000101@s.whatsapp.net', identityStatus: 'matched', settings: { overlayEnabled: true, defaultMode: 'view_only' }, display: 'web',
  choices: { primary: { open: false, view: true, interact: true, recommended: false, notice: null }, linkedDevice: { open: true, view: true, interact: true, recommended: true, notice: null } } };
// A visit that came from the floating window's "Open in Native UI": the page and window it left.
if (new URLSearchParams(location.search).get('from') === 'bubble') sessionStorage.setItem('operator-console.native-ui.bubble-return.v1',
  JSON.stringify({ path: '/chats?runtimeBindingId=mara&chatId=walk-sat%40g.us', label: 'Chats', runtimeBindingId: 'mara', overlay: { x: 980, y: 140, width: 398, height: 760, minimized: false, layout: 'phone' } }));

createRoot(document.getElementById('root')!).render(<ConfigProvider theme={consoleTheme}><App><BrowserRouter>
  <FixtureRuntime /></BrowserRouter></App></ConfigProvider>);

function FixtureRuntime() {
  const [selected, setSelected] = React.useState(new URLSearchParams(location.search).get('runtimeBindingId') ?? 'mara');
  const runtimeContext: any = { state: { bots, counts: { total: bots.length, running: bots.filter(bot => bot.running).length } }, selectedRuntimeBindingId: selected, setSelectedRuntimeBindingId: setSelected, reload: async () => { }, loading: false };
  return <AccountContextProvider pages={pages} runtimeContext={runtimeContext} refreshKey={0} onAuthLost={() => { }}>{selectedRuntime =>
    <OperatorLayout manifest={manifest} pages={pages} runtimeContext={selectedRuntime} refresh={() => { }} logout={() => { }}><WhatsAppWebOverlayProvider runtimeContext={selectedRuntime} pages={pages}><Routes>
      <Route path="*" element={<PageRouter manifest={manifest} pages={pages} refreshKey={0} runtimeContext={selectedRuntime} onAuthLost={() => { }} />} />
    </Routes></WhatsAppWebOverlayProvider></OperatorLayout>}</AccountContextProvider>;
}
