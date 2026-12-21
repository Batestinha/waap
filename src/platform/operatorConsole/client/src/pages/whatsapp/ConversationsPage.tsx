import { AccountAvatar, IdentityLabel, identityRenderers } from '../../components/AccountAvatar';
import { useOperatorChoices } from '../../app/AccountContext';
import { rowId } from '../../../../crewInboxContract';
import { assignedBusinessLabels, BusinessLabelChips, BusinessLabelPicker } from './BusinessChatLabels';
import { CrewMessageResults, SearchThisChat, type MessageSearchHit } from './ChatMessageSearch';
import { conversationCapabilities, type ConversationCapabilities } from './conversationCapabilities';
import { postContactAction, postChatAction, requireCompleted } from './conversationActions';
import { usePendingSends } from './usePendingSends';
import { useChatMessageActions } from './useChatMessageActions';
import { readMessageMenu, sendMessageAction } from './chatMessageActions';
import { PinnedMessageBanner } from './PinnedMessageBanner';
import { StarredMessages, starredTitle, type StarredItem } from './MessageActionDialogs';
import { formLabel as t } from './InlineFormEditor';
import { archiveAvatarHintId } from '../../../../../chatEvents/chatEventContract';
import { useChatOpening } from './openingUnread';
import { useChatPresence } from './useChatPresence';
import { Section, ComboRow } from '../../components/modern';
import {
  useFeedback, AdwaitaHeaderBar, AdwaitaStatusPage, Alert, Button, ActionMenu, Input, RecordList, ComboBox, Space,
  BodyText, Heading, ListRow, useMediaQuery, type ActionMenuItem,
} from "#ui";
import { ActionIcon } from '../../components/ActionIcon';
import './conversation-adwaita.css';
import { inboxListSearch } from '../../app/paths';
import { PageActions } from '../../components/PageActions';
import { PluginAttribution } from '../../components/PluginContribution';
import { ChatPanelsContext, InlinePanel, integratedPages, type PanelHost } from './ChatPanels';
import { clearPeopleFilters, namedProfiles } from '../../components/PeopleFilters';
import { resolveChatSender } from './chatSender';
import { sessionDrafts } from '../../app/sessionDrafts';
import { useMessageMenu, type EditSelection, type ReplySelection } from "./useMessageMenu";
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';

import { ArrowLeft, MessageCircle, Users } from "../../components/ActionSymbols";
import { Download, Check, ChevronDown, ChevronRight, Plus, Search, Settings, X } from "#ui/icons";
import type { RoutedPageProps } from '../../app/routes';
import { useDirectoryRead, useOptionalPageData } from '../../app/hooks';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { DEFAULT_ARCHIVE_FILTERS } from '../archive/archiveTranscriptState';
import { ArchivePage, ArchiveExportDialog } from '../archive/ArchivePage';
import { createArrivalSignal } from './arrivalSignal';
import { chatEventMatches, throttleInboxRefresh, useChatEvents } from './useChatEvents';
import { useChatRowActions } from './useChatRowActions';
import { useCrewInbox } from './useCrewInbox';
import { CreateCommunityChildGroupDrawer, CreateCommunityDrawer, CreateGroupDrawer, GroupDetailWorkspace, groupSelectionForChatId, type GroupTreeState } from '../groups/GroupsPage';
import { ContactSettingsPanel } from './ContactsPage';
import { ConversationSettings } from './ConversationSettings';
import { MessageComposer } from './MessageComposer';
import { NewConversationDialog } from './NewConversationDialog';
import { SyncChatsAndContacts } from './SyncChatsAndContacts';
import {
  ConversationAvatar, ConversationSplitPane, groupDeparture, readableChatTitle, useChatAvatarRefresh,
  useConversationSplit, type ChatAvatarUpdate, type ChatListRowAction, type ConversationEntry
} from './conversationDirectory';
import { ChatList, type ChatListFilters } from './ChatList';
import { pluginSettingsPages, wabpSettingsPages, type ServingPaths } from './ChatServing';
import type { ChatSurfaces } from '../../../../chatSurfacesContract';
import { pagePath, useCrew } from '../crew/crewModel';
import type { CrewInbox, InboxChat, InboxCommunity, InboxItem, InboxSort } from '../../../../crewInboxContract';
import type { ChatServing } from '../../../../chatServingContract';

const SETTINGS_KEYS = ['pluginSection', 'linkedPlugin', 'linkedTool', 'linkedPlacement', 'info'];
const archiveChannel = 'topomare.archive';
const SORT_KEY = 'wabp-chat-list-sort';
const SORTS: InboxSort[] = ['recent', 'az', 'za', 'messages', 'size', 'oldest'];
/** Old links: the chat's "WhatsApp settings" and "Bot Profile" panels are its Settings now (USER 12-11). */
const PANEL_ALIASES: Record<string, { panel: string; info?: string }> = { whatsapp: { panel: 'settings' }, scope: { panel: 'settings', info: 'bots' } };

function supportedMenuActions(rows: readonly ChatListRowAction[]): ActionMenuItem[] {
  return rows.flatMap(({ children, disabledReason, ...action }) => disabledReason
    ? [] : [{ ...action, ...(children ? { children: supportedMenuActions(children) } : {}) }]);
}

function inboxChats(items: InboxItem[]): Array<{ chat: InboxChat; community?: InboxCommunity }> {
  return items.flatMap(item => item.type === 'chat' ? [{ chat: item.chat }] : [
    ...(item.community.root.openable === false ? [] : [{ chat: item.community.root, community: item.community }]),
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
 * read and answered as one crew bot ("Send as"), and its Settings show WhatsApp's own settings, then waap's (who serves
 * the chat, read only) and the plugins'.
 */
export function ConversationsPage(props: RoutedPageProps) {
  const { toast, dialogs } = useFeedback();
  const split = useConversationSplit();
  const sideSettings = useMediaQuery('(min-width: 1340px)');
  const location = useLocation();
  const crew = useCrew(props);
  const crewId = crew?.crewId ?? '';
  const employer = crew?.bindingId ?? '';
  const [params, setParams] = useSearchParams();
  const prefs=useOperatorChoices();
  const used = (id: string) => {
    if (!id || !employer) return;
    prefs?.remember('crew', employer);
    prefs?.remember('bot/' + crewId, id);
  };
  const inboxKey='inbox/'+crewId;
  const preferredInbox=prefs?.choices[inboxKey];
  const exclusive=params.get('exclusive') ?? (params.has('chatId') ? '' : props.runtimeContext.state?.bots.some(b=>b.runtimeBindingId===preferredInbox && b.crew?.crewId===crewId) ? preferredInbox ?? '' : '');
  const lastChatKey = 'inbox/' + crewId+'/'+exclusive;
  const explicitChat = params.get('chatId');
  const unitId = params.get('unit') ?? '';
  const chatId = explicitChat ?? (params.get('inbox') === 'list' || unitId ? '' : sessionDrafts.get(lastChatKey));
  useEffect(() => {
    if (!crewId) return;
    if (explicitChat) {
      sessionDrafts.set(lastChatKey, explicitChat);
      sessionDrafts.set(lastChatKey+'/as',params.get('as')??'');
    }
    else if (!params.has('inbox') && !unitId) {
      const next = new URLSearchParams(params);
      if (chatId) {
        next.set('chatId',chatId);
        next.set('exclusive',exclusive);
        const as=sessionDrafts.get(lastChatKey+'/as');
        if(as) next.set('as',as);
      } else next.set('inbox', 'list');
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
    setParams(next, { replace, preventScrollReset: true, state: location.state });
  };
  const panel = PANEL_ALIASES[params.get('panel') ?? '']?.panel ?? params.get('panel') ?? 'chat';
  // The router can commit a replacement after the next input event. Keep the
  // controlled value synchronous and debounce only navigation and inbox reads.
  const urlQuery = params.get('query') ?? '';
  const [query, setQuery] = useState(urlQuery);
  const submitted = useRef<string | null>(null);
  useEffect(() => {
    // Restore external navigation, but never overwrite newer typing with our own echo.
    if (submitted.current !== urlQuery) setQuery(urlQuery);
    submitted.current = null;
  }, [urlQuery]);
  useEffect(() => {
    if (query === urlQuery) return;
    const timer = window.setTimeout(() => {
      const next = new URLSearchParams(params);
      if (query) next.set('query', query); else next.delete('query');
      submitted.current = query;
      setParams(next, { replace: true, preventScrollReset: true, state: location.state });
    }, query ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [query, urlQuery, params, setParams, location.state]);
  const search = urlQuery.trim();
  const storedSort = (() => { try { return localStorage.getItem(SORT_KEY) ?? ''; } catch { return ''; } })();
  const sortParam = params.get('sort') ?? storedSort;
  const filters: ChatListFilters = {
    filter: params.get('filter') ?? 'all', listKey: params.get('listKey') ?? '',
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
  const listInput = crewId ? { crewId, ...(exclusive?{exclusiveBindingId:exclusive}:{}), ...(search ? { query: search.slice(0, 120) } : {}), filter: filters.filter, sort: filters.sort, fixtures: filters.fixtures,
    when: filters.when, ...Object.fromEntries((['state', 'listKey', 'savedBy', 'inboundTo', 'profileSource', 'profileId'] as const)
      .filter(key => filters[key]).map(key => [key, filters[key]])) } : null;
  const listKey = JSON.stringify(listInput);
  const page = useCrewInbox(listKey, props.refreshKey, props.onAuthLost);
  const inboxItems = page.data?.items ?? [];
  const [refreshedAvatars, setRefreshedAvatars] = useState<{ listKey: string; photos: Map<string, ChatAvatarUpdate> }>();
  const avatarGeneration = useRef(0);
  useChatAvatarRefresh(crewId, inboxChats(inboxItems).map(item => item.chat.id), crewId ? async (chatIds, signal) => {
    const generation = avatarGeneration.current;
    const response = await api<{ result: ChatAvatarUpdate[] }>('/api/v1/operator-console/actions/crew.inbox.avatars', {
      method: 'POST', bodyJson: { crewId, chatIds }, signal
    });
    return avatarGeneration.current === generation && Array.isArray(response.result) ? response.result : [];
  } : undefined, avatars => setRefreshedAvatars(previous => {
    const photos = new Map(previous?.listKey === listKey ? previous.photos : undefined);
    for (const avatar of avatars) photos.set(avatar.id, avatar);
    return { listKey, photos };
  }));
  const items = useMemo(() => {
    if (refreshedAvatars?.listKey !== listKey) return inboxItems;
    const apply = (chat: InboxChat) => {
      const avatar = refreshedAvatars.photos.get(chat.id);
      if (!avatar || avatar.avatarDataUrl === chat.avatarDataUrl) return chat;
      return { ...chat, avatarDataUrl: avatar.avatarDataUrl };
    };
    return inboxItems.map(item => item.type === 'chat' ? { ...item, chat: apply(item.chat) } : {
      ...item, community: { ...item.community, root: apply(item.community.root), children: item.community.children.map(apply),
        former: item.community.former.map(group => ({ ...group, chats: group.chats.map(apply) })) }
    });
  }, [inboxItems, listKey, refreshedAvatars]);
  const [readThrough,markLocalRead]=useState<Record<string,string>>({});
  const clearBadge=(chat:InboxChat)=>readThrough[crewId+'/'+rowId(chat)]===(chat.lastMessageAt??'') ?
    {...chat,unreadCount:0,markedUnread:false} : chat;
  const inbox = page.data ? { ...page.data,
    bots: page.data.bots.map(bot => {
      const photo = bot.avatarDataUrl || prefs?.accounts.find(a =>
        a.runtimes.some(r => r.runtimeBindingId === bot.bindingId))?.profilePictureUrl;
      return photo ? { ...bot, avatarDataUrl: photo } : bot;
    }),
    items:items.map((item):InboxItem=>item.type==='chat'?
    {...item,chat:clearBadge(item.chat)}:{...item,community:{...item.community,children:item.community.children.map(clearBadge)}}) } : null;
  const loaded = useMemo(() => inboxChats(items), [items]);
  const thread=params.get('as');
  const inList = loaded.find(row => (!thread || !row.chat.threadBindingId || thread===row.chat.threadBindingId) && (row.chat.id===chatId || row.chat.aliases?.includes(chatId)));
  // A chat or community named in the URL but not on the loaded pages (or filtered out) is read on its own.
  const focus = useDirectoryRead<CrewInbox>('crew.inbox', crewId && ((chatId && !inList && page.data) || unitId)
    ? { crewId, pageSize: 1, ...(unitId ? { unitId } : { chatId,...(thread?{focusBindingId:thread}:{}) }) } : null, props.refreshKey, props.onAuthLost);
  useEffect(() => {
    const root = focus.data?.focus?.chat.id;
    if (unitId && root) update({ chatId: root, unit: '' }, true);
  }, [unitId, focus.data?.focus?.chat.id]);
  useEffect(() => {
    // The reader, the drafts and the live updates all use the list's id. A link can carry the person's other WhatsApp id.
    const listed = inList?.chat ?? focus.data?.focus?.chat;
    if (listed && listed.id !== chatId && listed.aliases?.includes(chatId)) {
      update({ chatId: listed.id, cursor: '', page: '', messageSnapshot: '' }, true);
    }
  }, [chatId, inList?.chat, focus.data?.focus?.chat]);
  const resolved = inList ?? (focus.data?.focus ? { chat: focus.data.focus.chat, community: focus.data.focus.community } : undefined);
  const lastResolved = useRef<{ crewId: string; chatId: string; value: NonNullable<typeof resolved> } | undefined>(undefined);
  useEffect(() => {
    if (resolved) lastResolved.current = { crewId, chatId, value: resolved };
  }, [resolved, crewId, chatId]);
  // A selected chat can move beyond the refreshed window. Keep its sender and
  // composer mounted until the focused read resolves.
  const previous = lastResolved.current;
  const found = resolved ?? (focus.loading && previous?.chatId === chatId && previous.crewId === crewId && (!thread || !previous.value.chat.threadBindingId || previous.value.chat.threadBindingId===thread) ? previous.value : undefined);
  const bots = inbox?.bots ?? focus.data?.bots ?? [];
  const selected: InboxChat | null = found?.chat ?? (chatId ? { id: chatId, kind: chatId.endsWith('@g.us') ? 'group' : 'personal', title: chatId,
    lastMessageAt: null, messageCount: 0, bots: bots.map(bot => ({ bindingId: bot.bindingId, present: !chatId.endsWith('@g.us'), acts: true })),
    fixture: false, former: false, dismantled: false, ignored: false } : null);

  // Send as: the bot that reads and answers this chat. A group needs a bot in it; any crew bot can write to a person.
  const senderMemoryKey = `sender/${crewId}/${chatId}`;
  const preferredSender=thread || prefs?.choices[senderMemoryKey] || '';
  const candidates=bots.filter(bot=>{
    const runtime=props.runtimeContext.state?.bots.find(b=>b.runtimeBindingId===bot.bindingId);
    return runtime?.running!==false && (!runtime?.whatsAppSessionState || runtime.whatsAppSessionState==='READY');
  });
  const { senders, sendAs, reader, reason } = resolveChatSender(bots, selected, employer,
    preferredSender, selected?.kind==='personal' ? exclusive : '');
  const unavailable=!!found && !!sendAs && (!candidates.some(b=>b.bindingId===sendAs) ||
    (selected?.kind==='group' && (!!preferredSender && preferredSender!==sendAs || selected.bots.some(b=>b.bindingId===sendAs && b.canSend===false))));
  const setSendAs = (bindingId: string) => { used(bindingId); prefs?.remember(senderMemoryKey,bindingId); update({ as: bindingId }, true); };
  const setTarget=prefs?.setChatSender;
  useEffect(()=>{setTarget?.(sendAs);return ()=>setTarget?.('');},[sendAs,setTarget]);
  const historyReader = chatId.endsWith('@g.us') ? employer : reader;
  const viewerBindingId = chatId.endsWith('@g.us') ? sendAs || historyReader : historyReader;
  const needsActionFocus = Boolean(found && sendAs && sendAs !== found.chat.actionBindingId);
  const actionFocus = useDirectoryRead<CrewInbox>('crew.inbox', crewId && needsActionFocus
    ? { crewId, chatId, pageSize: 1, focusBindingId: sendAs } : null, props.refreshKey, props.onAuthLost);
  const actionChat = needsActionFocus ? actionFocus.data?.focus?.chat : found?.chat;

  const opening = useChatOpening(crewId, found?.chat.id ?? chatId, found ? viewerBindingId : '');
  const readKey=useRef('');
  useEffect(()=>{
    if(!found || !opening || !selected || selected.former || selected.kind==='community' || !sendAs || !props.canAggregate || panel!=='chat' || document.hidden) return;
    if(!opening.unread && !selected.unreadCount && !selected.markedUnread) return;
    const key=rowId(selected)+'/'+(selected.lastMessageAt??'');
    if(readKey.current===key) return;
    readKey.current=key;
    const mark=crewId+'/'+rowId(selected);
    markLocalRead(old=>({...old,[mark]:selected.lastMessageAt??''}));
    const targets=selected.kind==='personal'?[sendAs]:selected.bots.filter(b=>b.present&&!b.departure).map(b=>b.bindingId);
    for(const runtimeBindingId of targets) void postChatAction<{completed?:boolean}>({runtimeBindingId,chatId:selected.id},{kind:'read'})
      .then(requireCompleted).catch(e=>{
        markLocalRead(old=>{const state={...old};delete state[mark];return state;});
        toast.error((bots.find(b=>b.bindingId===runtimeBindingId)?.name??'Bot')+' · '+errorMessage(e));
      });
  },[opening,found,selected,sendAs,panel,props.canAggregate]);
  const settingsOpen = panel === 'settings';
  const chatVisible = panel === 'chat' || settingsOpen && sideSettings;
  const presence = useChatPresence(crewId, found?.chat ?? null, viewerBindingId, chatVisible);
  const sender = bots.find(bot => bot.bindingId === sendAs);
  const senderName = sender?.name ?? '';

  const [reply, setReply] = useState<ReplySelection | null>(null);
  const [edit, setEdit] = useState<EditSelection | null>(null);
  const [sharedContact, setSharedContact] = useState<{ chatId: string; name: string; phone: string }>();
  const [dialog, setDialog] = useState<{ kind: string; bindingId: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyHeaderTarget, setHistoryHeaderTarget] = useState<HTMLDivElement | null>(null);
  const chatSurface = useRef<HTMLElement>(null);
  const archiveHost = useRef<HTMLDivElement>(null);
  const arrivals = useMemo(createArrivalSignal, []);
  const sendingRuntime = props.runtimeContext.state?.bots.find(bot => bot.runtimeBindingId === sendAs);
  const sendingState = sendingRuntime?.whatsAppSessionState === 'STARTING' ? 'restarting'
    : sendingRuntime && (!sendingRuntime.running || sendingRuntime.whatsAppSessionState === 'DISCONNECTED') ? 'offline' : 'ready';
  const pending = usePendingSends({ runtimeBindingId: sendAs, chatId }, sendingState,
    { name: senderName, avatarDataUrl: sender?.avatarDataUrl }, arrivals.notify, props.onAuthLost);
  const selectedChat = useRef({ crewId, chatId, sendAs });
  selectedChat.current = { crewId, chatId, sendAs };
  const followComposerSend = () => {
    const current = selectedChat.current;
    if (current.crewId !== crewId || current.chatId !== chatId || current.sendAs !== sendAs) return;
    archiveHost.current?.querySelector('iframe')?.contentWindow?.postMessage({
      channel: archiveChannel, version: 1, type: 'composer-queued'
    }, '*');
  };
  const refreshInbox = useRef(() => { page.reload(); focus.reload(); actionFocus.reload(); });
  refreshInbox.current = () => { page.reload(); focus.reload(); actionFocus.reload(); };
  const eventRefresh = useMemo(() => throttleInboxRefresh(() => refreshInbox.current()), [crewId]);
  useEffect(() => eventRefresh.cancel, [eventRefresh]);
  const rowActions = useChatRowActions({ canChangeChats: props.canAggregate === true, runtimes: props.runtimeContext.state?.bots ?? [],
    onSnapshotChanged: eventRefresh.request });
  useChatEvents(crewId, hint => {
    if (hint.kind === 'presence') {
      void presence.handle(hint, loaded.map(row => row.chat)).catch(() => undefined);
      return;
    }
    eventRefresh.request();
    if (hint.kind === 'resync' || hint.kind === 'state' && hint.chatId === archiveAvatarHintId) {
      avatarGeneration.current++;
      setRefreshedAvatars(undefined);
      arrivals.notifyAvatars();
    }
    if (!chatId || hint.kind === 'state') return;
    if (hint.kind === 'resync') {
      arrivals.notify();
      arrivals.notifyDelivery();
      messageActions.refreshPins();
    } else {
      const addresses = [chatId, selected?.id ?? chatId, ...(selected?.aliases ?? [])];
      const aliases = [...new Set(addresses.flatMap(id => [
        id, id.replace(/@c\.us$/u, '@s.whatsapp.net'), id.replace(/@s\.whatsapp\.net$/u, '@c.us')
      ]))];
      void chatEventMatches(hint.chatId, aliases).then(matches => {
        if (!matches || selectedChat.current.crewId !== crewId || selectedChat.current.chatId !== chatId) return;
        if (hint.kind === 'receipt' || hint.kind === 'message-state') {
          if (hint.bindingId === viewerBindingId) arrivals.notifyDelivery();
          if (hint.kind === 'message-state') messageActions.refreshPins();
        } else arrivals.notify();
      }).catch(() => undefined);
    }
  });
  useEffect(() => { setReply(null); }, [chatId, sendAs]);
  useEffect(() => { setEdit(null); }, [crewId, chatId, sendAs]);

  const options = asRecord(props.page.rendererOptions);
  const paths: ServingPaths = {
    roster: stringValue(options.rosterPath, pagePath(props, 'crews', '/bot/crews')),
    profiles: stringValue(options.sharedSettingsPath, '/settings/bot-profiles'),
  };
  const isGroup = Boolean(selected && selected.kind !== 'personal');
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
  const reload = () => { page.reload(); groups.reload(); communityDirectory.reload(); serving.reload(); };

  const entries = useMemo(() => loaded.map(row => entryOf(row.chat)), [loaded]);
  const select = (id: string, binding='') => {
    update({ chatId: id, as:binding, exclusive }, false, ['inbox', 'panel', 'focusMessage', 'messageId', 'messageSnapshot', 'mediaSnapshot',
      'section', 'chatSearch', 'cursor', 'page', 'mediaCursor', 'mediaPage', 'unit', ...SETTINGS_KEYS]);
  };
  const showList = () => setParams(inboxListSearch(params));
  const selectPanel = (value: string) => update({ panel: value === 'chat' ? '' : value }, false, SETTINGS_KEYS);
  const settingsToggle = useRef<HTMLButtonElement>(null);
  const settingsClose = useRef<HTMLButtonElement>(null);
  const dismissSettings = () => {
    selectPanel('chat');
    requestAnimationFrame(() => settingsToggle.current?.focus());
  };
  useEffect(() => {
    if (settingsOpen && !params.has('info')) settingsClose.current?.focus({ preventScroll: true });
  }, [settingsOpen]);
  useEffect(() => {
    if (!settingsOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      dismissSettings();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [settingsOpen, params]);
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
    dialogs.confirm({
      title: 'Choose a conversation to share this contact',
      content: <ComboBox aria-label="Destination conversation" placeholder="Choose a conversation" className="full-width" searchable searchField="label"
        options={loaded.filter(row => row.chat.kind !== 'community' && !row.chat.former).map(row => ({ value: row.chat.id, label: readableChatTitle(row.chat.title, row.chat.id) }))}
        onChange={value => { destination = value; }} />,
      confirm: { label: 'Open composer', onPress: () => {
        if (!destination) throw new Error('Choose a destination conversation.');
        setSharedContact({ chatId: destination, name, phone });
        select(destination);
      } },
    });
  };
  const join = (bindingId: string) => {
    let inviteLink = '';
    dialogs.confirm({ title: 'Join a WhatsApp group', content: <Input aria-label="WhatsApp invite link" placeholder="https://chat.whatsapp.com/…" onChange={event => { inviteLink = event.target.value; }}/>, confirm: { label: 'Join / request access', onPress: async () => {
      await api('/api/v1/whatsapp/group-join', { method: 'POST', bodyJson: { runtimeBindingId: bindingId, inviteLink, confirm: true } }); reload(); toast.success('Join submitted. An administrator may need to approve your request.');
    } },});
  };
  const [exportKey, setExportKey] = useState('');
  const conversationKey = JSON.stringify([crewId, historyReader, viewerBindingId, chatId]);
  // Plugin surfaces follow the profile of the bot that sends here (R2).
  const surfaceBot = sendAs || reader;
  const surfaces = useOptionalPageData<ChatSurfaces>(surfaceBot && selected && !selected.former
    ? withQueryParams('/api/v1/operator-console/chat-surfaces', { runtimeBindingId: surfaceBot, chatId }) : null, props.refreshKey, props.onAuthLost);
  const panelHost: PanelHost = { chatId, runtimeBindingId: surfaceBot, refreshKey: props.refreshKey, onAuthLost: props.onAuthLost,
    panels: surfaces.data?.chatId === chatId && surfaces.data.runtimeBindingId === surfaceBot ? surfaces.data.panels ?? [] : [] };
  const chatMenu = panelHost.panels.filter(slot => slot.placement === 'chat-menu');
  const hasCompactComposer = sendAs && selected && !selected.former && selected.kind !== 'community' &&
    (found || !(page.loading || focus.loading || page.error || focus.error));
  // A bot that cannot send here can still star, copy, forward or delete. The server decides per message.
  const acting = found && hasCompactComposer ? sendAs : '';
  const shownChatId = selected?.id ?? chatId;
  const messageActions = useChatMessageActions({
    target: { crewId, chatId: shownChatId, binding: acting, archiveBinding: historyReader },
    host: archiveHost, arrivals, archiveChannel, onAuthLost: props.onAuthLost, activity: eventRefresh.request
  });
  const loadMessageMenu = useMessageMenu({ panelHost, crewId, runtimeBindingId: acting, conversationId: shownChatId, entries,
    open: id => select(id), reply: setReply, react: messageActions.fromMenu, forward: messageActions.forward,
    deleteMessages: messageActions.deleteMessages,
    edit: hasCompactComposer ? selection => {
      const current = selectedChat.current;
      if (current.crewId === crewId && (selection.chatId === chatId || selection.chatId === shownChatId) &&
        current.sendAs === selection.runtimeBindingId) setEdit({ ...selection, chatId });
    } : undefined,
    changed: messageActions.changed });
  const openLocatedMessage = async (item: Pick<MessageSearchHit, 'id' | 'chatId'>, binding: string, keepSearch = false) => {
    let targetChatId = keepSearch ? chatId : item.chatId;
    const group = targetChatId.endsWith('@g.us');
    if (!group && !keepSearch) {
      // A stored message can carry the person's other WhatsApp id. Page cursors belong to the list's id.
      const named = (chat: InboxChat) => chat.id === item.chatId || chat.aliases?.includes(item.chatId);
      targetChatId = loaded.find(row => named(row.chat))?.chat.id ?? (await api<{ result: CrewInbox }>(
        '/api/v1/operator-console/actions/crew.inbox', { method: 'POST', bodyJson: { crewId, chatId: item.chatId, pageSize: 1 } }
      )).result.focus?.chat.id ?? item.chatId;
    }
    const located = await api<{ messageId: string; cursor: string | null; page: number; snapshot: string }>(
      withQueryParams('/api/v1/chat/archive/message-location', { chatId: targetChatId, messageId: item.id,
        runtimeBindingId: group ? employer : binding, viewerBindingId: binding,
        perspective: group ? undefined : 'account', order: 'desc', pageSize: 50 }));
    if (selectedChat.current.crewId !== crewId || selectedChat.current.chatId !== chatId) return false;
    update({ chatId: targetChatId, as: binding, order: 'desc', cursor: located.cursor ?? '',
      page: String(located.page), messageSnapshot: located.snapshot, focusMessage: located.messageId }, false,
    ['inbox', 'section', 'since', 'until', 'mediaCursor', 'mediaPage', 'mediaSnapshot', 'unit',
      ...(keepSearch ? [] : ['panel', 'chatSearch', ...SETTINGS_KEYS])]);
    return true;
  };
  const chatSearchOpen = params.get('chatSearch') === 'open' && selected?.kind !== 'community' && Boolean(historyReader);
  const [headerCaps, setHeaderCaps] = useState<{ key: string; caps: ConversationCapabilities }>();
  const [headerBlock, setHeaderBlock] = useState<{ key: string; blocked: boolean }>();
  const rowBinding = actionChat?.id === shownChatId ? actionChat.actionBindingId ?? '' : '';
  const rowKey = JSON.stringify([crewId, rowBinding, shownChatId]);
  useEffect(() => {
    if (!rowBinding || !shownChatId) return;
    let active = true;
    void conversationCapabilities(rowBinding, shownChatId).then(caps => {
      if (active) setHeaderCaps({ key: rowKey, caps });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [rowKey, rowBinding, shownChatId]);
  const showStars = (inChat: boolean) => {
    const bindings = inChat ? bots.filter(bot => bot.bindingId === acting) : bots;
    if (!bindings.length) return;
    const open = async (item: StarredItem, binding: string) => {
      if (selectedChat.current.crewId !== crewId) return;
      if (inChat && chatVisible && params.get('section') !== 'media' && acting === binding && [shownChatId, chatId].includes(item.chatId)) {
        starDialog.destroy();
        messageActions.jump(item.id);
        return;
      }
      if (await openLocatedMessage(item, binding)) starDialog.destroy();
    };
    const starDialog = dialogs.show({ title: starredTitle(), width: 580, closable: true, actions: null,
      content: <StarredMessages bindings={bindings} {...(inChat ? { chatId: shownChatId, archiveBinding: historyReader } : {})} openMessage={open}
        unstar={async (item, binding) => {
          const menu = await readMessageMenu(binding, item.chatId, item.id);
          const unstar = menu.actions.find(action => action.id === 'unstar');
          if (!unstar) throw new Error(t('This message is no longer starred.', 'Esta mensagem já não está marcada com estrela.'));
          await sendMessageAction(binding, item.chatId, menu.message.providerMessageId, 'unstar',
            { expectedState: unstar.expectedState }, undefined, () => selectedChat.current.crewId === crewId);
          if (binding === acting && [shownChatId, chatId].includes(item.chatId)) messageActions.changed('unstar', item.id);
        }} /> });
  };
  useEffect(() => {
    let active = true;
    const openForm = (event: MessageEvent) => {
      const frame = archiveHost.current?.querySelector('iframe');
      const data = event.data;
      if (!acting || !frame || frame.contentWindow !== event.source || data?.channel !== 'wabp.forms' || data.version !== 1 || data.type !== 'open-form' ||
        typeof data.messageId !== 'string' || !data.messageId || data.messageId.length > 160) return;
      void Promise.resolve(loadMessageMenu(chatId, data.messageId)).then(menu => {
        if (!active) return;
        const action = menu.actions.find(a => a.id === 'fill-form');
        if (action) return action.run();
        toast.info(navigator.language.startsWith('pt') ? 'Este formulário já foi respondido ou está indisponível.' : 'This form was answered or is unavailable.');
      }).catch(() => { if (active) toast.error(navigator.language.startsWith('pt') ? 'Não foi possível abrir o formulário.' : 'Could not open this form.'); });
    };
    window.addEventListener('message', openForm);
    return () => { active = false; window.removeEventListener('message', openForm); };
  }, [chatId, acting, loadMessageMenu, toast]);

  const previousTitle = useRef<{ crew: string; id: string; label: string } | null>(null);
  const knownTitle = found?.chat ? readableChatTitle(found.chat.title, found.chat.id) : '';
  useEffect(() => {
    if (knownTitle && chatId) previousTitle.current = { crew: crewId, id: chatId, label: knownTitle };
  }, [knownTitle, crewId, chatId]);
  if (!crew) return <Alert tone="info" title="Choose a crew in the header to open its chats." />;

  const communityChildren = groups.data?.communities.find(node => node.community.chatId === chatId);
  const registeredChildren = communityChildren ? [...communityChildren.announcementGroups, ...communityChildren.childGroups] : [];
  const liveChildren = communityDirectory.data?.linkedGroups;
  const children = liveChildren ?? registeredChildren.filter(group => !groupDeparture(group));
  const renderChild = (group: { chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean }, linked = false) => {
    const registered = registeredChildren.find(child => child.chatId === group.chatId);
    const showJoin = linked && !group.isCommunityAnnounce && (!registered || groupDeparture(registered) || registered.latestCapability?.botIsMember === false);
    return <ListRow actions={showJoin ? [
      <Button key="join" size="small" onClick={() => dialogs.confirm({
        title: `Join ${group.displayName} as ${senderName}?`,
        confirm: { onPress: async () => {
          const result = await api<{ status?: string }>('/api/v1/whatsapp/chat-actions', { method: 'POST',
            bodyJson: { runtimeBindingId: reader, chatId, confirm: true, operation: { kind: 'join-subgroup', groupId: group.chatId } } });
          void toast.success(result.status === 'pending' ? 'Join request sent.' : 'Joined group.');
          reload();
        } }
      })}>Join</Button>
    ] : []}>
      <Button variant="text" fullWidth className="community-chat-link" onClick={() => select(group.chatId)}>
        <Users size={18}/>{group.displayName}{group.isCommunityAnnounce ? ' · Announcements' : group.isGeneralSubgroup ? ' · General' : ''}<ChevronRight size={16}/></Button>
    </ListRow>;
  };
  const renderGroupDirectory = (linked: typeof liveChildren) => {
    const current = (linked ?? children).filter(row => !loaded.find(entry => entry.chat.id === row.chatId)?.chat.dismantled);
    return <RecordList<(typeof current)[number]> getRowKey="chatId" loading={panel === 'chat' && communityDirectory.loading && !current.length}
      records={current} renderRow={child => renderChild(child, linked !== undefined)} />;
  };
  const chatSettings = selected && selected.kind !== 'community' && reader
    ? <ConversationSettings runtimeBindingId={reader} chatId={chatId} isDirect={selected.kind === 'personal'} onOrganizationChanged={eventRefresh.request} /> : null;
  const tabs = asArray(options.conversationPanels).map(asRecord).filter(item => asArray(item.targets).includes(selected?.kind));
  const filterChips = asArray(options.conversationFilters).map(asRecord).map(item => ({ id: stringValue(item.id), label: stringValue(item.label) }));
  const extraPages = selected ? [...wabpSettingsPages({ page: props, chatId, person: selected.kind === 'personal', serving, paths }), ...pluginSettingsPages(surfaces.data?.settingsSections ?? [], {
      community: selected.kind === 'community', runtimeBindingId: surfaceBot, chatId, returnTo: location.pathname + location.search,
      refreshKey: props.refreshKey, onAuthLost: props.onAuthLost
    }), ...integratedPages(panelHost, selected.kind === 'community')] : [];
  const last = previousTitle.current;
  const title = knownTitle || (last && last.crew === crewId && last.id === chatId ? last.label
    : selected ? readableChatTitle(selected.title, selected.id) : '');
  // Acting for the crew: with several bots, the operator picks which one creates or joins.
  const asBot = (key: string, label: string) => bots.length > 1
    ? { key, label, children: bots.map(bot => ({ key: `${key}:${bot.bindingId}`, label: `As ${bot.name}` })) }
    : { key: `${key}:${employer}`, label };
  const senderFaces = (id: string) => bots.filter(b => b.bindingId === id).map(b => ({ name: b.name, src: b.avatarDataUrl }));
  const senderOptions = senders.map(bot => ({ value: bot.bindingId, label: `${bot.name}${bot.standing === 'employer' ? ' · employer' : ''}` }));
  const senderSwitch = senders.length > 1 ? <ComboBox size="small" variant="borderless" className="conversation-sender-select" aria-label="Send as"
    value={sendAs} onChange={setSendAs} menuWidth={false}
    {...identityRenderers(senderFaces)} options={senderOptions} /> : <strong><IdentityLabel members={senderFaces(sendAs)} label={senderName} /></strong>;
  const composerSender = senders.length <= 1
    ? <span className="composer-sender-name"><>Send as</> <strong><IdentityLabel members={senderFaces(sendAs)} label={senderName} /></strong></span>
    : <ActionMenu placement="topLeft" actions={senderOptions.map(({ value, label }) => ({ key: value, label: <IdentityLabel members={senderFaces(value)} label={label} />, icon: value === sendAs ? <Check size={16}/> : undefined }))} onAction={(key) => setSendAs(key)}>
        <Button className="composer-sender-menu" variant="text" size="small"
          icon={<AccountAvatar name={senderName} src={sender?.avatarDataUrl} size={20} />} aria-label={`Send as ${senderName}`}
          title={`Send as ${senderName}`}>

          <strong><IdentityLabel members={senderFaces(sendAs)} label={senderName} /></strong><ChevronDown size={14} aria-hidden /></Button>
      </ActionMenu>;

  const communityParent = selected?.parentId || (found?.community?.root.id !== selected?.id ? found?.community?.root.id : undefined);
  const communityName = selected?.parentName ?? found?.community?.root.title ?? 'Community';
  const memberNames = opening?.members.length
    ? opening.members.slice(0, 3).map(name => name.length > 24 ? name.slice(0, 23) + '…' : name).join(', ')
      + (opening.members.length > 3 || (selected?.members ?? 0) > 3 ? '…' : '')
    : undefined;
  const titleContext = selected && <Space className={`conversation-title-context${presence.subtitle ? ' has-presence' : ''}`} size={4} wrap>
    {presence.subtitle ? <BodyText className="conversation-presence" type="secondary" role="status">{presence.subtitle}</BodyText>
      : memberNames && <BodyText type="secondary" role="status">{memberNames}</BodyText>}
    {communityParent
      ? <Button variant="link" size="small" onClick={() => select(communityParent)}>
        {communityName} <ChevronRight size={12} /></Button>
      : !presence.subtitle && !memberNames && <BodyText type="secondary">{selected.kind === 'personal' ? `Person${selected.phone ? ` · ${selected.phone}` : ''}` : selected.kind === 'community' ? 'Community' : 'Group'}</BodyText>}
  </Space>;
  const settingsTab = tabs.find(item => item.id === 'settings');
  const labelCatalog = (inbox ?? focus.data)?.organization;
  const labelChoices = labelCatalog?.businessLabels?.[surfaceBot];
  const headerLabels = selected ? assignedBusinessLabels(selected, surfaceBot, labelCatalog) : [];
  const caps = headerCaps?.key === rowKey ? headerCaps.caps : undefined;
  const blocked = actionChat?.blocked ?? (headerBlock?.key === rowKey ? headerBlock.blocked : undefined);
  const availableRowActions = actionChat && rowBinding && caps ? rowActions({
    ...actionChat, ...(blocked !== undefined ? { blocked } : {})
  }, { header: true, caps }) : [];
  const chatToolItems: ActionMenuItem[] = [
    ...(settingsTab ? [{ key: 'info', label: selected?.kind === 'personal' ? t('Contact info', 'Informações do contacto')
      : selected?.kind === 'community' ? t('Community info', 'Informações da comunidade') : t('Group info', 'Informações do grupo'),
      onClick: () => selectPanel('settings') }] : []),
    ...(historyReader && selected?.kind !== 'community' ? [{
      key: 'search', label: t('Search this chat', 'Pesquisar nesta conversa'),
      onClick: () => update({ chatSearch: 'open', panel: sideSettings ? panel : '', section: '' }, false, sideSettings ? [] : SETTINGS_KEYS)
    }, {
      key: 'media', label: t('Media and documents', 'Multimédia e documentos'),
      onClick: () => update({ section: 'media', chatSearch: '', panel: sideSettings ? panel : '' }, false, sideSettings ? [] : SETTINGS_KEYS)
    }] : []),
    ...(acting ? [{
      key: 'starred', label: starredTitle(), onClick: () => showStars(true)
    }, ...(chatVisible && params.get('section') !== 'media' && !messageActions.bar && opening ? [{
      key: 'select', label: t('Select messages', 'Selecionar mensagens'), onClick: messageActions.select
    }] : [])] : []),
    ...(labelChoices?.length && acting && props.canAggregate ? [{
      key: 'labels', label: t('Business labels', 'Etiquetas comerciais'), onClick: () => {
        const picker = dialogs.show({ title: t('WhatsApp Business labels', 'Etiquetas do WhatsApp Business'), actions: null, closable: true,
          content: <BusinessLabelPicker labels={labelChoices} assigned={headerLabels.map(label => label.id)}
            target={{ runtimeBindingId: surfaceBot, chatId }} close={() => picker.destroy()} changed={eventRefresh.request} /> });
      }
    }] : []),
    ...supportedMenuActions(availableRowActions),
    ...(selected?.kind === 'personal' && reader && found && props.canAggregate ? [{
      key: 'report', label: t('Report to WhatsApp', 'Denunciar ao WhatsApp'),
      onClick: () => window.location.assign(withQueryParams('/native-ui', { runtimeBindingId: reader, chatId, nativePanel: 'report' }))
    }] : []),
    ...chatMenu.map((slot, i) => ({
      key: 'chat-tool-' + i, label: <span className="plugin-menu-label">{slot.title}<PluginAttribution name={slot.pluginName} /></span>,
      onClick: () => { dialogs.show({ title: slot.title, width: 680, closable: true, content: <InlinePanel host={panelHost} slot={slot} /> }); }
    }))
  ];
  const blockRead = useRef<string | null>(null);
  const chatTools = chatToolItems.length > 0 && <ActionMenu menuClassName="chat-tools-menu" actions={chatToolItems} onOpenChange={open => {
    if (!open || selected?.kind !== 'personal' || !rowBinding || !props.canAggregate ||
        blocked !== undefined || blockRead.current === rowKey ||
        !(caps?.contactActions || caps?.nativeMethods?.includes('operateNativeContact'))) return;
    blockRead.current = rowKey;
    void postContactAction<{ blocked?: boolean }>({ runtimeBindingId: rowBinding, chatId: shownChatId }, { kind: 'inspect' })
      .then(profile => {
        if (typeof profile.blocked === 'boolean' && blockRead.current === rowKey) setHeaderBlock({ key: rowKey, blocked: profile.blocked });
      }).catch(() => undefined).finally(() => { if (blockRead.current === rowKey) blockRead.current = null; });
  }}>
    <Button variant="text" aria-label="Chat tools" icon={<ActionIcon name="overflow" />} />
  </ActionMenu>;
  const back = <Button className="conversation-back" variant="text" aria-label="Back to chats"
    icon={<ArrowLeft size={20} />} onClick={showList} />;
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
      }), ...(selected && selected.kind !== 'community' && historyReader ? [{
        key: 'download-conversation', label: navigator.language.startsWith('pt') ? 'Descarregar conversa' : 'Download conversation',
        icon: <Download size={16} />, onClick: () => setExportKey(conversationKey),
      }] : [])]}
      extra={<SyncChatsAndContacts compact runtimeBindingId={employer} runtimeBindingIds={bots.map(bot => bot.bindingId)} onSynced={reload} />}
    />
    <ConversationSplitPane className={`conversation-workspace${selected ? ' has-conversation' : ''}`}
      initialWidth={380} storageKey="wabp-conversation-list-width">
    <ChatList crewId={crewId} inbox={inbox} loading={page.loading} error={page.error} selectedId={selected ? rowId(selected) : ''} exclusive={exclusive} onExclusive={id=>{
        prefs?.remember(inboxKey,id); used(id);
        update({exclusive:id,inbox:'list'},false,['chatId','as','panel','unit','focusMessage','messageSnapshot','messageId','cursor']);
      }} focusedChat={!exclusive && !inList ? found?.chat : undefined}
      query={query} onQuery={setQuery} filters={filters} filterChips={filterChips} profiles={profileOptions}
      filtersOpen={filtersOpen} onFiltersOpen={setFiltersOpen} profileState={profileList}
      typing={presence.typing} rowActions={rowActions} onFilters={setFilters} onSelect={chat => select(chat.id,chat.threadBindingId)}
      messageResults={<CrewMessageResults crewId={crewId} query={query} onAuthLost={props.onAuthLost}
        open={hit => { void openLocatedMessage(hit, hit.runtimeBindingId).catch(error => toast.error(errorMessage(error))); }} />}
      onMore={page.more} moreBusy={page.moreBusy} onStarred={bots.length ? () => showStars(false) : undefined}
      />
    <main ref={chatSurface} className="conversation-main" aria-label={selected ? `Conversation with ${title}` : 'Conversation'}>
      {selected ? <>
        <div className="conversation-adwaita-header"><AdwaitaHeaderBar
          title={<div className="conversation-adwaita-title"><strong title={title}>{title}</strong>{titleContext}<BusinessLabelChips labels={headerLabels} /></div>}
          start={<>{split && back}<ConversationAvatar size={32} src={selected.avatarDataUrl} kind={selected.kind} label={title} /></>}
          end={<>{settingsTab && <Button ref={settingsToggle} variant="text" aria-label={stringValue(settingsTab.label)}
            aria-expanded={settingsOpen} icon={<Settings size={16} />} onClick={() => settingsOpen ? dismissSettings() : selectPanel('settings')} />}
            {chatTools}<div ref={setHistoryHeaderTarget} hidden={!chatVisible} /></>} /></div>
        <div className={`conversation-body${settingsOpen && sideSettings ? ' has-side-settings' : ''}`}>
          <section id="panel-chat"
            aria-label="Messages"
            className="conversation-chat" hidden={!chatVisible}>
            {chatSearchOpen && <SearchThisChat key={conversationKey} crewId={crewId} chatId={shownChatId} viewerBindingId={viewerBindingId}
              onAuthLost={props.onAuthLost} close={() => update({ chatSearch: '' }, true)}
              jump={hit => { if (acting && archiveHost.current?.querySelector('iframe')) messageActions.jump(hit.id, false);
                else void openLocatedMessage(hit, viewerBindingId, true).catch(error => toast.error(errorMessage(error))); }} />}
            {selected.kind === 'community' ? (panel === 'chat' ? <div className="conversation-settings">
              <Heading level={4}>Community conversations</Heading>
              <Space wrap>
                <Button icon={<Plus size={16}/>} onClick={() => update({ panel: 'settings', info: 'groups' })}>Manage groups</Button>
                {reader && <Button icon={<ActionIcon name="refresh" />} busy={communityDirectory.loading} onClick={communityDirectory.reload}>Refresh groups</Button>}
              </Space>
              {!liveChildren && !communityDirectory.loading ? <BodyText type="secondary">Showing groups from the last sync</BodyText> : null}
              {renderGroupDirectory(liveChildren)}
            </div> : null) : <>
              {acting && isGroup && <PinnedMessageBanner key={conversationKey} chatId={shownChatId} binding={acting} archiveBinding={historyReader}
                revision={messageActions.pinsRevision} jump={messageActions.jump}
                menu={id => loadMessageMenu(shownChatId, id)}
                unpin={async id => {
                  const action = (await loadMessageMenu(shownChatId, id)).actions.find(item => item.id === 'unpin-message');
                  if (action) await action.run();
                }} />}
              <div ref={archiveHost} className={`conversation-history${historyOpen ? ' history-expanded' : ''}`}>
                <Button size="small" className="history-toggle" aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen(open => !open)}>{navigator.language.startsWith('pt') ? 'Histórico' : 'History'}</Button>{historyReader && (opening || (!found && (page.error || focus.error || focus.data))) ? <ArchivePage {...props} runtimeContext={{ ...props.runtimeContext, selectedRuntimeBindingId: historyReader }}
                key={conversationKey} historyHeaderTarget={historyHeaderTarget}
                loadMessageMenu={acting ? loadMessageMenu : undefined} transcriptActions={messageActions.transcript} viewerBindingId={viewerBindingId} openingUnread={opening?.unread} conversation={entryOf(selected)} arrivalSignal={arrivals} pendingTranscript={sendAs ? pending.transcript : undefined}/> : null}</div>
              {!found && (page.loading || focus.loading) ? <span role="status">Checking membership…</span>
                : !found && (page.error || focus.error) ? <Alert tone="error" title="Cannot verify the sender" action={<Button onClick={() => { page.reload(); focus.reload(); }}>Retry</Button>} />
                : !sendAs || selected.former
                ? <BodyText type="secondary">{reader ? 'No bot of this crew is in this chat any more: its retained history is read only.' : 'No bot of this crew can read this chat.'}</BodyText>
                : unavailable ? <Space wrap><BodyText>Sender unavailable. Your draft is saved.</BodyText>
                  {candidates.filter(b=>senders.includes(b) && !selected.bots.some(x=>x.bindingId===b.bindingId && x.canSend===false)).map(b=>
                    <Button key={b.bindingId} onClick={()=>setSendAs(b.bindingId)}>Use {b.name}</Button>)}</Space>
                : <><div className="conversation-composer-slot" hidden={Boolean(messageActions.bar)}><MessageComposer key={`${sendAs}:${chatId}`} runtimeBindingId={sendAs} chatId={chatId} label={title} compact chatSurface={chatSurface} presenceActive={chatVisible} reply={reply} onReplyConsumed={() => setReply(null)}
                    edit={edit} onEditDone={() => setEdit(null)}
                    {...(acting ? { loadLastEdit: async () => (await loadMessageMenu(shownChatId, undefined)).actions.find(action => action.id === 'edit')?.run } : {})}
                    senderControl={composerSender} senderReason={senders.length>1 ? reason : ''}
                    sharedContact={sharedContact?.chatId === chatId ? sharedContact : undefined} onSharedContactConsumed={() => setSharedContact(undefined)}
                    panelHost={panelHost} pluginTools={surfaces.data?.composerTools ?? []} onAuthLost={props.onAuthLost} senderName={senderName}
                    trackSend={(id, content, retry, quote, consumeDraft) => {
                      followComposerSend();
                      return pending.track(id, content, retry, quote ?? reply ?? undefined, consumeDraft);
                    }}
                    onQueued={() => {
                      used(sendAs);
                      if (selectedChat.current.chatId !== chatId || selectedChat.current.sendAs !== sendAs) return;
                      page.reload();
                      arrivals.notify();
                    }}/></div>{messageActions.bar}</>}
            </>}
          </section>
          <section hidden={!settingsOpen} id="panel-settings"
            aria-label="Conversation settings"
            className="conversation-settings-panel">{settingsOpen ? <>
            <AdwaitaHeaderBar title={<Heading level={4}>{t('Conversation settings', 'Definições da conversa')}</Heading>}
              end={<Button ref={settingsClose} variant="text" aria-label={t('Close settings', 'Fechar definições')}
                icon={<X size={17} />} onClick={dismissSettings} />} />
            <div className="conversation-settings" key={`${reader}:${chatId}:settings`}>
            {surfaces.error ? <Alert withIcon tone="warning" title="Chat extensions are unavailable"
              action={<Button onClick={surfaces.reload}>Retry</Button>} /> : null}
            {senders.length > 1 ? <Section boxed><ComboRow label="WhatsApp Settings As">{senderSwitch}</ComboRow></Section> : null}
            <ChatPanelsContext.Provider value={panelHost}>
            {selected.kind === 'personal'
              ? <ContactSettingsPanel runtimeBindingId={reader} chatId={chatId} label={title}
                contact={contact} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
                groups={new Map(loaded.filter(row => row.chat.kind === 'group').map(row => [row.chat.id, row.chat.title]))}
                onOpenChat={id => select(id)} onShareContact={shareContact} onContactChanged={eventRefresh.request} chatSettings={chatSettings} extraPages={extraPages} />
              : <GroupDetailWorkspace avatarUrl={selected.avatarDataUrl} parentName={selected.parentName ?? found?.community?.root.title}
                selected={selectedGroup ?? { group: { id: chatId, chatId, displayName: title, enrollmentStatus: '' }, kind: selected.kind === 'community' ? 'community' : 'standalone' }}
                runtimeBindingId={reader} nativeCatalogControls={nativeCatalog.data?.controls}
                dialogs={dialogs} onChanged={reload} openGroupInfo={id => update({ chatId: id, panel: 'settings' }, false, ['info'])}
                createChild={() => setDialog({ kind: 'child', bindingId: reader })}
                groupDirectory={linked => renderGroupDirectory(linked)} chatSettings={chatSettings} extraPages={extraPages} />}
            </ChatPanelsContext.Provider>
          </div></> : null}</section>
          {!['chat', 'settings'].includes(panel) ? <Button onClick={() => selectPanel('chat')}>Return to chat</Button> : null}
        </div>
      </> : <div className="conversation-welcome"><AdwaitaStatusPage icon={<MessageCircle />} title="Choose a chat or a person" /></div>}
    </main>
    <CreateGroupDrawer open={dialog?.kind === 'group'} runtimeBindingId={dialog?.bindingId ?? employer} scopes={profileOptions} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
    <CreateCommunityDrawer open={dialog?.kind === 'community'} runtimeBindingId={dialog?.bindingId ?? employer} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
    <CreateCommunityChildGroupDrawer open={dialog?.kind === 'child'} parentCommunity={selectedGroup?.kind === 'community' ? selectedGroup.group : undefined} runtimeBindingId={dialog?.bindingId ?? reader} scopes={profileOptions} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
  </ConversationSplitPane>
    {chatVisible && messageActions.overlay}
    {selected && historyReader && exportKey === conversationKey && <ArchiveExportDialog initialFormat="html"
      close={() => setExportKey('')} chatId={chatId} filters={DEFAULT_ARCHIVE_FILTERS}
      runtimeBindingId={historyReader} exportApiPath="/api/v1/chat/archive-export" />}
    <NewConversationDialog open={creatingConversation}
      choices={recipientChoices} onSearch={setRecipientQuery} searching={recipients.loading} error={recipients.error}
      onClose={() => setCreatingConversation(false)}
      onOpen={id => { setCreatingConversation(false); select(id); }} />
  </>;
}
