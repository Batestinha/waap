import { archiveChannel, type ArchiveHistoryControls } from '../../../../../integrations/archiveClient';
import { IdentityLabel, identityRenderers } from '../../components/AccountAvatar';
import { useOperatorChoices } from '../../app/AccountContext';
import { filterInbox, rowId } from '../../../../crewInboxContract';
import { assignedBusinessLabels, BusinessLabelChips, BusinessLabelPicker } from './BusinessChatLabels';
import { CrewMessageResults, SearchThisChat, type MessageSearchHit } from './ChatMessageSearch';
import { conversationCapabilities, type ConversationCapabilities } from './conversationCapabilities';
import { postChatAction, requireCompleted } from './conversationActions';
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
import { resolveChatSender, subgroupJoiners } from './chatSender';
import { sessionDrafts } from '../../app/sessionDrafts';
import { useMessageMenu, type EditSelection, type ReplySelection } from "./useMessageMenu";
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';

import { ArrowLeft, MessageCircle, Users, Images, Expand, Minimize2 } from "../../components/ActionSymbols";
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
import { useSelectedUnit } from '../../layout/UnitPicker';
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
import { ChatList, CommunityDirectory, type ChatListFilters } from './ChatList';
import { pluginSettingsPages, wabpSettingsPages, type ServingPaths } from './ChatServing';
import type { ChatSurfaces } from '../../../../chatSurfacesContract';
import { pagePath, useCrew } from '../crew/crewModel';
import type { CrewInbox, InboxChat, InboxCommunity, InboxItem, InboxSort } from '../../../../crewInboxContract';
import type { ChatServing } from '../../../../chatServingContract';

const SETTINGS_KEYS = ['pluginSection', 'linkedPlugin', 'linkedTool', 'linkedPlacement', 'linkedPanel', 'info'];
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
 * Chats (USER 12-11): one unit inbox and composer. The list is the crew's inbox and contact list at once; an open chat is
 * read and answered as one crew bot ("Send as"), and its Settings show WhatsApp's own settings, then waap's (who serves
 * the chat, read only) and the plugins'.
 */
export function ConversationsPage(props: RoutedPageProps) {
  const { toast, dialogs } = useFeedback();
  const split = useConversationSplit();
  const wideReader = useMediaQuery('(min-width: 1340px)');
  const location = useLocation();
  const current = useSelectedUnit()?.active;
  const legacy = useCrew(props);
  const managementUnit = current?.id;
  const crew = current ? { crewId: current.crewId, bindingId: current.bindings[0] ?? '', name: current.name } : legacy;
  const crewId = crew?.crewId ?? '';
  const employer = crew?.bindingId ?? '';
  const [params, setParams] = useSearchParams();
  const prefs=useOperatorChoices();
  const inboxKey='inbox/'+(managementUnit ?? crewId);
  const preferredInbox = params.get('exclusive') ?? (params.has('chatId') ? '' : prefs?.choices[inboxKey]) ?? '';
  const exclusive = current && !current.bindings.includes(preferredInbox) ? '' : preferredInbox;
  const lastChatKey = inboxKey+'/'+exclusive;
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

  // The list: the unit's inbox, filtered, sorted and paged by the server; "Show more" appends the next page.
  const listInput = crewId ? { crewId, managementUnit, ...(exclusive?{exclusiveBindingId:exclusive}:{}), ...(search ? { query: search.slice(0, 120) } : {}), filter: filters.filter, sort: filters.sort, fixtures: filters.fixtures,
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
  const focus = useDirectoryRead<CrewInbox>('crew.inbox', crewId && ((chatId && (!inList || inList.chat.kind === 'community') && page.data) || unitId)
    ? { crewId, managementUnit, pageSize: 1, ...(unitId ? { unitId } : { chatId,...(thread?{focusBindingId:thread}:{}) }) } : null, props.refreshKey, props.onAuthLost);
  useEffect(() => {
    const root = focus.data?.focus?.chat.id;
    if (unitId && root) update({ chatId: root, unit: '', unitId }, true);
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
  const senderMemoryKey = `sender/${managementUnit ?? crewId}/${chatId}`;
  const preferredSender=thread || prefs?.choices[senderMemoryKey] || '';
  const candidates=bots.filter(bot=>{
    const runtime=props.runtimeContext.state?.bots.find(b=>b.runtimeBindingId===bot.bindingId);
    return runtime?.running!==false && (!runtime?.whatsAppSessionState || runtime.whatsAppSessionState==='READY');
  });
  const { senders, sendAs, reader, reason } = resolveChatSender(bots, !found && current ? null : selected, employer,
    preferredSender, selected?.kind==='personal' ? exclusive : '');
  const unavailable=!!found && !!sendAs && (!candidates.some(b=>b.bindingId===sendAs) ||
    (selected?.kind==='group' && (!!preferredSender && preferredSender!==sendAs || selected.bots.some(b=>b.bindingId===sendAs && b.canSend===false))));
  const setSendAs = (bindingId: string) => { prefs?.remember(senderMemoryKey,bindingId); update({ as: bindingId }, true); };
  const setTarget=prefs?.setChatSender;
  useEffect(()=>{setTarget?.(sendAs);return ()=>setTarget?.('');},[sendAs,setTarget]);
  const historyReader = !found && current ? '' : selected?.historyOnly ? selected.threadBindingId ?? '' :
    chatId.endsWith('@g.us') && managementUnit !== 'unassigned' ? employer : reader;
  const viewerBindingId = chatId.endsWith('@g.us') ? sendAs || historyReader : historyReader;
  const needsActionFocus = Boolean(found && sendAs && sendAs !== found.chat.actionBindingId);
  const actionFocus = useDirectoryRead<CrewInbox>('crew.inbox', crewId && needsActionFocus
    ? { crewId, managementUnit, chatId, pageSize: 1, focusBindingId: sendAs } : null, props.refreshKey, props.onAuthLost);
  const actionChat = needsActionFocus ? actionFocus.data?.focus?.chat : found?.chat;

  // Unassigned conversations may belong to any account. A former bot can only read its own history.
  const viewerCrew = (managementUnit === 'unassigned' || selected?.historyOnly) && viewerBindingId ? viewerBindingId : crewId;
  const opening = useChatOpening(viewerCrew, found?.chat.id ?? chatId, found ? viewerBindingId : '');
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
  const community = selected?.kind === 'community';
  const mediaOpen = panel === 'chat' && !community && Boolean(historyReader) && params.get('section') === 'media';
  const searchOpen = panel === 'chat' && !mediaOpen && (community || Boolean(historyReader)) && params.get('chatSearch') === 'open';
  const [expandedGallery, setExpandedGallery] = useState(false);
  const [groupQuery, setGroupQuery] = useState('');
  const [galleryTarget, setGalleryTarget] = useState<HTMLDivElement | null>(null);
  const sideOpen = settingsOpen || mediaOpen || (searchOpen && !community);
  const alongside = wideReader && !(mediaOpen && expandedGallery);
  const chatVisible = sideOpen ? alongside : panel === 'chat';
  useEffect(() => { setExpandedGallery(false); }, [mediaOpen, chatId]);
  useEffect(() => { setGroupQuery(''); }, [searchOpen, chatId]);
  const presence = useChatPresence(viewerCrew, found?.chat ?? null, viewerBindingId, chatVisible && !selected?.historyOnly);
  const sender = bots.find(bot => bot.bindingId === sendAs);
  const senderName = sender?.name ?? '';

  const [reply, setReply] = useState<ReplySelection | null>(null);
  const [edit, setEdit] = useState<EditSelection | null>(null);
  const [sharedContact, setSharedContact] = useState<{ chatId: string; name: string; phone: string }>();
  const [dialog, setDialog] = useState<{ kind: string; bindingId: string } | null>(null);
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
  useEffect(() => {
    if (managementUnit !== 'unassigned') return;
    window.addEventListener('waap:chat-activity', eventRefresh.request);
    return () => window.removeEventListener('waap:chat-activity', eventRefresh.request);
  }, [managementUnit, eventRefresh]);
  useChatEvents(viewerCrew, hint => {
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
  const serving = useDirectoryRead<ChatServing>('chat.serving', crewId && chatId && settingsOpen ? { crewId: viewerCrew, chatId } : null, props.refreshKey, props.onAuthLost);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const profileList = useOptionalPageData<JsonRecord[]>(employer && (filtersOpen || dialog || filters.profileId || params.get('filters')) ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId: employer }) : null, props.refreshKey, props.onAuthLost);
  const profileOptions = namedProfiles(profileList.data);
  const selectedGroup = groups.data && isGroup ? groupSelectionForChatId(groups.data, chatId) : null;
  // A directory opened here needs one live lookup. Inbox polling reads stored rows without querying WhatsApp again.
  const communityDirectory = useOptionalPageData<{
    nativeControls?: { controls: Array<{ descriptor: { id: string }; availability: { visible: boolean; enabled: boolean } }> };
    linkedGroups?: Array<{ chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean }> }>(
    reader && community ? withQueryParams(`/api/v1/groups/${encodeURIComponent(chatId)}/live`, { runtimeBindingId: reader }) : null,
    0, props.onAuthLost);
  const contact = contacts.data?.rows.find(row => row.wid === chatId || row.chatId === chatId || asArray(row.aliases).includes(chatId));
  const reload = () => { page.reload(); focus.reload(); groups.reload(); communityDirectory.reload(); serving.reload(); };

  const entries = useMemo(() => loaded.map(row => entryOf(row.chat)), [loaded]);
  const select = (id: string, binding='') => {
    update({ chatId: id, as:binding, exclusive }, false, ['inbox', 'panel', 'focusMessage', 'messageId', 'messageSnapshot', 'mediaSnapshot',
      'section', 'chatSearch', 'cursor', 'page', 'mediaCursor', 'mediaPage', 'unit', ...SETTINGS_KEYS]);
  };
  const showList = () => setParams(inboxListSearch(params));
  const selectPanel = (value: 'chat' | 'settings' | 'search' | 'media', info = '') => update({
    panel: value === 'settings' ? 'settings' : '', info, chatSearch: value === 'search' ? 'open' : '',
    section: value === 'media' ? 'media' : ''
  }, false, [...SETTINGS_KEYS, 'mediaCursor', 'mediaPage', 'mediaSnapshot']);
  const settingsToggle = useRef<HTMLButtonElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const mediaToggle = useRef<HTMLButtonElement>(null);
  const panelClose = useRef<HTMLButtonElement>(null);
  const dismissPanel = () => {
    const trigger = settingsOpen ? settingsToggle : mediaOpen ? mediaToggle : searchToggle;
    selectPanel('chat');
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  useEffect(() => {
    if ((settingsOpen && !params.has('info')) || mediaOpen) panelClose.current?.focus({ preventScroll: true });
  }, [settingsOpen, mediaOpen]);
  useEffect(() => {
    if (!sideOpen && !searchOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[aria-modal="true"], [role="menu"]:not([hidden])')) return;
      if (mediaOpen && expandedGallery) setExpandedGallery(false);
      else dismissPanel();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [sideOpen, params, expandedGallery]);
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [recipientQuery, setRecipientQuery] = useState('');
  // Search within the active unit independently of the current list's filters and pagination.
  const recipients = useDirectoryRead<CrewInbox>('crew.inbox', creatingConversation && crewId
    ? { crewId, managementUnit, ...(recipientQuery ? { query: recipientQuery } : {}), when: 'current', pageSize: 30 }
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
    target: { crewId: viewerCrew, chatId: shownChatId, binding: acting, archiveBinding: historyReader },
    host: archiveHost, arrivals, archiveChannel, onAuthLost: props.onAuthLost, activity: eventRefresh.request
  });
  const loadMessageMenu = useMessageMenu({ panelHost, crewId: viewerCrew, runtimeBindingId: acting, conversationId: shownChatId, entries,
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
    if (!group && !keepSearch && item.chatId !== shownChatId) {
      // A stored message can carry the person's other WhatsApp id. Page cursors belong to the list's id.
      const named = (chat: InboxChat) => chat.id === item.chatId || chat.aliases?.includes(item.chatId);
      targetChatId = loaded.find(row => named(row.chat))?.chat.id ?? (await api<{ result: CrewInbox }>(
        '/api/v1/operator-console/actions/crew.inbox', { method: 'POST', bodyJson: { crewId, managementUnit, chatId: item.chatId, pageSize: 1 } }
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
  const [headerCaps, setHeaderCaps] = useState<{ key: string; caps: ConversationCapabilities }>();
  const rowBinding = actionChat?.id === shownChatId ? actionChat.actionBindingId ?? '' : '';
  const rowKey = JSON.stringify([crewId, rowBinding, shownChatId]);
  useEffect(() => {
    if (community || !rowBinding || !shownChatId) return;
    let active = true;
    void conversationCapabilities(rowBinding, shownChatId).then(caps => {
      if (active) setHeaderCaps({ key: rowKey, caps });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [rowKey, rowBinding, shownChatId, community]);
  const showStars = (inChat: boolean) => {
    const bindings = inChat ? bots.filter(bot => bot.bindingId === acting) : bots;
    if (!bindings.length) return;
    const open = async (item: StarredItem, binding: string) => {
      if (selectedChat.current.crewId !== crewId) return;
      if (inChat && chatVisible && acting === binding && [shownChatId, chatId].includes(item.chatId)) {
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
  if (!crew) return <Alert tone="info" title="Choose a management unit to open its chats." />;

  const communityChildren = groups.data?.communities.find(node => node.community.chatId === chatId);
  const registeredChildren = communityChildren ? [...communityChildren.announcementGroups, ...communityChildren.childGroups] : [];
  const liveChildren = communityDirectory.data?.linkedGroups;
  const children = liveChildren ?? registeredChildren.filter(group => !groupDeparture(group));
  const fullCommunity = focus.data?.crewId === crewId && focus.data.focus?.community?.root.id === chatId
    ? focus.data.focus.community : found?.community;
  // The chosen bot still scopes the directory. Sidebar search, filters and page do not.
  const scoped = fullCommunity && exclusive ? filterInbox([{ type: 'community', community: fullCommunity }],
    { crewId, exclusiveBindingId: exclusive })[0] : undefined;
  const source = exclusive ? scoped?.type === 'community' ? scoped.community : undefined : fullCommunity;
  const directoryCommunity: InboxCommunity = source ? { ...source, children: source.children.map(clearBadge) }
    : { root: selected!, children: [], former: [] };
  const formerIds = new Set(fullCommunity?.former.flatMap(fold => fold.chats.map(chat => chat.id)));
  const currentIds = new Set(directoryCommunity.children.map(chat => chat.id));
  const registeredIds = new Set(fullCommunity?.children.map(chat => chat.id));
  const directoryLinks = children.filter(group => !formerIds.has(group.chatId) && (!exclusive ||
    currentIds.has(group.chatId) || (reader === exclusive && !registeredIds.has(group.chatId))));
  const availableMembers = senders.filter(bot => candidates.some(candidate => candidate.bindingId === bot.bindingId));
  const joinButton = (group: { chatId: string; displayName: string; isCommunityAnnounce?: boolean }, linked: boolean) => {
    if (!linked || !community || group.isCommunityAnnounce || formerIds.has(group.chatId)) return null;
    const registered = registeredChildren.find(child => child.chatId === group.chatId);
    const child = fullCommunity?.children.find(chat => chat.id === group.chatId);
    const choices = subgroupJoiners(availableMembers, child, exclusive,
      registered && !groupDeparture(registered) && registered.latestCapability?.botIsMember !== false ? reader : undefined);
    const first = choices[0];
    if (!first) return null;
    const confirmJoin = (bot: typeof first) => dialogs.confirm({
      title: t(`Join ${group.displayName} as ${bot.name}?`, `Entrar em ${group.displayName} como ${bot.name}?`),
      confirm: { onPress: async () => {
        const result = await api<{ status?: string }>('/api/v1/whatsapp/chat-actions', { method: 'POST',
          bodyJson: { runtimeBindingId: bot.bindingId, chatId, confirm: true, operation: { kind: 'join-subgroup', groupId: group.chatId } } });
        void toast.success(result.status === 'pending'
          ? t(`Join request sent as ${bot.name}.`, `Pedido enviado como ${bot.name}.`)
          : t(`Joined as ${bot.name}.`, `Entrou como ${bot.name}.`));
        reload();
      } }
    });
    const label = t('Join as', 'Entrar como');
    return <span key="join" className="community-join">
      {choices.length === 1
        ? <Button size="small" onClick={() => confirmJoin(first)}>{label} {first.name}</Button>
        : <ActionMenu placement="bottomRight" actions={choices.map(bot => ({ key: bot.bindingId,
            label: <IdentityLabel members={[{ name: bot.name, src: bot.avatarDataUrl }]} label={bot.name} /> }))}
            onAction={key => { const bot = choices.find(item => item.bindingId === key); if (bot) confirmJoin(bot); }}>
            <Button size="small" aria-label={t(`Choose a bot to join ${group.displayName}`, `Escolher um bot para entrar em ${group.displayName}`)}>
              {label}… <ChevronDown size={14} aria-hidden />
            </Button>
          </ActionMenu>}
    </span>;
  };
  const renderChild = (group: { chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean }, linked = false) => {
    const join = joinButton(group, linked);
    return <ListRow actions={join ? [join] : []}>
      <Button variant="text" fullWidth className="community-chat-link" onClick={() => select(group.chatId)}>
        <Users size={18}/>{group.displayName}{group.isCommunityAnnounce ? ' · Announcements' : group.isGeneralSubgroup ? ' · General' : ''}<ChevronRight size={16}/></Button>
    </ListRow>;
  };
  const renderGroupDirectory = (linked: typeof liveChildren, query = '') => {
    const term = query.trim().toLocaleLowerCase();
    const current: Parameters<typeof renderChild>[0][] = (linked ?? children).filter(row => !loaded.find(entry => entry.chat.id === row.chatId)?.chat.dismantled);
    const matches = term ? current.filter(row => [row.displayName, row.chatId, row.isCommunityAnnounce ? 'Announcements' : '',
      row.isGeneralSubgroup ? 'General' : ''].some(value => value.toLocaleLowerCase().includes(term))) : current;
    if (term && !matches.length && !communityDirectory.loading) return <BodyText>{t('No matching groups', 'Nenhum grupo encontrado')}</BodyText>;
    return <RecordList<(typeof current)[number]> getRowKey="chatId" loading={panel === 'chat' && communityDirectory.loading && !current.length}
      records={matches} renderRow={child => renderChild(child, linked !== undefined)} />;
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
          aria-label={`Send as ${senderName}`}
          title={`Send as ${senderName}`}>
          <strong><IdentityLabel members={senderFaces(sendAs)} label={senderName} /></strong><ChevronDown size={14} aria-hidden /></Button>
      </ActionMenu>;

  const communityParent = selected?.parentId || (found?.community?.root.id !== selected?.id ? found?.community?.root.id : undefined);
  const communityName = selected?.parentName ?? found?.community?.root.title ?? 'Community';
  const announcement = selected?.role === 'announcement';
  const parentIsTitle = announcement && communityName === title;
  const memberNames = !community && !announcement && opening?.members.length
    ? opening.members.slice(0, 3).map(name => name.length > 24 ? name.slice(0, 23) + '…' : name).join(', ')
      + (opening.members.length > 3 || (selected?.members ?? 0) > 3 ? '…' : '')
    : undefined;
  const titleContext = selected && <Space className={`conversation-title-context${communityParent ? ' has-parent' : ''}${presence.subtitle ? ' has-presence' : ''}`} size={4} wrap>
    {selected.kind === 'group' && selected.role !== 'announcement' && !presence.subtitle && !memberNames && selected.members != null &&
      <BodyText type="secondary">{selected.members} {t('members', 'membros')}</BodyText>}
    {announcement && !parentIsTitle && <BodyText type="secondary">{t('Announcements', 'Anúncios')}</BodyText>}
    {presence.subtitle ? <BodyText className="conversation-presence" type="secondary" role="status">{presence.subtitle}</BodyText>
      : memberNames && <BodyText type="secondary" role="status">{memberNames}</BodyText>}
    {communityParent
      ? <Button className="conversation-parent" title={communityName} variant="link" size="small" onClick={() => select(communityParent)}>
        {parentIsTitle ? t('Announcements', 'Anúncios') : communityName} <ChevronRight size={12} /></Button>
      : !presence.subtitle && !memberNames && (selected.kind !== 'group' || selected.members == null) && <BodyText type="secondary">{selected.kind === 'personal' ? `Person${selected.phone ? ` · ${selected.phone}` : ''}` : community
        ? [new Set([...currentIds, ...directoryLinks.map(chat => chat.chatId)]).size + t(' groups', ' grupos'), selected.members != null && selected.members + t(' members', ' membros')].filter(Boolean).join(' · ')
        : 'Group'}</BodyText>}
  </Space>;
  const settingsTab = tabs.find(item => item.id === 'settings');
  const labelCatalog = (inbox ?? focus.data)?.organization;
  const labelChoices = labelCatalog?.businessLabels?.[surfaceBot];
  const headerLabels = selected ? assignedBusinessLabels(selected, surfaceBot, labelCatalog) : [];
  const caps = headerCaps?.key === rowKey ? headerCaps.caps : undefined;
  const availableRowActions = supportedMenuActions(!community && actionChat && rowBinding && caps
    ? rowActions(actionChat, { header: true, caps }) : []);
  const canManage = (id: string) => props.canAggregate && communityDirectory.data?.nativeControls?.controls.some(
    control => control.descriptor.id === id && control.availability.visible && control.availability.enabled);
  const searchLabel = community ? t('Search groups', 'Pesquisar grupos') : t('Search this chat', 'Pesquisar nesta conversa');
  const mediaLabel = t('Media and documents', 'Multimédia e documentos');
  const infoLabel = selected?.kind === 'personal' ? t('Contact info', 'Informações do contacto')
    : community ? t('Community info', 'Informações da comunidade') : t('Group info', 'Informações do grupo');
  const extensions = chatMenu.map((slot, i) => ({
    key: 'chat-tool-' + i, label: <span className="plugin-menu-label">{slot.title}<PluginAttribution name={slot.pluginName} /></span>,
    onClick: () => { dialogs.show({ title: slot.title, width: 680, closable: true, content: <InlinePanel host={panelHost} slot={slot} /> }); }
  }));
  const chatTools = (history?: ArchiveHistoryControls) => {
    const items: ActionMenuItem[] = [
      ...(settingsTab ? [{ key: 'info', label: infoLabel, onClick: () => selectPanel('settings') }] : []),
      ...(community && settingsTab ? [
        { key: 'groups', label: t('Manage groups', 'Gerir grupos'), onClick: () => selectPanel('settings', 'groups') },
        ...(canManage('community.members.add') ? [{ key: 'members', label: t('Add members', 'Adicionar membros'),
          onClick: () => selectPanel('settings', 'members') }] : []),
        ...(canManage('community.inviteLink.view') ? [{ key: 'invite', label: t('Invite via link', 'Convidar através de ligação'),
          onClick: () => selectPanel('settings', 'invite') }] : []),
        ...(canManage('community.childGroups.create') ? [{ key: 'create', label: t('Create group', 'Criar grupo'),
          onClick: () => setDialog({ kind: 'child', bindingId: reader }) }] : []),
        ...(reader ? [{ key: 'refresh-groups', label: t('Refresh groups', 'Atualizar grupos'),
          disabled: communityDirectory.loading, onClick: reload }] : [])
      ] : []),
      ...(acting ? [
        ...(chatVisible && !messageActions.bar && opening ? [{
          key: 'select', label: t('Select messages', 'Selecionar mensagens'), onClick: messageActions.select
        }] : []),
        { key: 'starred', label: starredTitle(), onClick: () => showStars(true) }
      ] : []),
      ...(labelChoices?.length && acting && props.canAggregate ? [{
        key: 'labels', label: t('Business labels', 'Etiquetas comerciais'), onClick: () => {
          const picker = dialogs.show({ title: t('WhatsApp Business labels', 'Etiquetas do WhatsApp Business'), actions: null, closable: true,
            content: <BusinessLabelPicker labels={labelChoices} assigned={headerLabels.map(label => label.id)}
              target={{ runtimeBindingId: surfaceBot, chatId }} close={() => picker.destroy()} changed={eventRefresh.request} /> });
        }
      }] : []),
      ...(availableRowActions.length ? [{ key: 'organize-divider', type: 'divider' as const }] : []),
      ...availableRowActions,
      ...(!community && historyReader ? [{ key: 'archive-divider', type: 'divider' as const }, { key: 'export', icon: <Download size={16} />,
        label: t('Export conversation', 'Exportar conversa'), onClick: () => setExportKey(conversationKey) }] : []),
      ...(history && chatVisible ? [{ key: 'history', label: t('History', 'Histórico'),
        children: history.actions.filter(action => action.key !== 'download') }] : []),
      ...(extensions.length ? [{ key: 'extensions', label: t('Extensions', 'Extensões'), children: extensions }] : [])
    ];
    return items.length > 0 && <ActionMenu menuClassName="chat-tools-menu" actions={items}>
      <Button variant="text" aria-label="Chat tools" title={t('Chat tools', 'Ferramentas da conversa')} icon={<ActionIcon name="overflow" />} />
    </ActionMenu>;
  };
  const showMessage = (id: string) => {
    if (chatVisible && acting && archiveHost.current?.querySelector('iframe')) messageActions.jump(id, false);
    else void openLocatedMessage({ id, chatId: shownChatId }, viewerBindingId, chatVisible).catch(error => toast.error(errorMessage(error)));
  };
  const back = <Button className="conversation-back" variant="text" aria-label="Back to chats"
    icon={<ArrowLeft size={20} />} onClick={showList} />;
  return <>
    <PageActions
      primary={selected ? undefined : { id: 'new-message', label: 'New chat', icon: <Plus size={20} />, run: newConversation }}
      secondary={selected ? [{ id: 'new-message', label: 'New chat', icon: <Plus size={20} />, run: newConversation }] : []}
      menu={[asBot('group', 'Create group'), asBot('community', 'Create community'), asBot('join', 'Join by invite')].map(item => {
        const dispatch = (key: string) => {
          const [kind = '', bindingId = employer] = key.split(':');
          if (kind === 'join') join(bindingId); else setDialog({ kind, bindingId });
        };
        return { ...item, onClick: () => dispatch(item.key),
          children: item.children?.map(child => ({ ...child, onClick: () => dispatch(child.key) })) };
      })}
      extra={<SyncChatsAndContacts compact runtimeBindingId={employer} runtimeBindingIds={bots.map(bot => bot.bindingId)} onSynced={reload} />}
    />
    <ConversationSplitPane className={`conversation-workspace${selected ? ' has-conversation' : ''}`}
      initialWidth={380} storageKey="wabp-conversation-list-width">
    <ChatList crewId={crewId} inbox={inbox} loading={page.loading} error={page.error} selectedId={selected ? rowId(selected) : ''} exclusive={exclusive} onExclusive={id=>{
        prefs?.remember(inboxKey,id);
        update({exclusive:id,inbox:'list'},false,['chatId','as','panel','unit','focusMessage','messageSnapshot','messageId','cursor']);
      }} focusedChat={!exclusive && !inList ? found?.chat : undefined}
      query={query} onQuery={setQuery} filters={filters} filterChips={filterChips} profiles={profileOptions}
      filtersOpen={filtersOpen} onFiltersOpen={setFiltersOpen} profileState={profileList}
      typing={presence.typing} rowActions={rowActions} onFilters={setFilters} onSelect={chat => select(chat.id,chat.threadBindingId)}
      messageResults={<CrewMessageResults managementUnit={managementUnit} crewId={crewId} query={query} onAuthLost={props.onAuthLost}
        open={hit => { void openLocatedMessage(hit, hit.runtimeBindingId).catch(error => toast.error(errorMessage(error))); }} />}
      onMore={page.more} moreBusy={page.moreBusy} onStarred={bots.length ? () => showStars(false) : undefined}
      />
    <main ref={chatSurface} className="conversation-main" aria-label={selected ? `Conversation with ${title}` : 'Conversation'}>
      {selected ? <>
        <div className="conversation-adwaita-header"><AdwaitaHeaderBar
          title={<div className="conversation-adwaita-title">
            <button type="button" className="conversation-name" title={title} aria-label={infoLabel + ' · ' + title}
              disabled={!settingsTab} onClick={() => selectPanel('settings')}><strong>{title}</strong></button>
            {titleContext}<BusinessLabelChips labels={headerLabels} /></div>}
          start={<>{split && back}<button type="button" className="conversation-avatar" aria-label={infoLabel}
            title={infoLabel} disabled={!settingsTab} onClick={() => selectPanel('settings')}>
            <ConversationAvatar size={32} src={selected.avatarDataUrl} kind={selected.kind} label={title} /></button></>}
          end={<>
            {(community || historyReader) && <Button ref={searchToggle} variant="text" aria-label={searchLabel} title={searchLabel}
              aria-expanded={searchOpen} icon={<Search size={16} />} onClick={() => searchOpen ? dismissPanel() : selectPanel('search')} />}
            {!community && historyReader && <Button ref={mediaToggle} variant="text" aria-label={mediaLabel} title={mediaLabel}
              aria-expanded={mediaOpen} icon={<Images size={16} />} onClick={() => mediaOpen ? dismissPanel() : selectPanel('media')} />}
            {settingsTab && <Button ref={settingsToggle} variant="text" aria-label={stringValue(settingsTab.label)}
              title={stringValue(settingsTab.label)} aria-expanded={settingsOpen} icon={<Settings size={16} />}
              onClick={() => settingsOpen ? dismissPanel() : selectPanel('settings')} />}
            <div className="conversation-tools-slot" ref={setHistoryHeaderTarget} />
            <div className="conversation-tools-fallback">{chatTools()}</div>
          </>} /></div>
        <div className={`conversation-body${sideOpen && alongside ? ' has-side-settings' : ''}`}>
          <section id="panel-chat"
            aria-label={community ? 'Community conversations' : 'Messages'}
            className="conversation-chat" hidden={!chatVisible}>
            {community ? <div className="conversation-settings community-directory">
              {searchOpen ? <div className="chat-search-controls">
                <Input autoFocus prefix={<Search size={16} />} aria-label={searchLabel} placeholder={searchLabel}
                  value={groupQuery} onChange={event => setGroupQuery(event.target.value)} />
                <Button variant="text" aria-label={t('Close search', 'Fechar pesquisa')} icon={<X size={17} />} onClick={dismissPanel} />
              </div> : <Heading level={4}>{t('Community conversations', 'Conversas da comunidade')}</Heading>}
              {!liveChildren && !communityDirectory.loading ? <BodyText type="secondary">Showing groups from the last sync</BodyText> : null}
              <CommunityDirectory community={directoryCommunity} linked={directoryLinks} crewId={crewId} bots={bots}
                sort={filters.sort} search={searchOpen ? groupQuery : ''} loading={communityDirectory.loading || focus.loading}
                typing={presence.typing} rowActions={rowActions} onSelect={chat => select(chat.id, chat.threadBindingId)}
                join={id => {
                  const link = liveChildren?.find(row => row.chatId === id);
                  return link && !formerIds.has(id) ? joinButton(link, true) : null;
                }} />
            </div> : <>
              {acting && isGroup && <PinnedMessageBanner key={conversationKey} chatId={shownChatId} binding={acting} archiveBinding={historyReader}
                revision={messageActions.pinsRevision} jump={messageActions.jump}
                menu={id => loadMessageMenu(shownChatId, id)}
                unpin={async id => {
                  const action = (await loadMessageMenu(shownChatId, id)).actions.find(item => item.id === 'unpin-message');
                  if (action) await action.run();
                }} />}
              <div ref={archiveHost} className="conversation-history">
                {historyReader && (opening || (!found && (page.error || focus.error || focus.data))) ? <ArchivePage {...props} runtimeContext={{ ...props.runtimeContext, selectedRuntimeBindingId: historyReader }}
                key={conversationKey} historyHeaderTarget={historyHeaderTarget} presentation={{ renderHeader: chatTools }}
                gallery={{ target: galleryTarget, presentation: { onShowMessage: showMessage,
                  renderHeader: ({ actions, mediaCount, page, pageCount }) => <div className="conversation-gallery-nav">
                    <BodyText type="secondary">{t('Media', 'Multimédia')}{mediaCount != null && ` (${mediaCount})`}</BodyText>
                    {pageCount > 1 && <><span>{page} / {pageCount}</span>
                      {actions.filter(action => ['previous', 'next'].includes(String(action.key))).map(action =>
                        <Button key={action.key} variant="text" disabled={action.disabled} aria-label={String(action.label)}
                          icon={action.key === 'previous' ? <ArrowLeft size={16} /> : <ChevronRight size={16} />}
                          onClick={() => action.onClick?.({ key: String(action.key) })} />)}</>}
                  </div> } }}
                loadMessageMenu={acting ? loadMessageMenu : undefined} transcriptActions={messageActions.transcript} viewerBindingId={viewerBindingId} openingUnread={opening?.unread} conversation={entryOf(selected)} arrivalSignal={arrivals} pendingTranscript={sendAs ? pending.transcript : undefined}/> : null}</div>
              {!found && (page.loading || focus.loading) ? <span role="status">Checking membership…</span>
                : !found && (page.error || focus.error) ? <Alert tone="error" title="Cannot verify the sender" action={<Button onClick={() => { page.reload(); focus.reload(); }}>Retry</Button>} />
                : !sendAs || selected.former
                ? <BodyText type="secondary">{reader ? 'Retained history is read only.' : 'This conversation is unavailable in this unit.'}</BodyText>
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
                      if (selectedChat.current.chatId !== chatId || selectedChat.current.sendAs !== sendAs) return;
                      page.reload();
                      arrivals.notify();
                    }}/></div>{messageActions.bar}</>}
            </>}
          </section>
          {searchOpen && !community && <section className="conversation-settings-panel" aria-label={searchLabel}>
            <AdwaitaHeaderBar title={<Heading level={4}>{searchLabel}</Heading>}
              end={<Button variant="text" aria-label={t('Close search', 'Fechar pesquisa')} icon={<X size={17} />} onClick={dismissPanel} />} />
            <SearchThisChat managementUnit={managementUnit} key={conversationKey} crewId={crewId} chatId={shownChatId} viewerBindingId={viewerBindingId}
              onAuthLost={props.onAuthLost} preview={alongside} close={dismissPanel} jump={hit => showMessage(hit.id)} />
          </section>}
          {mediaOpen && <section className="conversation-settings-panel" aria-label={mediaLabel}>
            <AdwaitaHeaderBar title={<Heading level={4}>{mediaLabel}</Heading>} end={<>
              {wideReader && <Button variant="text" aria-label={expandedGallery ? t('Restore panel', 'Restaurar painel') : t('Expand media', 'Expandir multimédia')}
                icon={expandedGallery ? <Minimize2 size={16} /> : <Expand size={16} />} onClick={() => setExpandedGallery(value => !value)} />}
              <Button ref={panelClose} variant="text" aria-label={t('Close media', 'Fechar multimédia')}
                icon={<X size={17} />} onClick={dismissPanel} /></>} />
            <div ref={setGalleryTarget} data-ui="conversation-gallery" className="conversation-history" />
          </section>}
          <section hidden={!settingsOpen} id="panel-settings"
            aria-label="Conversation settings"
            className="conversation-settings-panel">{settingsOpen ? <>
            <AdwaitaHeaderBar title={<Heading level={4}>{t('Conversation settings', 'Definições da conversa')}</Heading>}
              end={<Button ref={panelClose} variant="text" aria-label={t('Close settings', 'Fechar definições')}
                icon={<X size={17} />} onClick={dismissPanel} />} />
            <div className="conversation-settings" key={`${reader}:${chatId}:settings`}>
            {surfaces.error ? <Alert withIcon tone="warning" title="Chat extensions are unavailable"
              action={<Button onClick={surfaces.reload}>Retry</Button>} /> : null}
            {!community && historyReader && <Button variant="text" icon={<Images size={16} />} onClick={() => selectPanel('media')}>{mediaLabel}</Button>}
            {senders.length > 1 ? <Section boxed><ComboRow label="WhatsApp Settings As">{senderSwitch}</ComboRow></Section> : null}
            <ChatPanelsContext.Provider value={panelHost}>
            {selected.kind === 'personal'
              ? <ContactSettingsPanel runtimeBindingId={reader} chatId={chatId} label={title}
                report={reader && found && props.canAggregate ? <Button variant="text" destructive
                  href={withQueryParams('/native-ui', { runtimeBindingId: reader, chatId, nativePanel: 'report' })}>
                  {t('Report to WhatsApp', 'Denunciar ao WhatsApp')}</Button> : null}
                contact={contact} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
                groups={new Map(loaded.filter(row => row.chat.kind === 'group').map(row => [row.chat.id, row.chat.title]))}
                onOpenChat={id => select(id)} onShareContact={shareContact} onContactChanged={eventRefresh.request} chatSettings={chatSettings} extraPages={extraPages} />
              : <GroupDetailWorkspace avatarUrl={selected.avatarDataUrl} parentName={selected.parentName ?? found?.community?.root.title}
                selected={selectedGroup ?? { group: { id: chatId, chatId, displayName: title, enrollmentStatus: '' }, kind: community ? 'community' : selected.role === 'announcement' ? 'announcement' : 'standalone' }}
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
      close={() => setExportKey('')} chatId={chatId} filters={{ ...DEFAULT_ARCHIVE_FILTERS, since: params.get('since') ?? '', until: params.get('until') ?? '' }}
      runtimeBindingId={historyReader} exportApiPath="/api/v1/chat/archive-export" />}
    <NewConversationDialog open={creatingConversation}
      choices={recipientChoices} onSearch={setRecipientQuery} searching={recipients.loading} error={recipients.error}
      onClose={() => setCreatingConversation(false)}
      onOpen={id => { setCreatingConversation(false); select(id); }} />
  </>;
}
