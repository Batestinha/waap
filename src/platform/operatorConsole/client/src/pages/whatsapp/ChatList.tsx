import { useState, type ReactElement, type ReactNode } from 'react';
import { Badge, Button, Dropdown, Empty, Input, Popover, Segmented, Select, Space, Spin, Tag, Tooltip, Typography } from 'antd';
import { ArrowDownUp, ChevronDown, ChevronRight, Network, SlidersHorizontal, User, Users } from 'lucide-react';
import { ConversationAvatar, ConversationPreview } from '@topomare/archive-ui';
import { INBOX_SORTS, type CrewInbox, type InboxChat, type InboxCommunity, type InboxItem, type InboxSort } from '../../../../crewInboxContract';
import { readableChatTitle } from './conversationDirectory';

const COLLAPSED_KEY = 'wabp-chat-list-collapsed';
const ROLE_LABEL: Record<string, string> = { announcement: 'Announcements', general: 'General', adopted: 'Adopted' };
const STATE_LABEL: Record<string, string> = { left: 'Left', removed: 'Removed', unknown: 'Former', dismantled: 'Dismantled' };

export interface ChatListFilters {
  filter: string; sort: InboxSort; fixtures: string; when: string; state: string;
  savedBy: string; inboundTo: string; profileSource: string; profileId: string;
}

function readCollapsed(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[]); } catch { return new Set(); }
}

/**
 * The Chats composer's list (USER 12-11): one crew-wide list that is the inbox and the contact list. People, standalone
 * groups and communities look different (shape, glyph and accent), and a community's groups are nested under its main
 * group. Filters and the sort are the server's (`crew.inbox`), so they hold across pages.
 */
export function ChatList(props: {
  title: string;
  inbox: CrewInbox | null;
  loading: boolean;
  error: string | null;
  selectedId: string;
  query: string;
  onQuery: (text: string) => void;
  filters: ChatListFilters;
  filterChips: Array<{ id: string; label: string }>;
  profiles: Array<{ value: string; label: string }>;
  onFilters: (changes: Partial<ChatListFilters>) => void;
  onSelect: (chat: InboxChat) => void;
  onMore: () => void;
  actions: ReactNode;
}): ReactElement {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggle = (id: string) => setCollapsed(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])); } catch { /* storage may be unavailable */ }
    return next;
  });
  const bots = props.inbox?.bots ?? [];
  const { filters } = props;
  const extraFilters = [filters.fixtures !== 'both', filters.when !== 'both', Boolean(filters.state), Boolean(filters.savedBy),
    Boolean(filters.inboundTo), Boolean(filters.profileSource), Boolean(filters.profileId)].filter(Boolean).length;
  const peopleFilters = filters.filter === 'people' || filters.filter === 'all';

  const presence = (chat: InboxChat) => {
    if (bots.length < 2) return null;
    const here = bots.filter(bot => chat.bots.some(row => row.bindingId === bot.bindingId && row.present));
    if (!here.length) return null;
    return <span className="chat-row-bots" aria-label={`In this chat: ${here.map(bot => bot.name).join(', ')}`}>
      {here.map(bot => {
        const row = chat.bots.find(cell => cell.bindingId === bot.bindingId);
        return <Tooltip key={bot.bindingId} title={`${bot.name}${row?.acts ? '' : chat.kind === 'personal' ? '' : ' · does not act here'}`}>
          <span className={`chat-row-bot${row?.acts || chat.kind === 'personal' ? '' : ' is-quiet'}`}>{bot.name.slice(0, 1)}</span>
        </Tooltip>;
      })}
    </span>;
  };
  const tags = (chat: InboxChat) => {
    const state = chat.ignored ? 'Ignored' : chat.dismantled ? 'Dismantled' : chat.departure ? STATE_LABEL[chat.departure] : undefined;
    return <>
      {chat.fixture ? <Tag className="chat-row-tag is-fixture">Test</Tag> : null}
      {state ? <Tag className="chat-row-tag is-former">{state}</Tag> : null}
      {chat.annotations?.map(note => <Tooltip key={note.pluginId + note.label} title={`From ${note.pluginId}`}>
        <Tag className={`chat-row-tag is-plugin tone-${note.tone ?? 'neutral'}`}>{note.label}</Tag></Tooltip>)}
    </>;
  };
  const context = (chat: InboxChat, community?: InboxCommunity) => {
    if (chat.kind === 'community') {
      const groups = community ? community.children.length : 0;
      return <span className="chat-row-context"><Network size={12} aria-hidden /> Community{community ? ` · ${groups} ${groups === 1 ? 'group' : 'groups'}` : ''}{chat.members ? ` · ${chat.members} members` : ''}</span>;
    }
    if (chat.messageCount || chat.lastMessage) return <ConversationPreview count={chat.messageCount} lastMessage={chat.lastMessage} lastMessageAt={chat.lastMessageAt} />;
    if (chat.kind === 'personal') return <span className="chat-row-context"><User size={12} aria-hidden /> No messages yet{chat.phone ? ` · ${chat.phone}` : ''}</span>;
    return <span className="chat-row-context"><Users size={12} aria-hidden /> {ROLE_LABEL[chat.role ?? ''] ?? 'Group'}{chat.members ? ` · ${chat.members} members` : ''}</span>;
  };
  const row = (chat: InboxChat, options: { depth?: number; community?: InboxCommunity; toggle?: ReactNode } = {}) => {
    const kind = chat.kind === 'personal' ? 'person' : chat.kind === 'community' ? 'community' : options.depth ? 'child' : 'group';
    const title = readableChatTitle(chat.title, chat.id);
    const selected = chat.id === props.selectedId;
    return <div key={chat.id} className={`chat-row is-${kind}${selected ? ' selected' : ''}${chat.former ? ' is-former' : ''}`} role="listitem">
      {options.toggle}
      <button type="button" className="chat-row-main" aria-current={selected ? 'true' : undefined} onClick={() => props.onSelect(chat)}>
        <span className="chat-row-avatar">
          {kind === 'person' && !chat.avatarDataUrl ? <span className="chat-row-initials" aria-hidden style={{ background: `hsl(${hue(title)} 45% 32%)` }}>{initials(title)}</span>
            : <ConversationAvatar size={kind === 'community' ? 46 : kind === 'child' ? 34 : 42} src={chat.avatarDataUrl}
              kind={chat.kind === 'community' ? 'community' : chat.kind === 'personal' ? 'personal' : 'group'} label={title} />}
          {kind !== 'person' ? <span className="chat-row-glyph" aria-hidden>{kind === 'community' ? <Network size={11} /> : <Users size={11} />}</span> : null}
        </span>
        <span className="chat-row-copy">
          <span className="chat-row-heading">
            <strong>{title}</strong>
            {options.depth && ROLE_LABEL[chat.role ?? ''] ? <span className="chat-row-role">{ROLE_LABEL[chat.role ?? '']}</span> : null}
            {kind === 'group' || kind === 'child' ? <span className="chat-row-size" title={chat.members ? `Group · ${chat.members} members` : 'Group'}><Users size={11} aria-hidden />{chat.members ?? ''}</span> : null}
            {tags(chat)}
            {presence(chat)}
          </span>
          {context(chat, options.community)}
        </span>
      </button>
    </div>;
  };
  const block = (community: InboxCommunity) => {
    const id = community.root.id;
    const open = !collapsed.has(id) || community.children.some(chat => chat.id === props.selectedId)
      || community.former.some(group => group.chats.some(chat => chat.id === props.selectedId));
    const formerCount = community.former.reduce((sum, group) => sum + group.chats.length, 0);
    return <div key={id} className={`chat-community${open ? ' is-open' : ''}`} role="group" aria-label={`Community ${community.root.title}`}>
      {row(community.root, { community, toggle: <Button type="text" size="small" className="chat-community-toggle"
        aria-expanded={open} aria-label={open ? `Collapse ${community.root.title}` : `Expand ${community.root.title}`}
        icon={open ? <ChevronDown size={16} /> : <ChevronRight size={16} />} onClick={() => toggle(id)} /> })}
      {open ? <div className="chat-community-children">
        {community.children.map(chat => row(chat, { depth: 1 }))}
        {community.former.map(group => {
          const key = `${id}:former:${group.label}`;
          const formerOpen = collapsed.has(key) || group.chats.some(chat => chat.id === props.selectedId);
          return <div key={key} className={`chat-community-former${group.pluginId ? ' is-plugin' : ''}`}>
            <button type="button" className="chat-community-former-head" aria-expanded={formerOpen} onClick={() => toggle(key)}>
              {formerOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>{group.label}</span><Badge count={group.chats.length} color="var(--m-border-strong)" />
              {group.pluginId ? <Tag className="chat-row-tag is-plugin">{group.pluginId}</Tag> : null}
            </button>
            {formerOpen ? group.chats.map(chat => row(chat, { depth: 1 })) : null}
          </div>;
        })}
        {!community.children.length && !formerCount ? <Typography.Text type="secondary" className="chat-community-empty">No groups yet</Typography.Text> : null}
      </div> : null}
    </div>;
  };
  const item = (entry: InboxItem) => entry.type === 'community' ? block(entry.community) : row(entry.chat);

  const filterPanel = <Space direction="vertical" className="chat-list-filter-panel">
    <Typography.Text strong>Production or test</Typography.Text>
    <Segmented size="small" value={filters.fixtures} onChange={value => props.onFilters({ fixtures: String(value) })}
      options={[{ value: 'both', label: 'Both' }, { value: 'production', label: 'Production' }, { value: 'fixture', label: 'Test' }]} />
    <Typography.Text strong>Current or former</Typography.Text>
    <Segmented size="small" value={filters.when} onChange={value => props.onFilters({ when: String(value) })}
      options={[{ value: 'both', label: 'Both' }, { value: 'current', label: 'Current' }, { value: 'former', label: 'Former' }]} />
    <Typography.Text strong>State</Typography.Text>
    <Select size="small" className="full-width" allowClear placeholder="Any state" value={filters.state || undefined}
      onChange={value => props.onFilters({ state: value ?? '' })}
      options={[{ value: 'left', label: 'Left' }, { value: 'removed', label: 'Kicked out' }, { value: 'dismantled', label: 'Dismantled' },
        { value: 'unknown', label: 'Unknown departure' }, { value: 'ignored', label: 'Ignored' }]} />
    {peopleFilters ? <>
      <Typography.Text strong>People</Typography.Text>
      {([['savedBy', 'Saved in WhatsApp by'], ['inboundTo', 'Wrote privately to']] as const).map(([key, label]) => <Select key={key} size="small"
        className="full-width" allowClear aria-label={label} placeholder={label} value={filters[key] || undefined}
        options={bots.map(bot => ({ value: bot.bindingId, label: bot.name }))} onChange={value => props.onFilters({ [key]: value ?? '' })} />)}
      <Select size="small" className="full-width" allowClear aria-label="Profile source" placeholder="Profile source" value={filters.profileSource || undefined}
        options={[{ value: 'direct', label: 'Direct private assignment' }, { value: 'inherited', label: 'Inherited from a group or community' }]}
        onChange={value => props.onFilters({ profileSource: value ?? '' })} />
      <Select size="small" className="full-width" allowClear showSearch optionFilterProp="label" aria-label="Bot Profile" placeholder="Bot Profile"
        value={filters.profileId || undefined} options={props.profiles} onChange={value => props.onFilters({ profileId: value ?? '' })} />
    </> : null}
    {extraFilters ? <Button size="small" onClick={() => props.onFilters({ fixtures: 'both', when: 'both', state: '', savedBy: '', inboundTo: '', profileSource: '', profileId: '' })}>
      Clear filters</Button> : null}
  </Space>;
  const sortLabel = INBOX_SORTS.find(sort => sort.id === filters.sort)?.label ?? 'Recent activity';

  return <aside className="conversation-rail" aria-label="Chats">
    <header className="conversation-rail-header"><Typography.Title level={4} ellipsis>{props.title}</Typography.Title>{props.actions}</header>
    <Input.Search aria-label="Search chats and people" allowClear placeholder="Search chats, people or groups" value={props.query}
      onChange={event => props.onQuery(event.target.value)} />
    <div className="conversation-filters">{props.filterChips.map(chip => <Button size="small" key={chip.id}
      type={filters.filter === chip.id ? 'primary' : 'text'} onClick={() => props.onFilters({ filter: chip.id })}>{chip.label}</Button>)}</div>
    <div className="chat-list-toolbar">
      <Dropdown trigger={['click']} menu={{ selectable: true, selectedKeys: [filters.sort], items: INBOX_SORTS.map(sort => ({ key: sort.id, label: sort.label })),
        onClick: ({ key }) => props.onFilters({ sort: key as InboxSort }) }}>
        <Button size="small" type="text" icon={<ArrowDownUp size={14} />} aria-label={`Sort: ${sortLabel}`}>{sortLabel}</Button>
      </Dropdown>
      <Popover trigger="click" placement="bottomLeft" content={filterPanel} title="Filters">
        <Button size="small" type={extraFilters ? 'primary' : 'text'} ghost={Boolean(extraFilters)} icon={<SlidersHorizontal size={14} />}>
          Filters{extraFilters ? ` · ${extraFilters}` : ''}</Button>
      </Popover>
      {props.inbox ? <Typography.Text type="secondary" className="chat-list-count">{props.inbox.total} {props.inbox.total === 1 ? 'entry' : 'entries'}</Typography.Text> : null}
    </div>
    {props.error ? <Typography.Text type="danger">{props.error}</Typography.Text> : null}
    <div className="conversation-list chat-list" role="list">
      {props.inbox?.items.map(item)}
      {props.inbox && !props.inbox.items.length && !props.loading ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Nothing matches." /> : null}
      {props.loading && !props.inbox ? <Spin className="conversation-list-loading" /> : null}
      {props.inbox?.nextCursor ? <Button block loading={props.loading} onClick={props.onMore}>Show more</Button> : null}
    </div>
  </aside>;
}

/** A person without a WhatsApp picture gets initials on a colour taken from the name, so people never look like group tiles. */
function initials(title: string): string {
  const words = title.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[words.length - 1]![0] : '')).toLocaleUpperCase();
}

function hue(title: string): number {
  let value = 0;
  for (const char of title) value = (value * 31 + char.codePointAt(0)!) % 360;
  return value;
}
