import { sessionDrafts } from '../../app/sessionDrafts';
import { useMessageMenu, type ReplySelection } from "./useMessageMenu";
import { CrewPersonProfiles } from './CrewPersonProfiles';
import { ConversationAvatar, ConversationPreview, ConversationSplitPane, ConversationBranch, type LastMessagePreview } from "@topomare/archive-ui";
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Alert, App, AutoComplete, Button, Collapse, Dropdown, Empty, Input, List, Select, Space, Spin, Typography } from 'antd';
import { ArrowLeft, ChevronRight, MessageCircle, Plus, Settings, Smartphone, Users } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { api, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { ArchivePage } from '../archive/ArchivePage';
import { createArrivalSignal } from './arrivalSignal';
import { CreateCommunityChildGroupDrawer, CreateCommunityDrawer, CreateGroupDrawer, GroupDetailWorkspace, ScopesTab, groupSelectionForChatId, type GroupTreeState } from '../groups/GroupsPage';
import { ContactSettingsPanel } from './ContactsPage';
import { ConversationSettings } from './ConversationSettings';
import { MessageComposer } from './MessageComposer';
import { SyncChatsAndContacts } from './SyncChatsAndContacts';
import { conversationMatchesFilter, conversationSections, conversationDirectory, groupDeparture, readableChatTitle, type ConversationEntry } from './conversationDirectory';

interface ArchiveChat { id: string; title: string; kind: 'group' | 'personal'; messageCount: number; lastMessage?: LastMessagePreview; avatarDataUrl?: string; community?: { id:string; avatarDataUrl?:string }; lastMessageAt: string | null; retired: boolean }
interface ArchiveChats { items: ArchiveChat[]; groupSummaries: ArchiveChat[]; pageInfo: { hasNextPage: boolean; nextCursor: string | null } }

export function ConversationsPage(props: RoutedPageProps) {
  const { message, modal } = App.useApp();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const lastChatKey = 'inbox/' + runtimeBindingId;
  const explicitChat = params.get('chatId');
  const chatId = explicitChat ?? (params.get('inbox') === 'list' ? '' : sessionDrafts.get(lastChatKey));
  useEffect(() => {
    if (explicitChat && runtimeBindingId) sessionDrafts.set(lastChatKey, explicitChat);
  }, [explicitChat, runtimeBindingId, lastChatKey]);
  const sender = props.runtimeContext.state?.bots.find(bot => bot.runtimeBindingId === runtimeBindingId);
  const senderName = sender?.whatsAppAccountDisplayName || sender?.label || runtimeBindingId;
  const showList = () => {
    const next = new URLSearchParams(params);
    for (const key of ['chatId','panel','focusMessage','messageId','messageSnapshot','mediaSnapshot','info']) next.delete(key);
    next.set('inbox', 'list'); setParams(next);
  };
  const panel = params.get('panel') ?? 'chat';
  const query = params.get('query') ?? '';
  const setQuery = (text: string) => { const next = new URLSearchParams(params); if (text) next.set('query', text); else next.delete('query'); setParams(next, { replace: true }); };
  const [openedContacts,setOpenedContacts]=useState<Record<string,string>>({});
  const [search, setSearch] = useState('');
  const filter = params.get('filter') ?? 'all';
  const setFilter = (value: string) => { const next = new URLSearchParams(params); next.set('filter', value); setParams(next, { replace: true }); };
  const [reply,setReply]=useState<ReplySelection|null>(null);
  const [messageRevision,setMessageRevision]=useState(0);
  const archiveHost=useRef<HTMLDivElement>(null);
  const arrivals=useMemo(createArrivalSignal,[]);
  const [sharedContact, setSharedContact] = useState<{ chatId: string; name: string; phone: string }>();
  const [dialog, setDialog] = useState<string | null>(null);
  const [earlierChats, setEarlierChats] = useState<ArchiveChats['items']>([]);
  const [cursor, setCursor] = useState('');
  
  const options = asRecord(props.page.rendererOptions);
  const contacts = useOptionalPageData<{ rows: JsonRecord[] }>(runtimeBindingId ? withQueryParams('/api/v1/whatsapp/contacts', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const groups = useOptionalPageData<GroupTreeState>(runtimeBindingId ? withQueryParams('/api/v1/groups/tree', { runtimeBindingId, includeInactive: true }) : null, props.refreshKey, props.onAuthLost);
  const history = useOptionalPageData<ArchiveChats>(runtimeBindingId ? withQueryParams('/api/v1/chat/archive/chats', { runtimeBindingId, perspective: 'account', includeGroupSummaries: true, query: search || undefined, pageSize: 100, cursor: cursor || undefined }) : null, props.refreshKey, props.onAuthLost);
  const scopeList = useOptionalPageData<JsonRecord[]>(runtimeBindingId && (panel === 'scope' || dialog) ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const scopeOptions = asArray(scopeList.data).map(asRecord).map(scope => ({ value: stringValue(scope.id), label: stringValue(scope.name, stringValue(scope.id)), kind: stringValue(scope.kind) }));
  const nativeCatalog = useOptionalPageData<{ controls: Parameters<typeof GroupDetailWorkspace>[0]['nativeCatalogControls'] }>(runtimeBindingId && panel === 'whatsapp' && chatId.endsWith('@g.us') ? withQueryParams('/api/v1/whatsapp/native-controls', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const selectedGroup = groups.data && chatId.endsWith('@g.us') ? groupSelectionForChatId(groups.data, chatId) : null;
  const communityDirectory = useOptionalPageData<{ linkedGroups?: Array<{ chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean }> }>(
    runtimeBindingId && selectedGroup?.kind === 'community' && panel === 'chat'
      ? withQueryParams(`/api/v1/groups/${encodeURIComponent(chatId)}/live`, { runtimeBindingId }) : null,
    props.refreshKey, props.onAuthLost
  );
  const contact = contacts.data?.rows.find(row => row.wid === chatId || row.chatId === chatId || asArray(row.aliases).includes(chatId));
  const linkedScopes = selectedGroup?.group.scopes ?? [];
  const reload = () => { groups.reload(); communityDirectory.reload(); scopeList.reload(); };
  const sharedSettingsPath = stringValue(options.sharedSettingsPath, '/settings/bot-profiles');
  const openSharedSettings = (scopeId: string) => navigate(withQueryParams(sharedSettingsPath, { runtimeBindingId, scopeId }));
  const previousRuntime = useRef(runtimeBindingId);
  useEffect(() => {
    if (previousRuntime.current === runtimeBindingId) return;
    previousRuntime.current = runtimeBindingId;
    setEarlierChats([]); setCursor(''); setSearch(''); setDialog(null);
    setOpenedContacts({}); setSharedContact(undefined); setReply(null);
  }, [runtimeBindingId, setParams]);
  useEffect(() => {
    const timer = window.setTimeout(() => { setSearch(query.trim()); setEarlierChats([]); setCursor(''); }, 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const entries = useMemo(() => {
    const pageRows = [...earlierChats, ...(history.data?.items ?? [])];
    const archived: ConversationEntry[] = [...(history.data?.groupSummaries ?? []), ...pageRows].map(chat => ({
      ...chat, ...(chat.community ? { parentId: chat.community.id } : {}), searchText: `${chat.title} ${chat.id}`
    }));
    const photos = new Map<string, string>();
    for (const row of pageRows) {
      if (row.avatarDataUrl) photos.set(row.id, row.avatarDataUrl);
      if (row.community?.avatarDataUrl) photos.set(row.community.id, row.community.avatarDataUrl);
    }
    const groupNames = new Map(groups.data?.groups.map(group => [group.chatId, group.displayName]));
    const people: ConversationEntry[] = (contacts.data?.rows ?? []).filter(row => !stringValue(row.wid).endsWith('@g.us')).map(row => ({ id: stringValue(row.chatId, stringValue(row.wid)), aliases: asArray(row.aliases).filter((value): value is string => typeof value === 'string'), title: stringValue(row.displayName, stringValue(row.phoneNumber, stringValue(row.wid))), kind: 'personal', messageCount: 0, lastMessageAt: null, searchText: [row.displayName, row.phoneNumber, row.wid, row.lid].join(' ') }));
    const physical: ConversationEntry[] = (groups.data?.groups ?? []).filter(group => group.chatId.endsWith('@g.us')).map(group => {
      const parentId = group.communityMetadata?.linkedParentChatId;
      const parentName = parentId ? groupNames.get(parentId) : undefined;
      const avatarDataUrl = photos.get(group.chatId);
      const departure = groupDeparture(group);
      return { departure, avatarDataUrl, id: group.chatId, title: group.displayName || group.chatId, kind: group.communityMetadata?.isCommunity ? 'community' : 'group', ...(parentId ? { parentId, parentName } : {}), ignored: group.enrollmentStatus === 'IGNORED', messageCount: 0, lastMessageAt: null, searchText: `${group.displayName} ${group.chatId} ${parentName ?? ''}` };
    });
    const opened:ConversationEntry[]=Object.entries(openedContacts).map(([id,title])=>({id,title,kind:id.endsWith('@g.us') ? 'group' : 'personal',messageCount:0,lastMessageAt:null,searchText:`${title} ${id}`}));
    const dismantled = new Set(groups.data?.lifecycle?.map(row => row.chatId));
    const relationships = new Map(groups.data?.historicalRelationships?.map(row => [row.chatId, { parentId: row.formerParentId, label: row.label }]));
    return conversationDirectory([archived, people, physical, opened]).map(entry => dismantled.has(entry.id)
      ? { ...entry, dismantled: true, parentId: undefined, parentName: undefined, historical: relationships.get(entry.id) } : entry);
  }, [contacts.data, groups.data, history.data, earlierChats,openedContacts]);
  const selected: ConversationEntry | null = entries.find(entry => entry.id === chatId || entry.aliases?.includes(chatId)) ?? (chatId ? { id: chatId, title: chatId, kind: chatId.endsWith('@g.us') ? 'group' as const : 'personal' as const, messageCount: 0, lastMessageAt: null, searchText: chatId } : null);
  const visible = entries.filter(entry => conversationMatchesFilter(entry, filter) && (!search || entry.searchText.toLocaleLowerCase().includes(search.toLocaleLowerCase()) || history.data?.items.some(chat => chat.id === entry.id)));
  const select = (id: string, label?:string) => {
    id = entries.find(entry => entry.id === id || entry.aliases?.includes(id))?.id ?? id;
    if(label)setOpenedContacts(current=>({...current,[id]:label}));
    const next = new URLSearchParams(params);
    for (const key of ['inbox','panel','focusMessage','messageId','messageSnapshot','mediaSnapshot','info']) next.delete(key);
    next.set('runtimeBindingId', runtimeBindingId); next.set('chatId', id);
    setParams(next);
  };
  const selectPanel = (value: string) => {
    const next = new URLSearchParams(params); next.set('panel', value); next.delete('pluginSection'); next.delete('info'); setParams(next);
  };
  const newConversation = () => {
    let value = '';
    const options = entries.filter(entry => entry.kind !== 'community' && !entry.departure && !entry.dismantled)
      .map(entry => ({ value: entry.id, label: readableChatTitle(entry.title, entry.id) }));
    modal.confirm({ title: 'New conversation', content: <AutoComplete autoFocus className="full-width"
      aria-label="Contact, group or phone number" placeholder="Search contacts, groups or enter a phone number"
      options={options} filterOption={(text, option) => [option?.value, option?.label].some(part => part?.toLowerCase().includes(text.toLowerCase()))}
      onChange={text => { value = text.trim(); }} />, okText: 'Open chat', onOk: () => {
      const known = options.find(option => option.value === value);
      if (known) { select(known.value, known.label); return; }
      const id = value.includes('@') ? value : /^[+()0-9 .-]+$/.test(value) ? `${value.replace(/\D/g, '')}@s.whatsapp.net` : '';
      if (!/^[^\s@]+@(s\.whatsapp\.net|c\.us|lid)$/.test(id)) throw new Error('Choose a contact or group, or enter a phone number with country code.');
      select(id);
    }});
  };
  const shareContact = (name: string, phone: string) => {
    let destination = '';
    modal.confirm({
      title: 'Choose a conversation to share this contact',
      content: <Select aria-label="Destination conversation" placeholder="Choose a conversation" className="full-width"
        showSearch optionFilterProp="label" options={entries.filter(entry => entry.kind !== 'community' && !entry.dismantled && !entry.departure)
          .map(entry => ({ value: entry.id, label: readableChatTitle(entry.title, entry.id) }))}
        onChange={value => { destination = value; }} />,
      okText: 'Open composer',
      onOk: () => {
        if (!destination) throw new Error('Choose a destination conversation.');
        setSharedContact({ chatId: destination, name, phone });
        select(destination);
      }
    });
  };
  const join = () => {
    let inviteLink = '';
    modal.confirm({ title: 'Join a WhatsApp group', content: <Input aria-label="WhatsApp invite link" placeholder="https://chat.whatsapp.com/…" onChange={event => { inviteLink = event.target.value; }}/>, okText: 'Join / request access', onOk: async () => {
      await api('/api/v1/whatsapp/group-join', { method: 'POST', bodyJson: { runtimeBindingId, inviteLink, confirm: true } }); groups.reload(); message.success('Join submitted. An administrator may need to approve your request.');
    }});
  };
  const loadMessageMenu = useMessageMenu({runtimeBindingId,entries,open:select,reply:setReply,changed:()=>{setMessageRevision(value=>value+1);history.reload();}});
  useEffect(()=>{
    let active=true;
    const openForm=(event:MessageEvent)=>{
      const frame=archiveHost.current?.querySelector('iframe');
      const data=event.data;
      if(!frame || frame.contentWindow!==event.source || data?.channel!=='wabp.forms' || data.version!==1 || data.type!=='open-form' ||
        typeof data.messageId!=='string' || !data.messageId || data.messageId.length>160) return;
      void Promise.resolve(loadMessageMenu(chatId,data.messageId)).then(menu=>{
        if(!active)return;
        const action=menu.actions.find(a=>a.id==='fill-form');
        if(action) return action.run();
        message.info(navigator.language.startsWith('pt')?'Este formulário já foi respondido ou está indisponível.':'This form was answered or is unavailable.');
      }).catch(()=>{if(active)message.error(navigator.language.startsWith('pt')?'Não foi possível abrir o formulário.':'Could not open this form.');});
    };
    window.addEventListener('message',openForm);
    return ()=>{active=false;window.removeEventListener('message',openForm);};
  },[chatId,runtimeBindingId,loadMessageMenu,message]);
  if (!runtimeBindingId) return <Alert type="info" message="Select a WhatsApp account to open its conversations."/>;
  const communityChildren = groups.data?.communities.find(node => node.community.chatId === chatId);
  const registeredChildren = communityChildren ? [...communityChildren.announcementGroups, ...communityChildren.childGroups] : [];
  const liveChildren = communityDirectory.data?.linkedGroups;
  const children = liveChildren ?? registeredChildren.filter(group => !groupDeparture(group));
  const renderChild = (group: { chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean }, linked = false) => {
    const registered = registeredChildren.find(child => child.chatId === group.chatId);
    const showJoin = linked && !group.isCommunityAnnounce &&
      (!registered || groupDeparture(registered) || registered.latestCapability?.botIsMember === false);
    return <List.Item actions={showJoin ? [
      <Button key="join" size="small" onClick={() => modal.confirm({
        title: 'Join ' + group.displayName + '?',
        onOk: async () => {
          const result = await api<{ status?: string }>('/api/v1/whatsapp/chat-actions', {
            method: 'POST', bodyJson: {
              runtimeBindingId, chatId, confirm: true, operation: { kind: 'join-subgroup', groupId: group.chatId }
            }
          });
          void message.success(result.status === 'pending' ? 'Join request sent.' : 'Joined group.');
          reload();
        }
      })}>Join</Button>
    ] : []}>
      <Button type="text" block className="community-chat-link" onClick={() => select(group.chatId, group.displayName)}>
        <Users size={18}/>{group.displayName}{group.isCommunityAnnounce ? ' · Announcements' : group.isGeneralSubgroup ? ' · General' : ''}<ChevronRight size={16}/>
      </Button>
    </List.Item>;
  };
  const renderGroupDirectory = (linked: typeof liveChildren, _includeSuggestions: boolean) => {
    const current = (linked ?? children).filter(row => !entries.find(entry => entry.id === row.chatId)?.dismantled);
    return <>
      <List<(typeof current)[number]> loading={panel === 'chat' && communityDirectory.loading} dataSource={current}
        renderItem={child => renderChild(child, linked !== undefined)} />
    </>;
  };
  const openGroupInfo = (id: string, label?: string) => {
    if (label) setOpenedContacts(current => ({ ...current, [id]: label }));
    setParams({ runtimeBindingId, chatId: id, panel: 'whatsapp' });
  };
  const chatSettings = selected && <ConversationSettings runtimeBindingId={runtimeBindingId} chatId={chatId}
    isDirect={selected.kind === 'personal'} isCommunity={selected.kind === 'community'} />;
  const tabs = asArray(options.conversationPanels).map(asRecord).filter(item => asArray(item.targets).includes(selected?.kind));
  const filters = asArray(options.conversationFilters).map(asRecord);
  const renderConversation = (entry: ConversationEntry) => {
    const knownCount = entry.messageCount > 0 || (entry.kind === 'group'
      ? Boolean(history.data?.groupSummaries)
      : history.data?.pageInfo.hasNextPage === false && !search);
    const summaryOnly = entry.messageCount > 0 && !entry.lastMessage;
    return <button type="button" className={`conversation-row${entry.id === chatId ? ' selected' : ''}`}
      key={entry.id} aria-current={entry.id === chatId ? 'true' : undefined} onClick={() => select(entry.id)}>
      <ConversationAvatar size={42} src={entry.avatarDataUrl} kind={entry.kind} label={readableChatTitle(entry.title, entry.id)}/>
      <span className={`conversation-row-copy${summaryOnly ? ' summary-only' : ''}`}>
        <span className="conversation-row-heading"><strong>{readableChatTitle(entry.title, entry.id)}</strong>{entry.dismantled ? <span> · Dismantled</span> : entry.departure ? <span> · {entry.departure === 'removed' ? 'Removed' : entry.departure === 'left' ? 'Left' : 'Former chat'}</span> : null}</span>
        {entry.kind === 'community' ? <span className="conversation-row-context">Community</span>
          : knownCount ? <ConversationPreview count={entry.messageCount} lastMessage={entry.lastMessage} lastMessageAt={entry.lastMessageAt}/> : null}
      </span>
    </button>;
  };

  return <ConversationSplitPane className={`conversation-workspace${selected ? ' has-conversation' : ''}`} initialWidth={310} storageKey="wabp-conversation-list-width">
    <aside className="conversation-rail" aria-label="Conversations">
      <header className="conversation-rail-header"><Typography.Title level={4}>{senderName}</Typography.Title><Space size={4}>
        <SyncChatsAndContacts compact runtimeBindingId={runtimeBindingId} onSynced={() => { groups.reload(); contacts.reload(); history.reload(); }} />
        <Dropdown trigger={['click']} menu={{ items: [{ key: 'private', label: 'New conversation' }, { key: 'group', label: 'Create group' }, { key: 'community', label: 'Create community' }, { key: 'join', label: 'Join by invite' }], onClick: ({ key }) => key === 'private' ? newConversation() : key === 'join' ? join() : setDialog(key) }}><Button type="text" aria-label="New conversation or group" icon={<Plus size={20}/>}/></Dropdown>
      </Space></header>
      <Input.Search aria-label="Search conversations" allowClear placeholder="Search chats, contacts or groups" value={query} onChange={event => setQuery(event.target.value)}/>
      <div className="conversation-filters">{filters.map(item => <Button size="small" type={filter === item.id ? 'primary' : 'text'} key={stringValue(item.id)} onClick={() => setFilter(stringValue(item.id))}>{stringValue(item.label)}</Button>)}</div>
      {[contacts.error, groups.error, history.error].filter(Boolean).map(error => <Alert key={error} type="error" message={error}/>)}
      <div className="conversation-list" role="list">
        {conversationSections(visible, entries).map(section => {
          const header = renderConversation(section.entry);
          const content = <>{section.children.length > 0 && <div className="conversation-community-children" role="group" aria-label={section.title}>{section.children.map(renderConversation)}</div>}
            {[...section.historical].map(([label, items]) => <ConversationBranch key={label} className="conversation-community-children"
              storageKey={`wabp-branch:${runtimeBindingId}:${section.id}:${label}`} label={label} forceOpen={Boolean(search)}
              header={<div className="conversation-section-title">{label}</div>}>{items.map(renderConversation)}</ConversationBranch>)}</>;
          return section.children.length || section.historical.size ? <ConversationBranch className="conversation-section" key={section.id}
            storageKey={`wabp-branch:${runtimeBindingId}:${section.id}`} label={section.title} forceOpen={Boolean(search)} header={header}>{content}</ConversationBranch>
            : <div className="conversation-section" key={section.id}>{header}</div>;
        })}
        {!visible.length && !history.loading && !contacts.loading && !groups.loading ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No matching conversations"/> : null}
        {(!history.data && history.loading) || (!contacts.data && contacts.loading) || (!groups.data && groups.loading) ? <Spin className="conversation-list-loading"/> : null}
        {history.data?.pageInfo.hasNextPage ? <Button block loading={history.loading} onClick={() => { setEarlierChats(current => [...current, ...(history.data?.items ?? [])]); setCursor(history.data?.pageInfo.nextCursor ?? ''); }}>Load more conversations</Button> : null}
      </div>
    </aside>
    <main className="conversation-main" aria-label={selected ? `Conversation with ${readableChatTitle(selected.title, selected.id)}` : 'Conversation'}>
      {selected ? <>
        <header className="conversation-header">
          <Button className="conversation-back" type="text" aria-label="Back to conversations" icon={<ArrowLeft size={20}/>} onClick={showList}/>
          <ConversationAvatar size={40} src={selected.avatarDataUrl} kind={selected.kind} label={readableChatTitle(selected.title, selected.id)}/>
          <div className="conversation-title"><Typography.Text strong ellipsis title={readableChatTitle(selected.title, selected.id)}>{readableChatTitle(selected.title, selected.id)}</Typography.Text><Space className="conversation-title-context" size={4} wrap>
            {selected.parentId ? <Button type="link" size="small" onClick={() => select(selected.parentId!)}>{selected.parentName ?? 'Community'} <ChevronRight size={12}/></Button> : <Typography.Text type="secondary">{selected.kind === 'personal' ? 'Private conversation' : selected.kind === 'community' ? 'Community' : 'Group'}</Typography.Text>}
          </Space></div>
          <div className="conversation-header-actions">{tabs.map(item => <Button key={stringValue(item.id)} type={panel === item.id ? 'primary' : 'text'} aria-label={stringValue(item.label)} title={stringValue(item.label)} icon={item.id === 'chat' ? <MessageCircle size={16}/> : item.id === 'whatsapp' ? <Smartphone size={16}/> : <Settings size={16}/>} onClick={() => selectPanel(stringValue(item.id))}><span className="conversation-panel-label">{stringValue(item.label)}</span></Button>)}</div>
        </header>
        <div className="conversation-body">
          <section className="conversation-chat" hidden={panel !== 'chat'}>
            {selected.kind === 'community' ? (panel === 'chat' ? <div className="conversation-settings">
              <Typography.Title level={4}>Community conversations</Typography.Title>
              <Button icon={<Plus size={16}/>} onClick={() => {
                const next = new URLSearchParams(params); next.set('panel', 'whatsapp'); next.set('info', 'groups'); setParams(next);
              }}>Manage groups</Button>
              {!liveChildren && !communityDirectory.loading ? <Typography.Text type="secondary">Showing groups from the last sync</Typography.Text> : null}
              {renderGroupDirectory(liveChildren, false)}
            </div> : null) : <>
              <div ref={archiveHost} className="conversation-history"><ArchivePage {...props} key={`${runtimeBindingId}:${chatId}:${messageRevision}`} loadMessageMenu={loadMessageMenu} conversation={selected} arrivalSignal={arrivals}/></div>
              {selected.dismantled || selected.departure || selectedGroup?.group.latestCapability?.botIsMember === false
                ? <Typography.Text type="secondary">This account can read the retained conversation history.</Typography.Text>
                : <><Typography.Text className="conversation-sender" type="secondary">Send as {senderName}</Typography.Text><MessageComposer key={`${runtimeBindingId}:${chatId}`} runtimeBindingId={runtimeBindingId} chatId={chatId} label={readableChatTitle(selected.title, selected.id)} compact reply={reply} onReplyConsumed={()=>setReply(null)} sharedContact={sharedContact?.chatId === chatId ? sharedContact : undefined} onSharedContactConsumed={() => setSharedContact(undefined)} onQueued={() => { history.reload(); arrivals.notify(); }}/></>}
            </>}
          </section>
          {panel === 'whatsapp' ? <section className="conversation-settings" key={`${runtimeBindingId}:${chatId}:whatsapp`}>
            {selected.kind === 'personal'
              ? <ContactSettingsPanel runtimeBindingId={runtimeBindingId} chatId={chatId} label={readableChatTitle(selected.title, selected.id)}
                contact={contact} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
                groups={new Map(entries.filter(entry => entry.kind === 'group').map(entry => [entry.id, entry.title]))}
                onOpenChat={select} onShareContact={shareContact} chatSettings={chatSettings} />
              : <GroupDetailWorkspace avatarUrl={selected.avatarDataUrl} parentName={selected.parentName}
                selected={selectedGroup ?? { group: { id: chatId, chatId, displayName: readableChatTitle(selected.title, selected.id), enrollmentStatus: '' }, kind: selected.kind === 'community' ? 'community' : 'standalone' }}
                runtimeBindingId={runtimeBindingId} nativeCatalogControls={nativeCatalog.data?.controls}
                modal={modal} onChanged={reload} openGroupInfo={openGroupInfo} createChild={() => setDialog('child')}
                groupDirectory={linked => renderGroupDirectory(linked, true)} chatSettings={chatSettings} />}
          </section> : null}
          {panel === 'scope' ? <section className="conversation-settings" key={`${runtimeBindingId}:${chatId}:shared-settings`}>
            <Typography.Title level={4}>Bot Profile</Typography.Title>
            {groups.error ? <Alert type="error" message={groups.error} action={<Button onClick={groups.reload}>Retry</Button>} /> : null}
            {selected.kind === 'personal' && runtimeBindingId
              ? <CrewPersonProfiles chatId={chatId} runtimeBindingId={runtimeBindingId} profiles={scopeOptions} />
              : groups.loading && !selectedGroup ? <Spin /> : linkedScopes.length ? <List dataSource={linkedScopes}
              renderItem={entry => <List.Item><Button type="link" onClick={() => openSharedSettings(entry.id)}>{entry.name}</Button></List.Item>} />
              : !groups.error ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="This conversation has no Bot Profile." /> : null}
            {selectedGroup ? <Collapse items={[{ key: 'coverage', label: 'Manage which Bot Profile covers this conversation',
              children: <>
                {scopeList.error ? <Alert type="error" message={scopeList.error} action={<Button onClick={scopeList.reload}>Retry</Button>} /> : null}
                <ScopesTab group={selectedGroup.group} scopes={scopeOptions} runtimeBindingId={runtimeBindingId} onChanged={reload} />
              </>
            }]} /> : null}
          </section> : null}
          {!['chat', 'whatsapp', 'scope'].includes(panel) ? <Button onClick={() => selectPanel('chat')}>Return to chat</Button> : null}
        </div>
      </> : <div className="conversation-welcome"><MessageCircle size={56}/><Typography.Title level={3}>Your WhatsApp workspace</Typography.Title><Typography.Paragraph type="secondary">Choose a conversation to read, reply and manage its settings.</Typography.Paragraph><Button type="primary" icon={<Plus size={16}/>} onClick={newConversation}>Start a conversation</Button></div>}
    </main>
    <CreateGroupDrawer open={dialog === 'group'} runtimeBindingId={runtimeBindingId} scopes={scopeOptions} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
    <CreateCommunityDrawer open={dialog === 'community'} runtimeBindingId={runtimeBindingId} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
    <CreateCommunityChildGroupDrawer open={dialog === 'child'} parentCommunity={selectedGroup?.kind === 'community' ? selectedGroup.group : undefined} runtimeBindingId={runtimeBindingId} scopes={scopeOptions} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reload(); }}/>
  </ConversationSplitPane>;
}
