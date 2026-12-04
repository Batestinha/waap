import { useMessageMenu, type ReplySelection } from "./useMessageMenu";
import { ConversationAvatar, ConversationPreview, ConversationSplitPane, ConversationBranch, type LastMessagePreview } from "@topomare/archive-ui";
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, App, Avatar, Button, Collapse, Dropdown, Empty, Input, List, Select, Space, Spin, Tag, Typography } from 'antd';
import { ArrowLeft, ChevronRight, GitBranch, MessageCircle, Plus, RefreshCw, Settings, Smartphone, User, Users } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { api, errorMessage, runOperatorAction, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { AsyncBoundary } from '../../components/AsyncState';
import { ArchivePage } from '../archive/ArchivePage';
import { CreateCommunityChildGroupDrawer, CreateCommunityDrawer, CreateGroupDrawer, GroupDetailWorkspace, ScopesTab, groupSelectionForChatId, type GroupTreeState } from '../groups/GroupsPage';
import { ScopeDetail } from '../groups/ScopesPage';
import { ContactSettingsPanel } from './ContactsPage';
import { CommunitySuggestions } from './CommunitySuggestions';
import { ConversationSettings } from './ConversationSettings';
import { MessageComposer } from './MessageComposer';
import { ProviderOperationsPanel } from './ProviderOperationsPanel';
import { conversationMatchesFilter, conversationSections, conversationDirectory, readableChatTitle, type ConversationEntry } from './conversationDirectory';

interface ArchiveChats { items: Array<{ id: string; title: string; kind: 'group' | 'personal'; messageCount: number; lastMessage?: LastMessagePreview; avatarDataUrl?: string; community?: { id:string; avatarDataUrl?:string }; lastMessageAt: string | null; retired: boolean }>; pageInfo: { hasNextPage: boolean; nextCursor: string | null } }

export function ConversationsPage(props: RoutedPageProps) {
  const { message, modal } = App.useApp();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const [params, setParams] = useSearchParams();
  const chatId = params.get('chatId') ?? '';
  const panel = params.get('panel') ?? 'chat';
  const [query, setQuery] = useState('');
  const [openedContacts,setOpenedContacts]=useState<Record<string,string>>({});
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [reply,setReply]=useState<ReplySelection|null>(null);
  const [messageRevision,setMessageRevision]=useState(0);
  const [sharedContact, setSharedContact] = useState<{ chatId: string; name: string; phone: string }>();
  const [dialog, setDialog] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [earlierChats, setEarlierChats] = useState<ArchiveChats['items']>([]);
  const [cursor, setCursor] = useState('');
  
  const options = asRecord(props.page.rendererOptions);
  const contacts = useOptionalPageData<{ rows: JsonRecord[] }>(runtimeBindingId ? withQueryParams('/api/v1/whatsapp/contacts', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const groups = useOptionalPageData<GroupTreeState>(runtimeBindingId ? withQueryParams('/api/v1/groups/tree', { runtimeBindingId, includeInactive: true }) : null, props.refreshKey, props.onAuthLost);
  const history = useOptionalPageData<ArchiveChats>(runtimeBindingId ? withQueryParams('/api/v1/chat/archive/chats', { runtimeBindingId, query: search || undefined, pageSize: 100, cursor: cursor || undefined }) : null, props.refreshKey, props.onAuthLost);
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
  const requestedScope = params.get('scopeId');
  const selectedScopeId = linkedScopes.find(scope => scope.id === requestedScope)?.id ?? linkedScopes[0]?.id ?? '';
  const scopeDetail = useOptionalPageData<JsonRecord>(runtimeBindingId && panel === 'scope' && selectedScopeId ? withQueryParams('/api/v1/scopes/detail', { runtimeBindingId, scopeId: selectedScopeId }) : null, props.refreshKey, props.onAuthLost);
  const reload = () => { groups.reload(); communityDirectory.reload(); scopeDetail.reload(); scopeList.reload(); };
  const actions = useOperatorActionRunner(reload, runtimeBindingId);
  const allActions = props.manifest.modules.flatMap(module => module.actions ?? []);
  const previousRuntime = useRef(runtimeBindingId);
  useEffect(() => {
    if (previousRuntime.current === runtimeBindingId) return;
    previousRuntime.current = runtimeBindingId;
    setParams(runtimeBindingId ? { runtimeBindingId } : {}, { replace: true });
    setEarlierChats([]); setCursor(''); setQuery(''); setSearch(''); setDialog(null);
  }, [runtimeBindingId, setParams]);
  useEffect(() => {
    const timer = window.setTimeout(() => { setSearch(query.trim()); setEarlierChats([]); setCursor(''); }, 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const entries = useMemo(() => {
    const archived: ConversationEntry[] = [...earlierChats, ...(history.data?.items ?? [])].map(chat => ({ ...chat, searchText: `${chat.title} ${chat.id}` }));
    const people: ConversationEntry[] = (contacts.data?.rows ?? []).filter(row => !stringValue(row.wid).endsWith('@g.us')).map(row => ({ id: stringValue(row.chatId, stringValue(row.wid)), aliases: asArray(row.aliases).filter((value): value is string => typeof value === 'string'), title: stringValue(row.displayName, stringValue(row.phoneNumber, stringValue(row.wid))), kind: 'personal', messageCount: 0, lastMessageAt: null, searchText: [row.displayName, row.phoneNumber, row.wid, row.lid].join(' ') }));
    const physical: ConversationEntry[] = (groups.data?.groups ?? []).filter(group => group.chatId.endsWith('@g.us')).map(group => {
      const parentId = group.communityMetadata?.linkedParentChatId;
      const parentName = groups.data?.groups.find(parent => parent.chatId === parentId)?.displayName;
      const archived = [...earlierChats, ...(history.data?.items ?? [])];
      const avatarDataUrl = archived.find(chat => chat.id === group.chatId)?.avatarDataUrl ?? archived.find(chat => chat.community?.id === group.chatId)?.community?.avatarDataUrl;
      return { avatarDataUrl, id: group.chatId, title: group.displayName || group.chatId, kind: group.communityMetadata?.isCommunity ? 'community' : 'group', parentId, parentName, retired: group.enrollmentStatus === 'LEFT', hidden: group.enrollmentStatus === 'IGNORED', messageCount: 0, lastMessageAt: null, searchText: `${group.displayName} ${group.chatId} ${parentName ?? ''}` };
    });
    const opened:ConversationEntry[]=Object.entries(openedContacts).map(([id,title])=>({id,title,kind:id.endsWith('@g.us') ? 'group' : 'personal',messageCount:0,lastMessageAt:null,searchText:`${title} ${id}`}));
    return conversationDirectory([archived, people, physical, opened]);
  }, [contacts.data, groups.data, history.data, earlierChats,openedContacts]);
  const selected: ConversationEntry | null = entries.find(entry => entry.id === chatId || entry.aliases?.includes(chatId)) ?? (chatId ? { id: chatId, title: chatId, kind: chatId.endsWith('@g.us') ? 'group' as const : 'personal' as const, messageCount: 0, lastMessageAt: null, searchText: chatId } : null);
  const visible = entries.filter(entry => conversationMatchesFilter(entry, filter) && (!search || entry.searchText.toLocaleLowerCase().includes(search.toLocaleLowerCase()) || history.data?.items.some(chat => chat.id === entry.id)));
  const select = (id: string, label?:string) => {
    id = entries.find(entry => entry.id === id || entry.aliases?.includes(id))?.id ?? id;
    if(label)setOpenedContacts(current=>({...current,[id]:label}));
    const next = new URLSearchParams({ runtimeBindingId, chatId: id });
    setParams(next);
  };
  const selectPanel = (value: string) => {
    const next = new URLSearchParams(params); next.set('panel', value); next.delete('pluginSection'); setParams(next);
  };
  const run = async (work: () => Promise<unknown>, success: string) => {
    try { const result = await work(); message.success(success); reload(); return result; } catch (error) { message.error(errorMessage(error)); return undefined; }
  };
  const sync = async () => {
    setSyncing(true);
    try { await Promise.all([api('/api/v1/groups/discover', { method: 'POST', bodyJson: { runtimeBindingId } }), runOperatorAction('account.refreshKnownAccounts', { runtimeBindingId })]); groups.reload(); contacts.reload(); history.reload(); }
    catch (error) { message.error(errorMessage(error)); } finally { setSyncing(false); }
  };
  const newConversation = () => {
    let value = '';
    modal.confirm({ title: 'Start a conversation', content: <Input autoFocus aria-label="Phone or WhatsApp ID" placeholder="Phone number with country code" onChange={event => { value = event.target.value; }}/>, okText: 'Open chat', onOk: () => {
      const id = value.includes('@') ? value.trim() : `${value.replace(/\D/g, '')}@s.whatsapp.net`;
      if (!/^[^\s@]+@(s\.whatsapp\.net|c\.us|lid)$/.test(id)) throw new Error('Enter a phone number with country code or a WhatsApp ID.');
      select(id);
    }});
  };
  const shareContact = (name: string, phone: string) => {
    let destination = '';
    modal.confirm({
      title: 'Choose a conversation to share this contact',
      content: <Select aria-label="Destination conversation" placeholder="Choose a conversation" className="full-width"
        showSearch optionFilterProp="label" options={entries.filter(entry => entry.kind !== 'community' && !entry.retired)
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
  if (!runtimeBindingId) return <Alert type="info" message="Select a WhatsApp account to open its conversations."/>;
  const communityChildren = groups.data?.communities.find(node => node.community.chatId === chatId);
  const registeredChildren = communityChildren ? [...communityChildren.announcementGroups, ...communityChildren.childGroups] : [];
  const liveChildren = communityDirectory.data?.linkedGroups;
  const children = liveChildren ?? registeredChildren.filter(group => group.enrollmentStatus !== 'LEFT');
  const currentIds = new Set(children.map(child => child.chatId));
  const retiredChildren = registeredChildren.filter(child => !currentIds.has(child.chatId) && child.enrollmentStatus === 'LEFT');
  const renderChild = (group: { chatId: string; displayName: string; isCommunityAnnounce?: boolean }) => {
    const registered = registeredChildren.find(child => child.chatId === group.chatId);
    const isCurrent = liveChildren?.some(child => child.chatId === group.chatId);
    const showJoin = isCurrent && !group.isCommunityAnnounce &&
      (!registered || registered.enrollmentStatus === 'LEFT' || registered.latestCapability?.botIsMember === false);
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
    ] : undefined}>
      <Button type="text" block className="community-chat-link" onClick={() => select(group.chatId, group.displayName)}>
        <Users size={18}/>{group.displayName}<ChevronRight size={16}/>
      </Button>
    </List.Item>;
  };
  const tabs = asArray(options.conversationPanels).map(asRecord).filter(item => asArray(item.targets).includes(selected?.kind));
  const filters = asArray(options.conversationFilters).map(asRecord);
  const renderConversation = (entry: ConversationEntry) => <button type="button" className={`conversation-row${entry.id === chatId ? ' selected' : ''}`} key={entry.id} aria-current={entry.id === chatId ? 'true' : undefined} onClick={() => select(entry.id)}>
          <ConversationAvatar size={42} src={entry.avatarDataUrl} kind={entry.kind} label={readableChatTitle(entry.title, entry.id)}/>
          <span className="conversation-row-copy"><span className="conversation-row-heading"><strong>{readableChatTitle(entry.title, entry.id)}</strong></span>{entry.kind === 'community' ? <span className="conversation-row-context">Community</span> : <ConversationPreview count={entry.messageCount} lastMessage={entry.lastMessage} lastMessageAt={entry.lastMessageAt} />}</span>
        </button>;

  return <ConversationSplitPane className={`conversation-workspace${selected ? ' has-conversation' : ''}`} initialWidth={310} storageKey="wabp-conversation-list-width">
    <aside className="conversation-rail" aria-label="Conversations">
      <header className="conversation-rail-header"><Typography.Title level={4}>Chats</Typography.Title><Space size={4}>
        <Button type="text" aria-label="Sync WhatsApp" title="Sync WhatsApp" icon={<RefreshCw size={18}/>} loading={syncing} onClick={() => void sync()}/>
        <Dropdown trigger={['click']} menu={{ items: [{ key: 'private', label: 'New conversation' }, { key: 'group', label: 'Create group' }, { key: 'community', label: 'Create community' }, { key: 'join', label: 'Join by invite' }], onClick: ({ key }) => key === 'private' ? newConversation() : key === 'join' ? join() : setDialog(key) }}><Button type="text" aria-label="New conversation or group" icon={<Plus size={20}/>}/></Dropdown>
      </Space></header>
      <Input.Search aria-label="Search conversations" allowClear placeholder="Search chats, contacts or groups" value={query} onChange={event => setQuery(event.target.value)}/>
      <div className="conversation-filters">{filters.map(item => <Button size="small" type={filter === item.id ? 'primary' : 'text'} key={stringValue(item.id)} onClick={() => setFilter(stringValue(item.id))}>{stringValue(item.label)}</Button>)}</div>
      {[contacts.error, groups.error, history.error].filter(Boolean).map(error => <Alert key={error} type="error" message={error}/>)}
      <div className="conversation-list" role="list">
        {conversationSections(visible, entries).map(section => {
          const header=section.entry?renderConversation(section.entry):<div className="conversation-section-title">Retired standalone groups</div>;
          const content=<>{section.children.length>0&&<div className="conversation-community-children" role="group" aria-label={section.title}>{section.children.map(renderConversation)}</div>}{section.retiredChildren.length>0&&<ConversationBranch className="conversation-community-children conversation-retired" key={`${runtimeBindingId}:${section.id}:retired`} storageKey={`wabp-branch:${runtimeBindingId}:${section.id}:retired`} label={`Retired · ${section.title}`} forceOpen={Boolean(search)} header={<div className="conversation-section-title">Retired</div>}>{section.retiredChildren.map(renderConversation)}</ConversationBranch>}</>;
          return section.children.length||section.retiredChildren.length ? <ConversationBranch className="conversation-section" key={`${runtimeBindingId}:${section.id}`} storageKey={`wabp-branch:${runtimeBindingId}:${section.id}`} label={section.title} forceOpen={Boolean(search)} header={header}>{content}</ConversationBranch>:<div className="conversation-section" key={section.id}>{header}</div>;
        })}
        {!visible.length && !history.loading && !contacts.loading && !groups.loading ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={filter === 'hidden' ? 'No ignored or left groups' : 'No matching conversations'}/> : null}
        {history.loading || contacts.loading || groups.loading ? <Spin className="conversation-list-loading"/> : null}
        {history.data?.pageInfo.hasNextPage ? <Button block loading={history.loading} onClick={() => { setEarlierChats(current => [...current, ...(history.data?.items ?? [])]); setCursor(history.data?.pageInfo.nextCursor ?? ''); }}>Load more conversations</Button> : null}
      </div>
    </aside>
    <main className="conversation-main" aria-label={selected ? `Conversation with ${readableChatTitle(selected.title, selected.id)}` : 'Conversation'}>
      {selected ? <>
        <header className="conversation-header">
          <Button className="conversation-back" type="text" aria-label="Back to conversations" icon={<ArrowLeft size={20}/>} onClick={() => setParams({ runtimeBindingId })}/>
          <ConversationAvatar size={40} src={selected.avatarDataUrl} kind={selected.kind} label={readableChatTitle(selected.title, selected.id)}/>
          <div className="conversation-title"><Typography.Text strong ellipsis title={readableChatTitle(selected.title, selected.id)}>{readableChatTitle(selected.title, selected.id)}</Typography.Text><Space className="conversation-title-context" size={4} wrap>
            {selected.parentId ? <Button type="link" size="small" onClick={() => select(selected.parentId!)}>{selected.parentName ?? 'Community'} <ChevronRight size={12}/></Button> : <Typography.Text type="secondary">{selected.kind === 'personal' ? 'Private conversation' : selected.kind === 'community' ? 'Community' : 'Group'}</Typography.Text>}
            {linkedScopes.map(scope => <Tag key={scope.id} onClick={() => selectPanel('scope')} className="conversation-scope-tag">{scope.name}</Tag>)}
          </Space></div>
          <div className="conversation-header-actions">{tabs.map(item => <Button key={stringValue(item.id)} type={panel === item.id ? 'primary' : 'text'} aria-label={stringValue(item.label)} title={stringValue(item.label)} icon={item.id === 'chat' ? <MessageCircle size={16}/> : item.id === 'whatsapp' ? <Smartphone size={16}/> : <Settings size={16}/>} onClick={() => selectPanel(stringValue(item.id))}><span className="conversation-panel-label">{stringValue(item.label)}</span></Button>)}</div>
        </header>
        <div className="conversation-body">
          <section className="conversation-chat" hidden={panel !== 'chat'}>
            {selected.kind === 'community' ? <div className="conversation-settings"><Typography.Title level={4}>Community conversations</Typography.Title><Typography.Paragraph type="secondary">Open a subgroup to read and send messages. WhatsApp and scope settings are available above.</Typography.Paragraph><Button icon={<Plus size={16}/>} onClick={() => setDialog('child')}>Create subgroup</Button>{!liveChildren && !communityDirectory.loading ? <Typography.Text type="secondary">Showing groups from the last sync</Typography.Text> : null}<List loading={communityDirectory.loading} dataSource={children} renderItem={renderChild}/>
              <Collapse items={[{ key: 'suggestions', label: 'Subgroup suggestions', children:
                <CommunitySuggestions key={chatId} runtimeBindingId={runtimeBindingId} communityId={chatId}
                  canReview={communityChildren?.community.latestCapability?.botIsAdmin === true}
                  hintChoices={children.filter(child => registeredChildren.some(group =>
                    group.chatId === child.chatId && (group.latestCapability?.botIsMember ?? group.enrollmentStatus === 'ENROLLED')
                  )).map(group => ({ value: group.chatId, label: group.displayName }))} onChanged={reload} />
              }]} />
              {retiredChildren.length ? <Collapse items={[{ key: 'retired', label: `Retired groups (${retiredChildren.length})`, children: <List dataSource={retiredChildren} renderItem={renderChild} /> }]} /> : null}</div> : <>
              <div className="conversation-history"><ArchivePage {...props} key={`${runtimeBindingId}:${chatId}:${messageRevision}`} loadMessageMenu={loadMessageMenu} conversation={selected}/></div>
              <MessageComposer key={`${runtimeBindingId}:${chatId}`} runtimeBindingId={runtimeBindingId} chatId={chatId} label={readableChatTitle(selected.title, selected.id)} compact reply={reply} onReplyConsumed={()=>setReply(null)} sharedContact={sharedContact?.chatId === chatId ? sharedContact : undefined} onSharedContactConsumed={() => setSharedContact(undefined)} onQueued={() => { history.reload(); }}/>
            </>}
          </section>
          {panel === 'whatsapp' ? <section className="conversation-settings" key={`${runtimeBindingId}:${chatId}:whatsapp`}>
            {selected.kind === 'personal' ? <ContactSettingsPanel runtimeBindingId={runtimeBindingId} chatId={chatId} label={readableChatTitle(selected.title, selected.id)} contact={contact} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} groups={new Map(entries.filter(entry => entry.kind === 'group').map(entry => [entry.id, entry.title]))} onOpenChat={select} onShareContact={shareContact}/> : selectedGroup ? <GroupDetailWorkspace embedded avatarUrl={selected.avatarDataUrl} selected={selectedGroup} runtimeBindingId={runtimeBindingId} scopes={scopeOptions} nativeCatalogControls={nativeCatalog.data?.controls} modal={modal} onChanged={reload}/> : <Alert type="info" message="Refresh from WhatsApp to load this group’s settings."/>}
            <ConversationSettings runtimeBindingId={runtimeBindingId} chatId={chatId} isDirect={selected.kind === 'personal'} isCommunity={selected.kind === 'community'}/>
            <Collapse items={[{ key: 'actions', label: 'Conversation actions', children: <ProviderOperationsPanel runtimeBindingId={runtimeBindingId} chatId={chatId} target="chat"/> }]}/>
          </section> : null}
          {panel === 'scope' ? <section className="conversation-settings" key={`${runtimeBindingId}:${chatId}:scope`}>
            <Typography.Title level={4}>Scope settings</Typography.Title>
            {linkedScopes.length ? <>
              <Typography.Paragraph type="secondary">{linkedScopes.some(scope => scope.inheritedFromCommunityChatId) ? 'This conversation shares its community’s scope. Changes apply to every conversation covered by that scope.' : 'Changes apply to all conversations sharing this scope.'}</Typography.Paragraph>
              <Select aria-label="Scope for this conversation" value={selectedScopeId} options={linkedScopes.map(scope => ({ value: scope.id, label: `${scope.name}${scope.inheritedFromCommunityChatId ? ' · inherited from community' : ''}` }))} onChange={id => { const next = new URLSearchParams(params); next.set('scopeId', id); setParams(next); }} style={{ width: '100%', marginBottom: 16 }}/>
              <AsyncBoundary state={scopeDetail}>{data => <ScopeDetail inlinePlugins scope={data} actions={allActions} runAction={actions.runAction} refreshKey={props.refreshKey} runtimeBindingId={runtimeBindingId} onAuthLost={props.onAuthLost} onChanged={reload}/>}</AsyncBoundary>
            </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="This conversation has no shared scope."/>}
            {selectedGroup ? <Collapse items={[{ key: 'links', label: 'Manage which scopes cover this conversation', children: <ScopesTab group={selectedGroup.group} scopes={scopeOptions} runtimeBindingId={runtimeBindingId} run={run}/> }]}/> : null}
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
