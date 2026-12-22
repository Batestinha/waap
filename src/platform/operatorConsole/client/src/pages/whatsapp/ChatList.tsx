import { IdentityLabel } from '../../components/AccountAvatar';
import { rowId, sortChats } from '../../../../crewInboxContract';
import { useRef, type ReactNode } from 'react';
import { assignedBusinessLabels, BusinessLabelChips } from './BusinessChatLabels';
import { Ellipsis, Star } from '../../components/ActionSymbols';
import { starredTitle } from './MessageActionDialogs';
import { useMemo, useSyncExternalStore, type ReactElement } from 'react';
import { sessionDrafts } from '../../app/sessionDrafts';
import { PageSearch } from '../../components/PageSearch';
import { PeopleFilters, clearPeopleFilters } from '../../components/PeopleFilters';
import { ComboRow, Section, useIsPhone } from '../../components/modern';
import type { AsyncState } from '../../components/AsyncState';
import { ActionMenu, Button, DrawerPanel, Popover, Segmented, ComboBox, Space, useAppearance, BodyText } from '#ui';
import { SlidersHorizontal } from '../../components/ActionSymbols';
import type { CrewInbox, InboxChat, InboxCommunity, InboxSort } from '../../../../crewInboxContract';
import { readableChatTitle, SharedChatList, type ChatListBlock, type ChatListEntry, type ChatListRowAction, type ChatListTag } from './conversationDirectory';

const STATE_LABEL: Record<string, string> = { left: 'Left', removed: 'Removed', unknown: 'Former', dismantled: 'Dismantled' };
const CHAT_TYPE_PT: Record<string, string> = {
  all: 'Todas', people: 'Pessoas', community: 'Comunidades', standalone: 'Grupos', unread: 'Por ler', favourites: 'Favoritas'
};

export interface ChatListFilters {
  filter: string; sort: InboxSort; fixtures: string; when: string; state: string;
  listKey: string; savedBy: string; inboundTo: string; profileSource: string; profileId: string;
}

export function chatListEntry(chat: InboxChat, typing?: string): ChatListEntry {
  const state = chat.ignored ? 'Ignored' : chat.dismantled ? 'Dismantled' : chat.departure ? STATE_LABEL[chat.departure] : undefined;
  const tags: ChatListTag[] = [
    ...(chat.shared ? [{ label: 'Shared', tone: 'plugin' as const, title: 'This conversation appears in more than one unit' }] : []),
    ...(chat.historyOnly ? [{ label: 'History', tone: 'former' as const, title: 'This bot no longer serves the unit' }] : []),
    ...(chat.fixture ? [{ label: 'Test', tone: 'test' as const }] : []),
    ...(state ? [{ label: state, tone: 'former' as const }] : []),
    ...(chat.annotations ?? []).map(note => ({ label: note.label, tone: 'plugin' as const, title: `From ${note.pluginId}` }))
  ];
  const bindings = new Set(chat.threadBindingId?[chat.threadBindingId]:[chat.actionBindingId, chat.defaultSender, ...chat.bots.map(bot => bot.bindingId),
    ...(chat.drafts ?? []).map(draft => draft.runtimeBindingId)]);
  const stored = new Map((chat.drafts ?? []).map(draft => [`${draft.runtimeBindingId}:${draft.chatId}`, draft]));
  const draft = [...bindings].filter(Boolean).flatMap(binding => [chat.id, ...(chat.aliases ?? [])].map(id => {
    const key = `${binding}:${id}`;
    const local = sessionDrafts.composerMark(key);
    const remote = stored.get(key);
    if (remote && (!local || remote.updatedAt > local.updatedAt)) return { ...remote, text: remote.text.trim() || '…' };
    return local ?? { text: sessionDrafts.get(key).trim(), updatedAt: 0 };
  })).sort((a, b) => b.updatedAt - a.updatedAt).find(entry => entry.text)?.text;
  const markedUnread = chat.unreadCount == null && chat.markedUnread !== true ? undefined : chat.markedUnread;
  return {
    id: rowId(chat), section: chat.section, kind: chat.kind === 'personal' ? 'person' : chat.kind === 'community' ? 'community' : 'group',
    title: readableChatTitle(chat.title, chat.id), avatarDataUrl: chat.avatarDataUrl, lastMessage: chat.lastMessage, lastMessageAt: chat.lastMessageAt,
    unreadCount: chat.former ? 0 : chat.unreadCount ?? undefined,
    markedUnread: chat.former ? false : markedUnread, mentioned: chat.former ? false : chat.mentioned,
    pinned: chat.pinned, muted: chat.mutedUntil === undefined ? undefined : Boolean(chat.mutedUntil && Date.parse(chat.mutedUntil) > Date.now()), archived: chat.archived,
    draft, typing, openable: chat.openable,
    messageCount: chat.messageCount, members: chat.members, phone: chat.phone, role: chat.role, former: chat.former, tags
  };
}

function botPresence(chat: InboxChat | undefined, bots: CrewInbox['bots']) {
  if (!chat || bots.length < 2) return null;
  const names = bots.filter(bot => chat.bots.some(row => row.bindingId === bot.bindingId && row.present))
    .map(bot => bot.name).join(', ');
  return names ? <span className="chat-row-members" title={names}>{names}</span> : null;
}

function block(community: InboxCommunity, entry: (chat: InboxChat) => ChatListEntry): ChatListBlock {
  return {
    type: 'community', root: entry(community.root), children: community.children.map(entry),
    folds: community.former.map(group => ({ key: `${group.pluginId ?? ''}:${group.label}`, label: group.label === 'Former groups' && navigator.language.startsWith('pt') ? 'Grupos anteriores' : group.label, badge: group.pluginId,
      plugin: Boolean(group.pluginId), chats: group.chats.map(entry) }))
  };
}

/**
 * The Chats composer's list (USER 12-11): one crew-wide list that is the inbox and the contact list. Its rows are
 * archive-ui's shared ChatList, the same list the members' archive shows (USER 12-11: the archive never falls behind
 * the composer). This adapter adds what only operators see: which crew bots are in each chat, and the crew filters.
 * Filters and the sort are the server's (`crew.inbox`), so they hold across pages.
 */
export function ChatList(props: {
  crewId: string;
  inbox: CrewInbox | null;
  loading: boolean;
  error: string | null;
  selectedId: string;
  exclusive?: string;
  onExclusive?: (id:string)=>void;
  focusedChat?: InboxChat | undefined;
  query: string;
  messageResults?: ReactNode;
  onQuery: (text: string) => void;
  filters: ChatListFilters;
  filterChips: Array<{ id: string; label: string }>;
  filtersOpen: boolean;
  onFiltersOpen: (open: boolean) => void;
  profileState: AsyncState<unknown>;
  profiles: Array<{ value: string; label: string }>;
  onFilters: (changes: Partial<ChatListFilters>) => void;
  onSelect: (chat: InboxChat) => void;
  typing: (chat: InboxChat) => string | undefined;
  rowActions: (chat: InboxChat) => readonly ChatListRowAction[];
  onMore: () => void;
  moreBusy: boolean;
  onStarred?: (() => void) | undefined;
}): ReactElement {
  const phone = useIsPhone();
  const draftRevision = useSyncExternalStore(sessionDrafts.subscribe, sessionDrafts.revision, sessionDrafts.revision);
  const bots = props.inbox?.bots ?? [];
  const faces = bots.map(b => ({ name: b.name, src: b.avatarDataUrl }));
  const { filters } = props;
  const extraFilters = [filters.fixtures !== 'both', filters.when !== 'both', Boolean(filters.state), Boolean(filters.savedBy),
    Boolean(filters.inboundTo), Boolean(filters.listKey), Boolean(filters.profileSource), Boolean(filters.profileId)].filter(Boolean).length;
  const peopleFilters = filters.filter === 'people' || filters.filter === 'all';
  const { blocks, chats, focused } = useMemo(() => {
    const entry = (chat: InboxChat) => chatListEntry(chat, props.typing(chat));
    const byId = new Map<string, InboxChat>();
    const remember = (chat: InboxChat) => { byId.set(rowId(chat), chat); return chat; };
    const list = (props.inbox?.items ?? []).map((item): ChatListBlock => {
      if (item.type === 'chat') return { type: 'chat', chat: entry(remember(item.chat)) };
      [item.community.root, ...item.community.children, ...item.community.former.flatMap(group => group.chats)].forEach(remember);
      return block(item.community, entry);
    });
    const focused = props.focusedChat;
    const addresses = new Set(focused ? [focused.id, ...(focused.aliases ?? [])] : []);
    const outsideList = focused && !focused.archived && ![...byId.values()].some(chat =>
      addresses.has(chat.id) || chat.aliases?.some(alias => addresses.has(alias))) ? focused : undefined;
    if (outsideList) list.push({ type: 'chat', chat: entry(remember(outsideList)) });
    return { blocks: list, chats: byId, focused: outsideList };
  }, [props.inbox, props.focusedChat, props.typing, draftRevision]);

  const organization = props.inbox?.organization;
  const lists = organization?.lists ?? [];
  const listOptions = lists.map(list => ({
    value: list.key,
    label: bots.length > 1 ? `${list.name} · ${bots.find(bot => bot.bindingId === list.bindingId)?.name ?? list.bindingId}` : list.name
  }));

  const filterPanel = <Space direction="vertical" className="chat-list-filter-panel">
    <BodyText strong>Production or test</BodyText>
    <Segmented className="pref-toggle" aria-label="Production or test" value={filters.fixtures} onChange={value => props.onFilters({ fixtures: String(value) })}
      options={[{ value: 'both', label: 'Both' }, { value: 'production', label: 'Production' }, { value: 'fixture', label: 'Test' }]} />
    <BodyText strong>Current or former</BodyText>
    <Segmented className="pref-toggle" aria-label="Current or former" value={filters.when} onChange={value => props.onFilters({ when: String(value) })}
      options={[{ value: 'both', label: 'Both' }, { value: 'current', label: 'Current' }, { value: 'former', label: 'Former' }]} />
    <Section boxed><ComboRow label="State">
    <ComboBox aria-label="State" clearable placeholder="Any state" value={filters.state || undefined}
      onChange={value => props.onFilters({ state: value ?? '' })}
      options={[{ value: 'left', label: 'Left' }, { value: 'removed', label: 'Kicked out' }, { value: 'dismantled', label: 'Dismantled' },
        { value: 'unknown', label: 'Unknown departure' }, { value: 'ignored', label: 'Ignored' }]} /></ComboRow></Section>
    {listOptions.length || filters.listKey ? <>
      <Section boxed><ComboRow label="WhatsApp List">
      <ComboBox aria-label="WhatsApp list" clearable searchable searchField="label"
        placeholder="Any list" value={filters.listKey || undefined} onChange={value => props.onFilters({ listKey: value ?? '' })}
        options={listOptions} /></ComboRow></Section>
      {filters.listKey && !lists.some(list => list.key === filters.listKey)
        ? <BodyText role="status" type="secondary">This WhatsApp list is unavailable locally.</BodyText> : null}
    </> : organization?.listsAvailable === false
      ? <BodyText type="secondary">WhatsApp lists are unavailable locally.</BodyText> : null}
    {peopleFilters ? <>
      <BodyText strong>People</BodyText>
      <PeopleFilters bots={bots} state={props.profileState} profiles={props.profiles} values={filters}
        onChange={(key, value) => props.onFilters({ [key]: value })} />
    </> : null}
    {extraFilters ? <Button size="small" onClick={() => props.onFilters({ fixtures: 'both', when: 'both', state: '', listKey: '', ...clearPeopleFilters })}>
      Clear filters</Button> : null}
  </Space>;

  const favouritesUnavailable = filters.filter === 'favourites' && organization?.favouritesAvailable === false
    ? <BodyText role="status">Favorites are unavailable locally.</BodyText> : undefined;
  const { resolvedTheme } = useAppearance();
  const pt = navigator.language.startsWith('pt');
  const scrollport = useRef<HTMLDivElement>(null);
  const headerSearch = !phone || !props.selectedId;
  const trigger = <Button size="small" variant="text"
    aria-expanded={props.filtersOpen} icon={<SlidersHorizontal size={16} />}
    onClick={phone ? () => props.onFiltersOpen(true) : undefined}>Filters{extraFilters ? ` · ${extraFilters}` : ''}</Button>;
  const count = props.inbox?.total ? `${props.inbox.total} ${props.inbox.total === 1 ? 'entry' : 'entries'}` : undefined;
  return <aside className="conversation-rail" aria-label="Chats">
    {headerSearch && <PageSearch query={props.query} onQuery={props.onQuery} label="Search in chats" />}

    {focused && <div className="chat-outside-results" role="status">The open conversation is outside the loaded results.</div>}
    {focused ? favouritesUnavailable : null}
    {bots.length>1 && props.onExclusive && <Segmented<string> className="pref-toggle chat-type-filter chat-inbox-filter" aria-label="Inbox"
      value={props.exclusive || 'all'} onChange={value=>props.onExclusive?.(value==='all'?'':value)}
      options={[{value:'all',title:pt?'Todos os bots':'All bots',label:<IdentityLabel members={faces} label={pt?'Todos os bots':'All bots'} />},
        ...bots.map((b,i)=>({value:b.bindingId,title:b.name,label:<IdentityLabel members={[faces[i]!]} label={b.name} />}))]} />}
    {props.filterChips.length > 1 && <Segmented<string> className="pref-toggle chat-type-filter" aria-label={pt ? 'Tipo de conversa' : 'Chat Type'} value={filters.filter}
      options={props.filterChips.map(chip => ({ value: chip.id, label: (pt ? CHAT_TYPE_PT[chip.id] : undefined) ?? chip.label }))}
      onChange={value => props.onFilters({ filter: value })} />}
    <div ref={scrollport} className="conversation-list-scroll">
    <SharedChatList language={pt ? 'pt' : 'en'} scrollContainerRef={scrollport} colorMode={resolvedTheme} blocks={blocks} selectedId={props.selectedId} storageKey="wabp-chat-list-collapsed" readScope={props.crewId}
      forceOpen={Boolean(props.query.trim() || filters.listKey || ['unread', 'favourites'].includes(filters.filter))}
      onSelect={shown => { const chat = chats.get(shown.id); if (chat) props.onSelect(chat); }}
      header={false}

      sort={{ value: filters.sort, onChange: sort => props.onFilters({ sort }) }}
      toolbar={<Space size={4}>{phone ? trigger : <Popover trigger="click" title="Filters" open={props.filtersOpen}
        onOpenChange={props.onFiltersOpen} content={filterPanel}>{trigger}</Popover>}
        {props.onStarred && <ActionMenu actions={[{ key: 'starred', label: starredTitle(), icon: <Star size={16} />, onClick: props.onStarred }]}>
          <Button size="small" variant="text" aria-label={pt ? 'Opções da lista de conversas' : 'Chat list menu'} icon={<Ellipsis size={18} />} />
        </ActionMenu>}</Space>}

      rowAside={shown => {
        const chat = chats.get(shown.id);
        return <>{botPresence(chat, bots)}{chat && <BusinessLabelChips labels={assignedBusinessLabels(chat, chat.actionBindingId ?? '', organization)} />}</>;
      }}
      rowActions={shown => { const chat = chats.get(shown.id); return chat ? props.rowActions(chat) : []; }}
      empty={favouritesUnavailable ?? (props.query.trim() ? <BodyText type="secondary" role="status" className="chat-search-none">{pt ? 'Nenhuma conversa com este nome' : 'No chats with this name'}</BodyText> : undefined)}
      error={props.error ? <BodyText type="danger">{props.error}</BodyText> : undefined}
      loading={props.loading} onMore={props.inbox?.nextCursor ? props.onMore : undefined} moreBusy={props.moreBusy}
      listClassName="conversation-list" aria-label="Chats and people" />

    {count && <div className="conversation-adwaita-count">{count}</div>}
    {props.messageResults}
    </div>

    {phone && <DrawerPanel title="Filters" side="bottom" height="auto" open={props.filtersOpen} onDismiss={() => props.onFiltersOpen(false)}
      headerActions={<Button variant="primary" onClick={() => props.onFiltersOpen(false)}>Done</Button>}>{filterPanel}</DrawerPanel>}
  </aside>;
}

type Linked = { section?: InboxChat['section']; chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean };

/** Include live-only links without fabricating a reader, preview, or membership. */
export function directoryRows(community: InboxCommunity, linked: readonly Linked[], sort: InboxSort, search: string) {
  const term = search.trim().toLocaleLowerCase();
  const matches = (chat: InboxChat) => !term || [chat.title, chat.id, chat.role, chat.section?.label, chat.section?.labelPt,
    chat.role === 'announcement' ? 'Announcements' : ''].some(value => value?.toLocaleLowerCase().includes(term));
  const current = new Map(community.children.map(chat => [chat.id, chat]));
  const former = new Set(community.former.flatMap(fold => fold.chats.map(chat => chat.id)));
  for (const group of linked) {
    if (former.has(group.chatId) || group.chatId === community.root.id) continue;
    const chat = current.get(group.chatId);
    current.set(group.chatId, {
      ...(chat ?? { kind: 'group', id: group.chatId, messageCount: 0, lastMessageAt: null, bots: [], fixture: false,
        former: false, ignored: false, dismantled: false, openable: false }),
      section: chat?.section ?? group.section,
      title: group.displayName || chat?.title || group.chatId,
      role: group.isCommunityAnnounce ? 'announcement' : group.isGeneralSubgroup ? 'general' : chat?.role
    });
  }
  return { ...community, children: sortChats([...current.values()].filter(matches), sort),
    former: community.former.map(group => ({ ...group, chats: sortChats(group.chats.filter(matches), sort) }))
      .filter(group => group.chats.length) };
}

export function CommunityDirectory(props: {
  community: InboxCommunity; linked: readonly Linked[]; sort: InboxSort; search: string; crewId: string;
  bots: CrewInbox['bots']; loading: boolean; join: (id: string) => ReactNode;
  typing: (chat: InboxChat) => string | undefined; onSelect: (chat: InboxChat) => void;
  rowActions: (chat: InboxChat) => readonly ChatListRowAction[];
}) {
  const { resolvedTheme } = useAppearance();
  useSyncExternalStore(sessionDrafts.subscribe, sessionDrafts.revision, sessionDrafts.revision);
  const community = directoryRows(props.community, props.linked, props.sort, props.search);
  const chats = new Map<string, InboxChat>();
  const entries = block(community, chat => {
    chats.set(rowId(chat), chat);
    return chatListEntry(chat, props.typing(chat));
  });
  const pt = navigator.language.startsWith('pt');
  const storageKey = 'community-directory:' + props.crewId + ':' + community.root.id;
  return <SharedChatList key={storageKey} storageKey={storageKey} readScope={props.crewId} directory
    colorMode={resolvedTheme} language={pt ? 'pt' : 'en'} forceOpen={!!props.search.trim()} loading={props.loading}
    aria-label={pt ? 'Grupos da comunidade' : 'Community groups'}
    blocks={community.children.length || community.former.length ? [entries] : []}
    empty={<BodyText>{props.search.trim() ? pt ? 'Nenhum grupo encontrado' : 'No matching groups' : pt ? 'Sem grupos' : 'No groups'}</BodyText>}
    rowAside={entry => botPresence(chats.get(entry.id), props.bots)} rowEnd={entry => props.join(entry.id)}
    rowActions={entry => props.rowActions(chats.get(entry.id)!)}
    onSelect={entry => props.onSelect(chats.get(entry.id)!)} />;
}
