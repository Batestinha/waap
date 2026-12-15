import './conversation-adwaita.css';
import { inboxListSearch } from '../../app/paths';
import { HeaderSlot, useHeaderSlot } from '../../layout/HeaderSlots';
import { PageActions } from '../../components/PageActions';
import { PluginAttribution } from '../../components/PluginContribution';
import { ChatPanelsContext, InlinePanel, integratedPages, type PanelHost } from './ChatPanels';
import { clearPeopleFilters, namedProfiles } from '../../components/PeopleFilters';
import { resolveChatSender } from './chatSender';
import { PanelTabs } from '../../components/modern';
import { sessionDrafts } from '../../app/sessionDrafts';
import { useMessageMenu, type ReplySelection } from "./useMessageMenu";
import { ConversationAvatar, ConversationSplitPane, useConversationSplit } from "@topomare/archive-ui";
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { AdwaitaHeaderBar, AdwaitaStatusPage, Alert, App, Button, Dropdown, Input, List, Select, SkinLabel, Space, Typography, useSkin } from '@m3/ui';
import { Archive, ArrowLeft, Check, ChevronDown, ChevronRight, Ellipsis, MessageCircle, Plus, Settings, UserRound, Users, RefreshCw } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useDirectoryRead, useOptionalPageData } from '../../app/hooks';
import { api, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { ArchivePage } from '../archive/ArchivePage';
import { createArrivalSignal } from './arrivalSignal';
import { CreateCommunityChildGroupDrawer, CreateCommunityDrawer, CreateGroupDrawer, GroupDetailWorkspace, groupSelectionForChatId, type GroupTreeState } from '../groups/GroupsPage';
import { ContactSettingsPanel } from './ContactsPage';
import { ConversationSettings } from './ConversationSettings';
import { MessageComposer } from './MessageComposer';
import { NewConversationDialog } from './NewConversationDialog';
import { SyncChatsAndContacts } from './SyncChatsAndContacts';
import { groupDeparture, readableChatTitle, type ConversationEntry } from './conversationDirectory';
import { ChatList, type ChatListFilters } from './ChatList';
import { pluginSettingsPages, wabpSettingsPages, type ServingPaths } from './ChatServing';
import type { ChatSurfaces } from '../../../../chatSurfacesContract';
import { pagePath, useCrew } from '../crew/crewModel';
import type { CrewInbox, InboxChat, InboxCommunity, InboxItem, InboxSort } from '../../../../crewInboxContract';
import type { ChatServing } from '../../../../chatServingContract';

const SORT_KEY = 'wabp-chat-list-sort';
const SORTS: InboxSort[] = ['recent', 'az', 'za', 'messages', 'size', 'oldest'];
/** Old links: the chat's "WhatsApp settings" and "Bot Profile" panels are its Settings now (USER 12-11). */
const PANEL_ALIASES: Record<string, { panel: string; info?: string }> = { whatsapp: { panel: 'settings' }, scope: { panel: 'settings', info: 'bots' } };

function inboxChats(items: InboxItem[]): Array<{ chat: InboxChat; community?: InboxCommunity }> {
  return items.flatMap(item => item.type === 'chat' ? [{ chat: item.chat }] : [
    { chat: item.community.root, community: item.community },
    ...item.community.children.map(chat => ({ chat, community: item.community })),
    ...item.community.former.flatMap(group => group.chats.map(chat => ({ chat, community: item.community })))
  ]);
}

function entryOf(chat: InboxChat): ConversationEntry {
  return { id: chat.id, title: chat.title, kind: chat.kind, parentId: chat.parentId, parentName: chat.parentName, avatarDataUrl: chat.avatarDataUrl,
    lastMessage: chat.lastMessage, messageCount: chat.messageCount, lastMessageAt: chat.lastMessageAt, dismantled: chat.dismantled,
    departure: chat.departure === 'dismantled' ? undefined : chat.departure, ignored: chat.ignored, aliases: chat.aliases,
    searchText: `${chat.title} ${chat.phone ?? ''} ${chat.id}` };
}

/**
 * Chats (USER 12-11): one crew-wide composer. The list is the crew's inbox and contact list at once; an open chat is
 * read and answered as one crew bot ("Send as"), and its Settings show WhatsApp's own settings, then WABP's (who serves
 * the chat, read only) and the plugins'.
 */
export function ConversationsPage(props: RoutedPageProps) {
  const { message, modal } = App.useApp();
  const { skin } = useSkin();
  const split = useConversationSplit();
  const phoneAppBar = Boolean(useHeaderSlot('detailHeading')) && !split;
  const crew = useCrew(props);
  const crewId = crew?.crewId ?? '';
  const employer = crew?.bindingId ?? '';
  const [params, setParams] = useSearchParams();
  const lastChatKey = 'inbox/' + crewId;
  const explicitChat = params.get('chatId');
  const unitId = params.get('unit') ?? '';
  const chatId = explicitChat ?? (params.get('inbox') === 'list' || unitId ? '' : sessionDrafts.get(lastChatKey));
  useEffect(() => {
    if (!crewId) return;
    if (explicitChat) sessionDrafts.set(lastChatKey, explicitChat);
    else if (!params.has('inbox') && !unitId) {
      const next = new URLSearchParams(params);
      if (chatId) next.set('chatId', chatId); else next.set('inbox', 'list');
      setParams(next, { replace: true });
    }
  }, [explicitChat, crewId, lastChatKey, chatId, unitId, params, setParams]);
  // Old panel names in links become Settings.
  useEffect(() => {
    const alias = PANEL_ALIASES[params.get('panel') ?? ''];
    if (!alias) return;
    const next = new URLSearchParams(params);
    next.set('panel', alias.panel);
    if (alias.info && !next.has('info')) next.set('info', alias.info);
    setParams(next, { replace: true });
  }, [params, setParams]);

  const update = (changes: Record<string, string>, replace = false, drop: string[] = []) => {
    const next = new URLSearchParams(params);
    for (const key of drop) next.delete(key);
    for (const [key, value] of Object.entries(changes)) if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace });
  };
  const panel = PANEL_ALIASES[params.get('panel') ?? '']?.panel ?? params.get('panel') ?? 'chat';
  const query = params.get('query') ?? '';
  const [search, setSearch] = useState(query.trim());
  useEffect(() => { const timer = window.setTimeout(() => setSearch(query.trim()), 250); return () => window.clearTimeout(timer); }, [query]);
  const storedSort = (() => { try { return localStorage.getItem(SORT_KEY) ?? ''; } catch { return ''; } })();
  const sortParam = params.get('sort') ?? storedSort;
  const filters: ChatListFilters = {
    filter: params.get('filter') ?? 'all',
    sort: (SORTS.includes(sortParam as InboxSort) ? sortParam : 'recent') as InboxSort,
    fixtures: params.get('fixtures') ?? 'both', when: params.get('when') ?? 'both', state: params.get('state') ?? '',
    savedBy: params.get('savedBy') ?? '', inboundTo: params.get('inboundTo') ?? '', profileSource: params.get('profileSource') ?? '', profileId: params.get('profileId') ?? ''
  };
  const setFilters = (changes: Partial<ChatListFilters>) => {
    if (changes.filter && !['all', 'people'].includes(changes.filter)) changes = { ...changes, ...clearPeopleFilters };
    if (changes.sort) { try { localStorage.setItem(SORT_KEY, changes.sort); } catch { /* storage may be unavailable */ } }
    update(Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, key === 'filter' && value === 'all' ? '' : String(value)])), true);
  };

  // The list: the crew's inbox, filtered, sorted and paged by the server; "Show more" appends the next page.
  const listInput = crewId ? { crewId, ...(search ? { query: search } : {}), filter: filters.filter, sort: filters.sort, fixtures: filters.fixtures,
    when: filters.when, ...Object.fromEntries((['state', 'savedBy', 'inboundTo', 'profileSource', 'profileId'] as const)
      .filter(key => filters[key]).map(key => [key, filters[key]])) } : null;
  const listKey = JSON.stringify(listInput);
  const [cursor, setCursor] = useState('');
  const [earlier, setEarlier] = useState<InboxItem[]>([]);
  useEffect(() => { setCursor(''); setEarlier([]); }, [listKey]);
  const page = useDirectoryRead<CrewInbox>('crew.inbox', listInput && { ...listInput, ...(cursor ? { cursor } : {}) }, props.refreshKey, props.onAuthLost);
  const inbox = page.data ? { ...page.data, items: [...earlier, ...page.data.items] } : null;
  const loaded = useMemo(() => inboxChats(inbox?.items ?? []), [inbox]);
  const inList = loaded.find(row => row.chat.id === chatId || row.chat.aliases?.includes(chatId));
  // A chat or community named in the URL but not on the loaded pages (or filtered out) is read on its own.
  const focus = useDirectoryRead<CrewInbox>('crew.inbox', crewId && ((chatId && !inList && page.data) || unitId)
    ? { crewId, pageSize: 1, ...(unitId ? { unitId } : { chatId }) } : null, props.refreshKey, props.onAuthLost);
  useEffect(() => {
    const root = focus.data?.focus?.chat.id;
    if (unitId && root) update({ chatId: root, unit: '' }, true);
  }, [unitId, focus.data?.focus?.chat.id]);
  const found = inList ?? (focus.data?.focus ? { chat: focus.data.focus.chat, community: focus.data.focus.community } : undefined);
  const bots = inbox?.bots ?? focus.data?.bots ?? [];
  const selected: InboxChat | null = found?.chat ?? (chatId ? { id: chatId, kind: chatId.endsWith('@g.us') ? 'group' : 'personal', title: chatId,
    lastMessageAt: null, messageCount: 0, bots: bots.map(bot => ({ bindingId: bot.bindingId, present: !chatId.endsWith('@g.us'), acts: true })),
    fixture: false, former: false, dismantled: false, ignored: false } : null);

  // Send as: the bot that reads and answers this chat. A group needs a bot in it; any crew bot can write to a person.
  const senderMemoryKey = `chats-as/${crewId}/${chatId}`;
  const { senders, sendAs, reader, reason } = resolveChatSender(bots, selected, employer,
    params.get('as') ?? '', sessionDrafts.get(senderMemoryKey));
  const setSendAs = (bindingId: string) => { sessionDrafts.set(senderMemoryKey, bindingId); update({ as: bindingId }, true); };
  const senderName = bots.find(bot => bot.bindingId === sendAs)?.name ?? '';

  const [reply, setReply] = useState<ReplySelection | null>(null);
  const [messageRevision, setMessageRevision] = useState(0);
  const [sharedContact, setSharedContact] = useState<{ chatId: string; name: string; phone: string }>();
  const [dialog, setDialog] = useState<{ kind: string; bindingId: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyHeaderTarget, setHistoryHeaderTarget] = useState<HTMLDivElement | null>(null);
  const archiveHost = useRef<HTMLDivElement>(null);
  const arrivals = useMemo(createArrivalSignal, []);
  useEffect(() => { setReply(null); }, [chatId, sendAs]);

  const options = asRecord(props.page.rendererOptions);
  const paths: ServingPaths = {
    roster: stringValue(options.rosterPath, pagePath(props, 'crews', '/bot/crews')),
    profiles: stringValue(options.sharedSettingsPath, '/settings/bot-profiles'),
  };
  const isGroup = Boolean(selected && selected.kind !== 'personal');
  const settingsOpen = panel === 'settings';
  const groups = useOptionalPageData<GroupTreeState>(reader && (isGroup || dialog) ? withQueryParams('/api/v1/groups/tree', { runtimeBindingId: reader, includeInactive: true }) : null, props.refreshKey, props.onAuthLost);
  const contacts = useOptionalPageData<{ rows: JsonRecord[] }>(reader && settingsOpen && selected?.kind === 'personal' ? withQueryParams('/api/v1/whatsapp/contacts', { runtimeBindingId: reader }) : null, props.refreshKey, props.onAuthLost);
  const nativeCatalog = useOptionalPageData<{ controls: Parameters<typeof GroupDetailWorkspace>[0]['nativeCatalogControls'] }>(reader && settingsOpen && isGroup ? withQueryParams('/api/v1/whatsapp/native-controls', { runtimeBindingId: reader }) : null, props.refreshKey, props.onAuthLost);
  const serving = useDirectoryRead<ChatServing>('chat.serving', crewId && chatId && settingsOpen ? { crewId, chatId } : null, props.refreshKey, props.onAuthLost);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const profileList = useOptionalPageData<JsonRecord[]>(employer && (filtersOpen || dialog || filters.profileId || params.get('filters')) ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId: employer }) : null, props.refreshKey, props.onAuthLost);
  const profileOptions = namedProfiles(profileList.data);
  const selectedGroup = groups.data && isGroup ? groupSelectionForChatId(groups.data, chatId) : null;
  // A directory opened here needs one live lookup. Inbox polling reads stored rows without querying WhatsApp again.
  const communityDirectory = useOptionalPageData<{ linkedGroups?: Array<{ chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean }> }>(
    reader && selected?.kind === 'community' && panel === 'chat' ? withQueryParams(`/api/v1/groups/${encodeURIComponent(chatId)}/live`, { runtimeBindingId: reader }) : null,
    0, props.onAuthLost);
  const contact = contacts.data?.rows.find(row => row.wid === chatId || row.chatId === chatId || asArray(row.aliases).includes(chatId));
  const reload = () => { setEarlier([]); setCursor(''); page.reload(); groups.reload(); communityDirectory.reload(); serving.reload(); };

  const entries = useMemo(() => loaded.map(row => entryOf(row.chat)), [loaded]);
  const select = (id: string) => {
    update({ chatId: id }, false, ['inbox', 'panel', 'focusMessage', 'messageId', 'messageSnapshot', 'mediaSnapshot', 'info', 'unit']);
  };
  const showList = () => setParams(inboxListSearch(params));
  const selectPanel = (value: string) => update({ panel: value }, false, ['pluginSection', 'linkedPlugin', 'linkedTool', 'linkedPlacement', 'info']);
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [recipientQuery, setRecipientQuery] = useState('');
  // Search across the crew independently of the current list's filters and pagination.
  const recipients = useDirectoryRead<CrewInbox>('crew.inbox', creatingConversation && crewId
    ? { crewId, ...(recipientQuery ? { query: recipientQuery } : {}), when: 'current', pageSize: 30 }
    : null, props.refreshKey, props.onAuthLost);
  const recipientChoices = creatingConversation
    ? [...new Map([...inboxChats(recipients.data?.items ?? []), ...loaded]
      .filter(({ chat }) => chat.kind !== 'community' && !chat.former)
      .map(({ chat }) => [chat.id, { id: chat.id, label: readableChatTitle(chat.title, chat.id), phone: chat.phone, aliases: chat.aliases }])).values()]
    : [];
  const newConversation = () => setCreatingConversation(true);
  const shareContact = (name: string, phone: string) => {
    let destination = '';
    modal.confirm({
      title: 'Choose a conversation to share this contact',
      content: <Select aria-label="Destination conversation" placeholder="Choose a conversation" className="full-width" showSearch optionFilterProp="label"
        options={loaded.filter(row => row.chat.kind !== 'community' && !row.chat.former).map(row => ({ value: row.chat.id, label: readableChatTitle(row.chat.title, row.chat.id) }))}
        onChange={value => { destination = value; }} />,
      okText: 'Open composer',
      onOk: () => {
        if (!destination) throw new Error('Choose a destination conversation.');
        setSharedContact({ chatId: destination, name, phone });
        select(destination);
      }
    });
  };
  const join = (bindingId: string) => {
    let inviteLink = '';
    modal.confirm({ title: 'Join a WhatsApp group', content: <Input aria-label="WhatsApp invite link" placeholder="https://chat.whatsapp.com/…" onChange={event => { inviteLink = event.target.value; }}/>, okText: 'Join / request access', onOk: async () => {
      await api('/api/v1/whatsapp/group-join', { method: 'POST', bodyJson: { runtimeBindingId: bindingId, inviteLink, confirm: true } }); reload(); message.success('Join submitted. An administrator may need to approve your request.');
    }});
  };
  const location = useLocation();
  const navigate = useNavigate();
  const archiveManagement = props.manifest.modules.flatMap(module => module.pages)
    .find(page => page.renderer === 'chatArchive' && page.rendererOptions?.management === true);
  // Plugin surfaces follow the profile of the bot that sends here (R2).
  const surfaceBot = sendAs || reader;
  const surfaces = useOptionalPageData<ChatSurfaces>(surfaceBot && selected && !selected.former
    ? withQueryParams('/api/v1/operator-console/chat-surfaces', { runtimeBindingId: surfaceBot, chatId }) : null, props.refreshKey, props.onAuthLost);
  const panelHost: PanelHost = { chatId, runtimeBindingId: surfaceBot, refreshKey: props.refreshKey, onAuthLost: props.onAuthLost,
    panels: surfaces.data?.chatId === chatId && surfaces.data.runtimeBindingId === surfaceBot ? surfaces.data.panels ?? [] : [] };
  const chatMenu = panelHost.panels.filter(slot => slot.placement === 'chat-menu');
  const loadMessageMenu = useMessageMenu({ panelHost, runtimeBindingId: reader, entries, open: id => select(id), reply: setReply, changed: () => { setMessageRevision(value => value + 1); page.reload(); } });
  useEffect(() => {
    let active = true;
    const openForm = (event: MessageEvent) => {
      const frame = archiveHost.current?.querySelector('iframe');
      const data = event.data;
      if (!frame || frame.contentWindow !== event.source || data?.channel !== 'wabp.forms' || data.version !== 1 || data.type !== 'open-form' ||
        typeof data.messageId !== 'string' || !data.messageId || data.messageId.length > 160) return;
      void Promise.resolve(loadMessageMenu(chatId, data.messageId)).then(menu => {
        if (!active) return;
        const action = menu.actions.find(a => a.id === 'fill-form');
        if (action) return action.run();
        message.info(navigator.language.startsWith('pt') ? 'Este formulário já foi respondido ou está indisponível.' : 'This form was answered or is unavailable.');
      }).catch(() => { if (active) message.error(navigator.language.startsWith('pt') ? 'Não foi possível abrir o formulário.' : 'Could not open this form.'); });
    };
    window.addEventListener('message', openForm);
    return () => { active = false; window.removeEventListener('message', openForm); };
  }, [chatId, reader, loadMessageMenu, message]);

  const previousTitle = useRef<{ crew: string; id: string; label: string } | null>(null);
  const knownTitle = found?.chat ? readableChatTitle(found.chat.title, found.chat.id) : '';
  useEffect(() => {
    if (knownTitle && chatId) previousTitle.current = { crew: crewId, id: chatId, label: knownTitle };
  }, [knownTitle, crewId, chatId]);
  if (!crew) return <Alert type="info" message="Choose a crew in the header to open its chats." />;

  const communityChildren = groups.data?.communities.find(node => node.community.chatId === chatId);
  const registeredChildren = communityChildren ? [...communityChildren.announcementGroups, ...communityChildren.childGroups] : [];
  const liveChildren = communityDirectory.data?.linkedGroups;
  const children = liveChildren ?? registeredChildren.filter(group => !groupDeparture(group));
  const renderChild = (group: { chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean }, linked = false) => {
    const registered = registeredChildren.find(child => child.chatId === group.chatId);
    const showJoin = linked && !group.isCommunityAnnounce && (!registered || groupDeparture(registered) || registered.latestCapability?.botIsMember === false);
    return <List.Item actions={showJoin ? [
      <Button key="join" size="small" onClick={() => modal.confirm({
        title: `Join ${group.displayName} as ${senderName}?`,
        onOk: async () => {
          const result = await api<{ status?: string }>('/api/v1/whatsapp/chat-actions', { method: 'POST',
            bodyJson: { runtimeBindingId: reader, chatId, confirm: true, operation: { kind: 'join-subgroup', groupId: group.chatId } } });
          void message.success(result.status === 'pending' ? 'Join request sent.' : 'Joined group.');
          reload();
        }
      })}>Join</Button>
    ] : []}>
      <Button type="text" block className="community-chat-link" onClick={() => select(group.chatId)}>
        <Users size={18}/>{group.displayName}{group.isCommunityAnnounce ? ' · Announcements' : group.isGeneralSubgroup ? ' · General' : ''}<ChevronRight size={16}/>
      </Button>
    </List.Item>;
  };
  const renderGroupDirectory = (linked: typeof liveChildren) => {
    const current = (linked ?? children).filter(row => !loaded.find(entry => entry.chat.id === row.chatId)?.chat.dismantled);
    return <List<(typeof current)[number]> rowKey="chatId" loading={panel === 'chat' && communityDirectory.loading && !current.length}
      dataSource={current} renderItem={child => renderChild(child, linked !== undefined)} />;
  };
  const chatSettings = selected && selected.kind !== 'community' && reader
    ? <ConversationSettings runtimeBindingId={reader} chatId={chatId} isDirect={selected.kind === 'personal'} /> : null;
  const tabs = asArray(options.conversationPanels).map(asRecord).filter(item => asArray(item.targets).includes(selected?.kind));
  const filterChips = asArray(options.conversationFilters).map(asRecord).map(item => ({ id: stringValue(item.id), label: stringValue(item.label) }));
  const extraPages = selected ? [...wabpSettingsPages({ chatId, person: selected.kind === 'personal', serving, paths }), ...pluginSettingsPages(surfaces.data?.settingsSections ?? [], {
      runtimeBindingId: surfaceBot, chatId, returnTo: location.pathname + location.search,
      refreshKey: props.refreshKey, onAuthLost: props.onAuthLost
    }), ...integratedPages(panelHost, selected.kind === 'community')] : [];
  const last = previousTitle.current;
  const title = knownTitle || (last && last.crew === crewId && last.id === chatId ? last.label
    : selected ? readableChatTitle(selected.title, selected.id) : '');
  // Acting for the crew: with several bots, the operator picks which one creates or joins.
  const asBot = (key: string, label: string) => bots.length > 1
    ? { key, label, children: bots.map(bot => ({ key: `${key}:${bot.bindingId}`, label: `As ${bot.name}` })) }
    : { key: `${key}:${employer}`, label };
  const senderOptions = senders.map(bot => ({ value: bot.bindingId, label: `${bot.name}${bot.standing === 'employer' ? ' · employer' : ''}` }));
  const senderSwitch = senders.length > 1 ? <Select size="small" variant="borderless" className="conversation-sender-select" aria-label="Send as"
    value={sendAs} onChange={setSendAs} popupMatchSelectWidth={false}
    options={senderOptions} /> : <strong>{senderName}</strong>;
  const composerSender = senders.length <= 1
    ? <span className="composer-sender-name"><SkinLabel>Send as</SkinLabel> <strong>{senderName}</strong></span>
    : skin === 'breeze'
      ? <div className="composer-sender-name">
        <span><SkinLabel>Send as</SkinLabel></span>
        <Select size="small" className="composer-sender-select" aria-label="Send as" value={sendAs}
          options={senderOptions} onChange={setSendAs} popupMatchSelectWidth={false} />
      </div>
      : <Dropdown trigger={['click']} placement="topLeft" menu={{
        items: senderOptions.map(({ value, label }) => ({ key: value, label, icon: value === sendAs ? <Check size={16}/> : undefined })),
        onClick: ({ key }) => setSendAs(key)
      }}>
        <Button className="composer-sender-menu" type={skin === 'm3' ? 'tonal' : 'text'} size="small"
          icon={skin === 'adwaita' ? <UserRound size={16}/> : undefined} aria-label={`Send as ${senderName}`}
          title={`Send as ${senderName}`}>
          {skin === 'm3' && <span className="composer-sender-prefix">Send as</span>}
          <strong>{senderName}</strong><ChevronDown size={14} aria-hidden />
        </Button>
      </Dropdown>;

  const adwaita = skin === 'adwaita';
  const breezePane = split && skin === 'breeze';
  const actionsInPane = adwaita || breezePane || phoneAppBar;
  const communityParent = selected?.parentId || (found?.community?.root.id !== selected?.id ? found?.community?.root.id : undefined);
  const communityName = selected?.parentName ?? found?.community?.root.title ?? 'Community';
  const titleContext = selected && <Space className="conversation-title-context" size={4} wrap>
    {communityParent
      ? <Button type="link" size="small" onClick={() => select(communityParent)}>
        {communityName} <ChevronRight size={12} />
      </Button>
      : <Typography.Text type="secondary">{selected.kind === 'personal' ? `Person${selected.phone ? ` · ${selected.phone}` : ''}` : selected.kind === 'community' ? 'Community' : 'Group'}</Typography.Text>}
  </Space>;
  const chatToolItems = chatMenu.map((slot, i) => ({
    key: 'chat-tool-' + i, label: <span className="plugin-menu-label">{slot.title}<PluginAttribution name={slot.pluginName} /></span>,
    onClick: () => modal.info({ title: slot.title, width: 680, closable: true, content: <InlinePanel host={panelHost} slot={slot} /> }),
  }));
  const chatTools = chatToolItems.length > 0 && <Dropdown trigger={['click']} menu={{ items: chatToolItems }}>
    <Button type="text" aria-label="Chat tools" icon={adwaita ? <Ellipsis size={17} /> : undefined}>{!adwaita && '•••'}</Button>
  </Dropdown>;
  const panelTabs = <PanelTabs label="Conversation" className="conversation-header-actions" active={panel} onChange={selectPanel}
    items={tabs.map(item => ({ id: stringValue(item.id), label: stringValue(item.label),
      icon: item.id === 'chat' ? <MessageCircle size={16} /> : <Settings size={16} /> }))} />;
  const paneActions = tabs.filter(item => item.id !== panel).map(item => {
    const id = stringValue(item.id);
    const label = stringValue(item.label);
    return <Button key={id} type="text" aria-label={label} title={label}
      icon={id === 'chat' ? <MessageCircle size={16} /> : <Settings size={16} />}
      onClick={() => selectPanel(id)}>{breezePane && label}</Button>;
  });
  const back = <Button className={phoneAppBar ? undefined : 'conversation-back'} type="text" aria-label="Back to chats"
    icon={<ArrowLeft size={phoneAppBar ? 22 : 20} />} onClick={showList} />;
  return <>
    <PageActions
      primary={selected ? undefined : { id: 'new-message', label: 'New chat', icon: <Plus size={20} />, run: newConversation }}
      secondary={selected ? [{ id: 'new-message', label: 'New chat', icon: <Plus size={20} />, run: newConversation }] : []}
      menu={[...[asBot('group', 'Create group'), asBot('community', 'Create community'), asBot('join', 'Join by invite')].map(item => {
        const dispatch = (key: string) => {
          const [kind = '', bindingId = employer] = key.split(':');
          if (kind === 'join') join(bindingId); else setDialog({ kind, bindingId });
        };
        return { ...item, onClick: () => dispatch(item.key),
          children: item.children?.map(child => ({ ...child, onClick: () => dispatch(child.key) })) };
      }), ...(selected && archiveManagement ? [{
        key: 'archive-management', label: 'Archive management', icon: <Archive size={16} />,
        onClick: () => navigate(withQueryParams(archiveManagement.path, {
          runtimeBindingId: reader || employer, returnTo: location.pathname + location.search,
        })),
      }] : []), ...(phoneAppBar && selected ? chatToolItems : []), ...(phoneAppBar && communityParent ? [{
        key: 'open-community', label: 'Open ' + communityName, icon: <Users size={16} />,
        onClick: () => select(communityParent),
      }] : [])]}
      extra={<SyncChatsAndContacts compact runtimeBindingId={employer} runtimeBindingIds={bots.map(bot => bot.bindingId)} onSynced={reload} />}
    />
    <ConversationSplitPane className={`conversation-workspace${selected ? ' has-conversation' : ''}`}
      initialWidth={380} storageKey="wabp-conversation-list-width">
    <ChatList crewId={crewId} inbox={inbox} loading={page.loading} error={page.error} selectedId={selected?.id ?? ''} focusedChat={!inList ? found?.chat : undefined}
      query={query} onQuery={text => update({ query: text }, true)} filters={filters} filterChips={filterChips} profiles={profileOptions}
      filtersOpen={filtersOpen} onFiltersOpen={setFiltersOpen} profileState={profileList}
      onFilters={setFilters} onSelect={chat => select(chat.id)}
      onMore={() => { if (page.data?.nextCursor) { setEarlier(current => [...current, ...(page.data?.items ?? [])]); setCursor(page.data.nextCursor); } }}
      />
    <main className="conversation-main" aria-label={selected ? `Conversation with ${title}` : 'Conversation'}>
      {selected ? <>
        {phoneAppBar ? <>
          <HeaderSlot name="detailHeading">
            <span className="conversation-phone-title" title={title}>{title}</span>
          </HeaderSlot>
          <HeaderSlot name="detailActions">{paneActions}</HeaderSlot>
        </> : adwaita ? <div className="conversation-adwaita-header"><AdwaitaHeaderBar
          title={<div className="conversation-adwaita-title"><strong title={title}>{title}</strong>{titleContext}</div>}
          start={<>{split && back}<ConversationAvatar size={32} src={selected.avatarDataUrl} kind={selected.kind} label={title} /></>}
          end={<>{paneActions}{chatTools}<div ref={setHistoryHeaderTarget} /></>} /></div>
          : <header className="conversation-header">
            {split && back}
            <ConversationAvatar size={breezePane ? 30 : 40} src={selected.avatarDataUrl} kind={selected.kind} label={title} />
            <div className="conversation-title"><Typography.Text strong ellipsis title={title}>{title}</Typography.Text>{titleContext}</div>
            {chatTools}
            {breezePane ? <div className="conversation-breeze-pane-tools" role="toolbar" aria-label="Conversation actions">
              {paneActions}<div ref={setHistoryHeaderTarget} />
            </div> : panelTabs}
          </header>}
        <div className="conversation-body">
          <section id="panel-chat" role={actionsInPane ? undefined : 'tabpanel'}
            aria-labelledby={actionsInPane ? undefined : 'tab-chat'} aria-label={actionsInPane ? 'Messages' : undefined}
            className="conversation-chat" hidden={panel !== 'chat'}>
            {selected.kind === 'community' ? (panel === 'chat' ? <div className="conversation-settings">
              <Typography.Title level={4}>Community conversations</Typography.Title>
              <Space wrap>
                <Button icon={<Plus size={16}/>} onClick={() => update({ panel: 'settings', info: 'groups' })}>Manage groups</Button>
                {reader && <Button icon={<RefreshCw size={16}/>} loading={communityDirectory.loading} onClick={communityDirectory.reload}>Refresh groups</Button>}
              </Space>
              {!liveChildren && !communityDirectory.loading ? <Typography.Text type="secondary">Showing groups from the last sync</Typography.Text> : null}
              {renderGroupDirectory(liveChildren)}
            </div> : null) : <>
              <div ref={archiveHost} className={`conversation-history${historyOpen ? ' history-expanded' : ''}`}>
                <Button size="small" className="history-toggle" aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen(open => !open)}>{navigator.language.startsWith('pt') ? 'Histórico' : 'History'}</Button>{reader ? <ArchivePage {...props} runtimeContext={{ ...props.runtimeContext, selectedRuntimeBindingId: reader }}
                key={`${reader}:${chatId}:${messageRevision}`} historyHeaderTarget={(adwaita || breezePane) && panel === 'chat' ? historyHeaderTarget : undefined} loadMessageMenu={loadMessageMenu} conversation={entryOf(selected)} arrivalSignal={arrivals}/> : null}</div>
              {!found && (page.loading || focus.loading) ? <span role="status">Checking membership…</span>
                : !found && (page.error || focus.error) ? <Alert type="error" message="Cannot verify the sender" action={<Button onClick={() => { page.reload(); focus.reload(); }}>Retry</Button>} />
                : !sendAs || selected.former
                ? <Typography.Text type="secondary">{reader ? 'No bot of this crew is in this chat any more: its retained history is read only.' : 'No bot of this crew can read this chat.'}</Typography.Text>
                : <MessageComposer key={`${sendAs}:${chatId}`} runtimeBindingId={sendAs} chatId={chatId} label={title} compact reply={reply} onReplyConsumed={() => setReply(null)}
                    senderControl={composerSender} senderReason={reason}
                    sharedContact={sharedContact?.chatId === chatId ? sharedContact : undefined} onSharedContactConsumed={() => setSharedContact(undefined)}
                    panelHost={panelHost} pluginTools={surfaces.data?.composerTools ?? []} onAuthLost={props.onAuthLost} senderName={senderName}
                    onQueued={() => { page.reload(); arrivals.notify(); }}/>}
            </>}
          </section>
          <section hidden={!settingsOpen} role={actionsInPane ? undefined : 'tabpanel'} id="panel-settings"
            aria-labelledby={actionsInPane ? undefined : 'tab-settings'} aria-label={actionsInPane ? 'Conversation settings' : undefined}
            className="conversation-settings">{settingsOpen ? <div key={`${reader}:${chatId}:settings`}>
            {surfaces.error ? <Alert showIcon type="warning" message="Chat plugin tools are unavailable"
              action={<Button onClick={surfaces.reload}>Retry</Button>} /> : null}
            {senders.length > 1 ? <Typography.Text type="secondary" className="conversation-settings-as">WhatsApp settings as {senderSwitch}</Typography.Text> : null}
            <ChatPanelsContext.Provider value={panelHost}>
            {selected.kind === 'personal'
              ? <ContactSettingsPanel runtimeBindingId={reader} chatId={chatId} label={title}
                contact={contact} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
                groups={new Map(loaded.filter(row => row.chat.kind === 'group').map(row => [row.chat.id, row.chat.title]))}
                onOpenChat={id => select(id)} onShareContact={shareContact} chatSettings={chatSettings} extraPages={extraPages} />
              : <GroupDetailWorkspace avatarUrl={selected.avatarDataUrl} parentName={selected.parentName ?? found?.community?.root.title}
                selected={selectedGroup ?? { group: { id: chatId, chatId, displayName: title, enrollmentStatus: '' }, kind: selected.kind === 'community' ? 'community' : 'standalone' }}
                runtimeBindingId={reader} nativeCatalogControls={nativeCatalog.data?.controls}
                modal={modal} onChanged={reload} openGroupInfo={id => update({ chatId: id, panel: 'settings' }, false, ['info'])}
                createChild={() => setDialog({ kind: 'child', bindingId: reader })}
                groupDirectory={linked => renderGroupDirectory(linked)} chatSettings={chatSettings} extraPages={extraPages} />}
            </ChatPanelsContext.Provider>
          </div> : null}</section>
          {!['chat', 'settings'].includes(panel) ? <Button onClick={() => selectPanel('chat')}>Return to chat</Button> : null}
        </div>
      </> : adwaita ? <div className="conversation-welcome"><AdwaitaStatusPage icon={<MessageCircle />} title="Choose a chat or a person" /></div>
        : <div className="conversation-welcome"><MessageCircle size={56}/><Typography.Title level={3}>Choose a chat or a person</Typography.Title></div>}
    </main>
    <CreateGroupDrawer open={dialog?.kind === 'group'} runtimeBindingId={dialog?.bindingId ?? employer} scopes={profileOptions} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
    <CreateCommunityDrawer open={dialog?.kind === 'community'} runtimeBindingId={dialog?.bindingId ?? employer} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
    <CreateCommunityChildGroupDrawer open={dialog?.kind === 'child'} parentCommunity={selectedGroup?.kind === 'community' ? selectedGroup.group : undefined} runtimeBindingId={dialog?.bindingId ?? reader} scopes={profileOptions} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
  </ConversationSplitPane>
    <NewConversationDialog open={creatingConversation}
      choices={recipientChoices} onSearch={setRecipientQuery} searching={recipients.loading} error={recipients.error}
      onClose={() => setCreatingConversation(false)}
      onOpen={id => { setCreatingConversation(false); select(id); }} />
  </>;
}
