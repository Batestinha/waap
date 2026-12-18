import { Component, useMemo, useRef, type ReactElement, type RefObject } from 'react';
import { PageSearch } from '../../components/PageSearch';
import { PeopleFilters, clearPeopleFilters } from '../../components/PeopleFilters';
import { useIsPhone } from '../../components/modern';
import type { AsyncState } from '../../components/AsyncState';
import { Button, DrawerPanel, DialogPanel, Segmented, ComboBox, Space, Tooltip, useAppearance, BodyText } from '#ui';
import { SlidersHorizontal } from 'lucide-react';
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

type ListSnapshot = { viewport: HTMLElement; top: number; focus: HTMLElement | null };

class PreserveListPosition extends Component<{
  rail: RefObject<HTMLElement | null>;
  listKey: string;
  items: CrewInbox['items'] | undefined;
  children: ReactElement;
}, object, ListSnapshot | null> {
  getSnapshotBeforeUpdate(previous: Readonly<typeof this.props>): ListSnapshot | null {
    if (previous.listKey !== this.props.listKey || previous.items === this.props.items) return null;
    const viewport = this.props.rail.current?.querySelector<HTMLElement>('[data-roving-list]');
    if (!viewport) return null;
    const active = viewport.ownerDocument.activeElement;
    return { viewport, top: viewport.scrollTop, focus: active instanceof HTMLElement && viewport.contains(active) ? active : null };
  }

  componentDidUpdate(_props: Readonly<typeof this.props>, _state: object, snapshot: ListSnapshot | null) {
    if (!snapshot) return;
    const { viewport, top, focus } = snapshot;
    if (focus?.isConnected && viewport.ownerDocument.activeElement === viewport.ownerDocument.body) {
      focus.focus({ preventScroll: true });
    }
    viewport.scrollTop = top;
  }

  render() {
    return this.props.children;
  }
}

/**
 * The Chats composer's list (USER 12-11): one crew-wide list that is the inbox and the contact list. Its rows are
 * archive-ui's shared ChatList, the same list the members' archive shows (USER 12-11: the archive never falls behind
 * the composer). This adapter adds what only operators see: which crew bots are in each chat, and the crew filters.
 * Filters and the sort are the server's (`crew.inbox`), so they hold across pages.
 */
export function ChatList(props: {
  crewId: string;
  listKey: string;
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
  moreBusy: boolean;
}): ReactElement {
  const phone = useIsPhone();
  const rail = useRef<HTMLElement>(null);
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
    <BodyText strong>Production or test</BodyText>
    <Segmented aria-label="Production or test" value={filters.fixtures} onChange={value => props.onFilters({ fixtures: String(value) })}
      options={[{ value: 'both', label: 'Both' }, { value: 'production', label: 'Production' }, { value: 'fixture', label: 'Test' }]} />
    <BodyText strong>Current or former</BodyText>
    <Segmented aria-label="Current or former" value={filters.when} onChange={value => props.onFilters({ when: String(value) })}
      options={[{ value: 'both', label: 'Both' }, { value: 'current', label: 'Current' }, { value: 'former', label: 'Former' }]} />
    <BodyText strong>State</BodyText>
    <ComboBox aria-label="State" className="full-width" clearable placeholder="Any state" value={filters.state || undefined}
      onChange={value => props.onFilters({ state: value ?? '' })}
      options={[{ value: 'left', label: 'Left' }, { value: 'removed', label: 'Kicked out' }, { value: 'dismantled', label: 'Dismantled' },
        { value: 'unknown', label: 'Unknown departure' }, { value: 'ignored', label: 'Ignored' }]} />
    {peopleFilters ? <>
      <BodyText strong>People</BodyText>
      <PeopleFilters bots={bots} state={props.profileState} profiles={props.profiles} values={filters}
        onChange={(key, value) => props.onFilters({ [key]: value })} />
    </> : null}
    {extraFilters ? <Button size="small" onClick={() => props.onFilters({ fixtures: 'both', when: 'both', state: '', ...clearPeopleFilters })}>
      Clear filters</Button> : null}
  </Space>;

  const { resolvedTheme } = useAppearance();
  const headerSearch = !phone || !props.selectedId;
  const trigger = <Button size="small" variant={extraFilters ? 'primary' : 'text'}
    aria-expanded={props.filtersOpen} icon={<SlidersHorizontal size={16} />}
    onClick={() => props.onFiltersOpen(true)}>Filters{extraFilters ? ` · ${extraFilters}` : ''}</Button>;
  const count = props.inbox ? `${props.inbox.total} ${props.inbox.total === 1 ? 'entry' : 'entries'}` : undefined;
  return <aside ref={rail} className="conversation-rail" aria-label="Chats">
    {headerSearch && <PageSearch query={props.query} onQuery={props.onQuery} label="Search in chats" />}

    {props.focusedChat && <div className="chat-outside-results" role="status">The open conversation is outside the loaded results.</div>}
    <PreserveListPosition rail={rail} listKey={props.listKey} items={props.inbox?.items}>
    <SharedChatList colorMode={resolvedTheme} blocks={blocks} selectedId={props.selectedId} storageKey="wabp-chat-list-collapsed" readScope={props.crewId} forceOpen={Boolean(props.query.trim())}
      onSelect={shown => { const chat = chats.get(shown.id); if (chat) props.onSelect(chat); }}
      header={false}
      chips={{ value: filters.filter, onChange: value => props.onFilters({ filter: value }), options: props.filterChips.map(chip => ({ value: chip.id, label: chip.label })) }}
      sort={{ value: filters.sort, onChange: sort => props.onFilters({ sort }) }}
      toolbar={trigger}

      rowAside={presence}
      error={props.error ? <BodyText type="danger">{props.error}</BodyText> : undefined}
      loading={props.loading} onMore={props.inbox?.nextCursor ? props.onMore : undefined} moreBusy={props.moreBusy}
      listClassName="conversation-list" aria-label="Chats and people" />
    </PreserveListPosition>
    {count && <div className="conversation-adwaita-count">{count}</div>}
    {!phone && props.filtersOpen && <DialogPanel title="Filters" open onDismiss={() => props.onFiltersOpen(false)}>{filterPanel}</DialogPanel>}
    {phone && <DrawerPanel title="Filters" side="bottom" height="auto" open={props.filtersOpen} onDismiss={() => props.onFiltersOpen(false)}
      headerActions={<Button variant="primary" onClick={() => props.onFiltersOpen(false)}>Done</Button>}>{filterPanel}</DrawerPanel>}
  </aside>;
}
