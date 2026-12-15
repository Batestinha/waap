import { useMemo, type ReactElement, type ReactNode } from 'react';
import { archiveCopy, CHAT_LIST_SORTS } from '../../../../../integrations/archiveClient';
import { PageSearch } from '../../components/PageSearch';
import { PageStatus, useHeaderSlot } from '../../layout/HeaderSlots';
import { PeopleFilters, clearPeopleFilters } from '../../components/PeopleFilters';
import { useIsPhone } from '../../components/modern';
import type { AsyncState } from '../../components/AsyncState';
import { Button, DirectoryToolGroup, Drawer, Dropdown, ListSearch, Modal, Popover, Segmented, Select, Space, Tooltip, Typography, useSkin } from '@m3/ui';
import { ArrowDownUp, Check, Ellipsis, SlidersHorizontal } from 'lucide-react';
import type { CrewInbox, InboxChat, InboxCommunity, InboxSort } from '../../../../crewInboxContract';
import { readableChatTitle, SharedChatList, type ChatListBlock, type ChatListEntry, type ChatListTag } from './conversationDirectory';

const STATE_LABEL: Record<string, string> = { left: 'Left', removed: 'Removed', unknown: 'Former', dismantled: 'Dismantled' };

export interface ChatListFilters {
  filter: string; sort: InboxSort; fixtures: string; when: string; state: string;
  savedBy: string; inboundTo: string; profileSource: string; profileId: string;
}

function entry(chat: InboxChat): ChatListEntry {
  const state = chat.ignored ? 'Ignored' : chat.dismantled ? 'Dismantled' : chat.departure ? STATE_LABEL[chat.departure] : undefined;
  const tags: ChatListTag[] = [
    ...(chat.fixture ? [{ label: 'Test', tone: 'test' as const }] : []),
    ...(state ? [{ label: state, tone: 'former' as const }] : []),
    ...(chat.annotations ?? []).map(note => ({ label: note.label, tone: 'plugin' as const, title: `From ${note.pluginId}` }))
  ];
  return {
    id: chat.id, kind: chat.kind === 'personal' ? 'person' : chat.kind === 'community' ? 'community' : 'group',
    title: readableChatTitle(chat.title, chat.id), avatarDataUrl: chat.avatarDataUrl, lastMessage: chat.lastMessage, lastMessageAt: chat.lastMessageAt,
    messageCount: chat.messageCount, members: chat.members, phone: chat.phone, role: chat.role, former: chat.former, tags
  };
}

function block(community: InboxCommunity): ChatListBlock {
  return {
    type: 'community', root: entry(community.root), children: community.children.map(entry),
    folds: community.former.map(group => ({ key: `${group.pluginId ?? ''}:${group.label}`, label: group.label, badge: group.pluginId,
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
  title: string;
  crewId: string;
  inbox: CrewInbox | null;
  loading: boolean;
  error: string | null;
  selectedId: string;
  focusedChat?: InboxChat | undefined;
  query: string;
  onQuery: (text: string) => void;
  filters: ChatListFilters;
  filterChips: Array<{ id: string; label: string }>;
  filtersOpen: boolean;
  onFiltersOpen: (open: boolean) => void;
  profileState: AsyncState<unknown>;
  profiles: Array<{ value: string; label: string }>;
  onFilters: (changes: Partial<ChatListFilters>) => void;
  onSelect: (chat: InboxChat) => void;
  onMore: () => void;
  actions?: ReactNode;
}): ReactElement {
  const phone = useIsPhone();
  const desktop = Boolean(useHeaderSlot('search'));
  const hasStatusBar = Boolean(useHeaderSlot('status'));
  const bots = props.inbox?.bots ?? [];
  const { filters } = props;
  const extraFilters = [filters.fixtures !== 'both', filters.when !== 'both', Boolean(filters.state), Boolean(filters.savedBy),
    Boolean(filters.inboundTo), Boolean(filters.profileSource), Boolean(filters.profileId)].filter(Boolean).length;
  const peopleFilters = filters.filter === 'people' || filters.filter === 'all';
  const { blocks, chats } = useMemo(() => {
    const byId = new Map<string, InboxChat>();
    const remember = (chat: InboxChat) => { byId.set(chat.id, chat); return chat; };
    const list = (props.inbox?.items ?? []).map((item): ChatListBlock => {
      if (item.type === 'chat') return { type: 'chat', chat: entry(remember(item.chat)) };
      [item.community.root, ...item.community.children, ...item.community.former.flatMap(group => group.chats)].forEach(remember);
      return block(item.community);
    });
    if (props.focusedChat && !byId.has(props.focusedChat.id)) {
      list.push({ type: 'chat', chat: entry(remember(props.focusedChat)) });
    }
    return { blocks: list, chats: byId };
  }, [props.inbox, props.focusedChat]);

  const presence = (shown: ChatListEntry) => {
    const chat = chats.get(shown.id);
    if (!chat || bots.length < 2) return null;
    const here = bots.filter(bot => chat.bots.some(row => row.bindingId === bot.bindingId && row.present));
    if (!here.length) return null;
    return <span className="chat-row-bots" aria-label={`In this chat: ${here.map(bot => bot.name).join(', ')}`}>
      {here.map(bot => {
        const row = chat.bots.find(cell => cell.bindingId === bot.bindingId);
        const quiet = !row?.acts && chat.kind !== 'personal';
        return <Tooltip key={bot.bindingId} title={`${bot.name}${quiet ? ' · does not act here' : ''}`}>
          <span className={`chat-row-bot${quiet ? ' is-quiet' : ''}`}>{bot.name.slice(0, 1)}</span>
        </Tooltip>;
      })}
    </span>;
  };

  const filterPanel = <Space direction="vertical" className="chat-list-filter-panel">
    <Typography.Text strong>Production or test</Typography.Text>
    <Segmented aria-label="Production or test" value={filters.fixtures} onChange={value => props.onFilters({ fixtures: String(value) })}
      options={[{ value: 'both', label: 'Both' }, { value: 'production', label: 'Production' }, { value: 'fixture', label: 'Test' }]} />
    <Typography.Text strong>Current or former</Typography.Text>
    <Segmented aria-label="Current or former" value={filters.when} onChange={value => props.onFilters({ when: String(value) })}
      options={[{ value: 'both', label: 'Both' }, { value: 'current', label: 'Current' }, { value: 'former', label: 'Former' }]} />
    <Typography.Text strong>State</Typography.Text>
    <Select aria-label="State" className="full-width" allowClear placeholder="Any state" value={filters.state || undefined}
      onChange={value => props.onFilters({ state: value ?? '' })}
      options={[{ value: 'left', label: 'Left' }, { value: 'removed', label: 'Kicked out' }, { value: 'dismantled', label: 'Dismantled' },
        { value: 'unknown', label: 'Unknown departure' }, { value: 'ignored', label: 'Ignored' }]} />
    {peopleFilters ? <>
      <Typography.Text strong>People</Typography.Text>
      <PeopleFilters bots={bots} state={props.profileState} profiles={props.profiles} values={filters}
        onChange={(key, value) => props.onFilters({ [key]: value })} />
    </> : null}
    {extraFilters ? <Button size="small" onClick={() => props.onFilters({ fixtures: 'both', when: 'both', state: '', ...clearPeopleFilters })}>
      Clear filters</Button> : null}
  </Space>;

  const { resolvedTheme, skin } = useSkin();
  // USER 12-14 review: on phones Breeze follows Kirigami (frequent actions in a bottom tool bar under the list) and
  // Material puts "new" in a floating action button; both leave the page title to the app bar.
  const kirigami = phone && skin === 'breeze';
  const adwaita = skin === 'adwaita';
  const localSearch = desktop && skin === 'm3';
  const headerSearch = adwaita ? !phone || !props.selectedId : desktop && !localSearch;
  const listControls = !adwaita && (!desktop || localSearch);
  const trigger = <Button size="small" type={extraFilters ? 'primary' : 'text'} ghost={Boolean(extraFilters)}
    aria-expanded={props.filtersOpen} icon={<SlidersHorizontal size={14} />}
    onClick={phone ? () => props.onFiltersOpen(true) : undefined}>Filters{extraFilters ? ` · ${extraFilters}` : ''}</Button>;
  const modes = props.filterChips.map(chip => ({
    key: chip.id, label: chip.label, icon: filters.filter === chip.id ? <Check size={14} /> : undefined,
    onClick: () => props.onFilters({ filter: chip.id }),
  }));
  const sortItems = CHAT_LIST_SORTS.map(sort => ({
    key: sort, label: archiveCopy.en.chatList.sorts[sort], icon: filters.sort === sort ? <Check size={14} /> : undefined,
    onClick: () => props.onFilters({ sort }),
  }));
  const popupItems = [
    { key: 'chat-type', label: 'Chats to show', children: modes },
    { key: 'sort-chats', label: 'Sort chats', children: sortItems },
    { key: 'chat-filters', label: 'Filters…', onClick: () => props.onFiltersOpen(true) },
  ];
  const count = props.inbox ? `${props.inbox.total} ${props.inbox.total === 1 ? 'entry' : 'entries'}` : undefined;
  return <aside className="conversation-rail" aria-label="Chats">
    {headerSearch && <PageSearch query={props.query} onQuery={props.onQuery} label="Search in chats"
      actions={skin !== 'm3'
        ? <Dropdown trigger={['click']} menu={{ items: popupItems }}>
            <Button type={adwaita ? 'text' : 'default'} icon={adwaita ? <Ellipsis size={18} /> : <ArrowDownUp size={16} />}
              aria-label="Chat list options">{!adwaita && 'Chats'}</Button>
          </Dropdown>
        : <Button type="text" icon={<SlidersHorizontal size={17} />} aria-label="Filters" onClick={() => props.onFiltersOpen(true)} />}
      controls={skin === 'm3' && <DirectoryToolGroup label="Chat filters">
        {modes.map(mode => <Button key={mode.key} size="small" type={filters.filter === mode.key ? 'primary' : 'default'}
          icon={mode.icon} aria-pressed={filters.filter === mode.key} onClick={mode.onClick}>{mode.label}</Button>)}
        <Dropdown trigger={['click']} menu={{ items: sortItems }}>
          <Button size="small" icon={<ArrowDownUp size={14} />} aria-label="Sort chats">{archiveCopy.en.chatList.sorts[filters.sort]}</Button>
        </Dropdown>
      </DirectoryToolGroup>} />}
    {desktop && hasStatusBar && count && <PageStatus>{count}</PageStatus>}
    {props.focusedChat && <div className="chat-outside-results" role="status">The open conversation is outside the loaded results.</div>}
    <SharedChatList colorMode={resolvedTheme} blocks={blocks} selectedId={props.selectedId} storageKey="wabp-chat-list-collapsed" readScope={props.crewId} forceOpen={Boolean(props.query.trim())}
      onSelect={shown => { const chat = chats.get(shown.id); if (chat) props.onSelect(chat); }}
      header={listControls && <>
        {phone || localSearch ? null : <header className="conversation-rail-header"><Typography.Title level={4} ellipsis>{props.title}</Typography.Title>{props.actions}</header>}
        <ListSearch aria-label="Search chats and people" placeholder={skin === 'm3' ? 'Search in chats' : 'Search chats, people or groups'} value={props.query}
          onChange={event => props.onQuery(event.target.value)} />
      </>}
      chips={listControls ? { value: filters.filter, onChange: value => props.onFilters({ filter: value }), options: props.filterChips.map(chip => ({ value: chip.id, label: chip.label })) } : undefined}
      sort={listControls ? { value: filters.sort, onChange: sort => props.onFilters({ sort }) } : undefined}
      toolbar={!listControls || kirigami ? undefined : phone ? <>{trigger}{props.actions}</> : <Popover trigger="click" placement="bottom" open={props.filtersOpen}
        onOpenChange={props.onFiltersOpen} content={filterPanel} title="Filters">{trigger}</Popover>}
      count={adwaita || desktop && hasStatusBar ? undefined : count}
      rowAside={presence}
      error={props.error ? <Typography.Text type="danger">{props.error}</Typography.Text> : undefined}
      loading={props.loading} onMore={props.inbox?.nextCursor ? props.onMore : undefined} moreBusy={props.loading}
      listClassName="conversation-list" aria-label="Chats and people" />
    {kirigami ? <div className="kirigami-actionbar" role="toolbar" aria-label="Chat actions">{props.actions}{trigger}</div> : null}
    {adwaita && count && <div className="conversation-adwaita-count">{count}</div>}
    {(adwaita ? !phone : desktop && !localSearch) && props.filtersOpen && <Modal title="Filters" open footer={null} onCancel={() => props.onFiltersOpen(false)}>{filterPanel}</Modal>}
    {(adwaita || !desktop) && phone && <Drawer title="Filters" {...(adwaita ? { placement: 'bottom' as const, height: 'auto' } : { width: '100%' })} open={props.filtersOpen} onClose={() => props.onFiltersOpen(false)}
      extra={<Button type="primary" onClick={() => props.onFiltersOpen(false)}>Done</Button>}>{filterPanel}</Drawer>}
  </aside>;
}
