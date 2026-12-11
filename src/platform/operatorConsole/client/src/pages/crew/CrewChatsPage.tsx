import { ConversationLanguage } from '../runtime/LanguagePage';
import { ContextualTools } from '../plugins/ContextualTools';
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { Alert, Button, Card, Collapse, Empty, Grid, Input, Segmented, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { X } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useDirectoryRead, useOptionalPageData } from '../../app/hooks';
import { withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { CrewChatBots } from '../groups/CrewChatBots';
import { CrewPersonProfiles } from '../whatsapp/CrewPersonProfiles';
import { DepartureTag, FixtureTag, ORIGIN_LABEL, ProfileCell, pagePath, profilesDiffer, runAction, useCrew,
  type CrewBot, type CrewChat, type CrewChats, type CrewPerson, type CrewUnit } from './crewModel';
import { ChatFixtureControl } from './ChatFixtureControl';

type Filter = 'all' | 'communities' | 'groups' | 'people' | 'differ';
/** 12-10 (user): production groups and test groups (the WABP fixture flag) apart; chats the crew left listed too. */
type Kind = 'production' | 'fixture' | 'both';
type When = 'current' | 'former' | 'both';

/**
 * Bot Profiles console (user 12-10, mockup "Chats"): every chat a bot of the crew is in, grouped by community, then
 * standalone groups, then people; one column per crew bot with the profile it uses there. A chat opens a side panel
 * with each bot's profile choice and links to read or reply as one bot.
 */
export function CrewChatsPage(props: RoutedPageProps & { crewBindingId?: string; peopleOnly?: boolean }): ReactElement {
  const crew = useCrew(props, props.crewBindingId);
  const screens = Grid.useBreakpoint();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const search = params.get('q') ?? '';
  const [query, setQuery] = useState(search);
  const peopleOnly = props.peopleOnly ?? props.page.rendererOptions?.directory === 'people';
  const filter = peopleOnly ? 'people' : (params.get('kind') ?? 'all') as Filter;
  const updateQuery = (key: string, value: string) => { const next = new URLSearchParams(params); next.set(key, value); setParams(next, { replace: true }); };
  const setFilter = (value: Filter) => updateQuery('kind', value);
  const filtersOpen = params.get('filters') === 'open';
  const kind = (params.get('fixtures') ?? 'production') as Kind;
  const setKind = (value: Kind) => updateQuery('fixtures', value);
  const when = (params.get('when') ?? 'both') as When;
  const setWhen = (value: When) => updateQuery('when', value);
  const selectedId = params.get('chatId') ?? '';
  const crewId = crew?.crewId ?? '';

  const savedBy = params.get('savedBy') ?? '';
  const inboundTo = params.get('inboundTo') ?? '';
  const profileSource = params.get('profileSource') ?? '';
  const profileId = params.get('profileId') ?? '';
  const { data, error, reload: load } = useDirectoryRead<CrewChats>('crew.chats', crewId ? { crewId,
    ...(peopleOnly ? { directory: true, savedBy, inboundTo, profileId, ...(profileSource ? { profileSource } : {}) } : {}),
    ...(search ? { query: search } : {}) } : null, props.refreshKey, props.onAuthLost);
  useEffect(() => { setQuery(search); }, [search]);
  useEffect(() => {
    if (query.trim() === search) return;
    const timer = window.setTimeout(() => setParams(current => {
      const next = new URLSearchParams(current);
      if (query.trim()) next.set('q', query.trim());
      else next.delete('q');
      return next;
    }, { replace: true }), 300);
    return () => window.clearTimeout(timer);
  }, [query, search, setParams]);

  const profileList = useOptionalPageData<unknown[]>(crew ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId: crew.bindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const profiles = useMemo(() => asArray(profileList.data).map(asRecord).filter(row => stringValue(row.kind) !== 'GLOBAL')
    .map(row => ({ value: stringValue(row.id), label: stringValue(row.name, stringValue(row.id)) })), [profileList.data]);

  if (!crew) return <Alert type="info" showIcon message="Choose a crew or solo bot." />;
  if (error) return <Alert type="error" showIcon message={error} action={<Button onClick={() => void load()}>Retry</Button>} />;
  if (!data) return <Spin />;

  const needle = search.toLocaleLowerCase();
  const everyChat = [...data.communities.flatMap(unit => unit.chats), ...data.groups];
  const ofKind = (chat: CrewChat) => kind === 'both' || (kind === 'fixture') === chat.fixture.fixture;
  const ofWhen = (chat: CrewChat) => when === 'both' || (when === 'former') === chat.former;
  const matches = (chat: CrewChat) => ofKind(chat) && ofWhen(chat) && (!needle || chat.displayName.toLocaleLowerCase().includes(needle))
    && (filter !== 'differ' || profilesDiffer(chat));
  const communities = data.communities.map(unit => ({ ...unit, chats: unit.chats.filter(matches) })).filter(unit => unit.chats.length);
  const groups = data.groups.filter(matches);
  const inView = everyChat.filter(ofKind);
  const counts = {
    communities: communities.length, groups: groups.length, people: data.people.total,
    differ: everyChat.filter(chat => ofKind(chat) && ofWhen(chat) && profilesDiffer(chat)).length,
    production: everyChat.filter(chat => !chat.fixture.fixture).length, fixture: everyChat.filter(chat => chat.fixture.fixture).length,
    current: inView.filter(chat => !chat.former).length, former: inView.filter(chat => chat.former).length
  };
  const show = (section: Filter) => filter === 'all' || filter === section || (filter === 'differ' && section !== 'people');
  const select = (chatId: string) => { const next = new URLSearchParams(params); next.delete('detailTab'); next.delete('forAccount'); next.set('chatId', chatId); setParams(next); };
  const close = () => { const next = new URLSearchParams(params); next.delete('chatId'); next.delete('detailTab'); next.delete('forAccount'); setParams(next); };
  const allChats = [...data.communities.flatMap(unit => unit.chats.map(chat => ({ chat, unit }))), ...data.groups.map(chat => ({ chat, unit: null as CrewUnit | null }))];
  const selectedChat = allChats.find(entry => entry.chat.chatId === selectedId);
  const selectedPerson = data.people.rows.find(person => person.chatId === selectedId);
  // USER 12-11: a community's page is its main group's Settings in Chats.
  const chatsPath = pagePath(props, 'chat-archive', '/chats');
  const communityLink = (unitId: string) => withQueryParams(chatsPath, { unit: unitId, panel: 'settings', info: 'community', runtimeBindingId: crew.bindingId });

  const answers = (chat: CrewChat): ReactElement => {
    const acting = data.bots.filter(bot => chat.cells[bot.bindingId]?.acts);
    if (acting.length === 1) return <Typography.Text type="secondary">{acting[0]!.name}</Typography.Text>;
    if (!acting.length) return <Typography.Text type="secondary">None assigned</Typography.Text>;
    return <Typography.Text type="secondary">{acting.map(bot => bot.name).join(' · ')}</Typography.Text>;
  };
  const compact = Boolean(selectedChat || selectedPerson) || !screens.lg;
  const botColumns = (unitName?: string) => data.bots.map(bot => ({
    title: bot.name,
    key: bot.bindingId, width: '24%',
    render: (_: unknown, chat: CrewChat) => <ProfileCell cell={chat.cells[bot.bindingId]} unitName={unitName} />
  }));
  const chatTable = (chats: CrewChat[], unit: CrewUnit | null) => <Table<CrewChat> size="small" rowKey="chatId" dataSource={chats}
    pagination={chats.length > 15 ? { pageSize: 15, size: 'small' } : false} scroll={{ x: 'max-content' }}
    rowClassName={chat => chat.chatId === selectedId ? 'crew-row-selected' : ''}
    onRow={chat => ({ onClick: () => select(chat.chatId), style: { cursor: 'pointer' } })}
    columns={[
      { title: 'Chat', key: 'chat', render: (_, chat) => <div className="crew-chat-name">
        <Space size={4} wrap><Typography.Text strong>{chat.displayName}</Typography.Text>
          {kind === 'both' && (!unit || !unit.fixture || chat.fixture.reason === 'marked') ? <FixtureTag status={chat.fixture} /> : null}
          {chat.former && chat.dismantled ? <DepartureTag departure="dismantled" /> : null}</Space>
        <Typography.Text type="secondary">{chat.former ? formerLine(chat, data.bots)
          : unit ? ORIGIN_LABEL[chat.origin ?? ''] ?? 'Group' : `${chat.members} ${chat.members === 1 ? 'member' : 'members'}`}</Typography.Text>
        {compact && data.bots.length > 1 && !chat.former ? <span className="crew-chat-answers"><Typography.Text type="secondary">Assigned accounts · </Typography.Text>{answers(chat)}</span> : null}
      </div> },
      ...botColumns(unit?.name),
      ...(data.bots.length > 1 && !compact ? [{ title: 'Assigned accounts', key: 'answers', render: (_: unknown, chat: CrewChat) =>
        chat.former ? <Typography.Text type="secondary">—</Typography.Text> : answers(chat) }] : [])
    ]} />;
  /** Current chats, then the crew's former ones (left, removed or dismantled) folded below, unless only those are shown. */
  const chatList = (chats: CrewChat[], unit: CrewUnit | null) => {
    const current = chats.filter(chat => !chat.former);
    const former = chats.filter(chat => chat.former);
    if (!former.length || !current.length) return chatTable(chats, unit);
    const dismantled = former.filter(chat => chat.dismantled).length;
    return <>
      {chatTable(current, unit)}
      <Collapse ghost size="small" className="crew-former" defaultActiveKey={former.some(chat => chat.chatId === selectedId) ? ['former'] : []} items={[{
        key: 'former', label: <Typography.Text type="secondary">{`Former chats · ${former.length}${dismantled ? ` (${dismantled} dismantled)` : ''}`}</Typography.Text>,
        children: chatTable(former, unit)
      }]} />
    </>;
  };

  const accountNames = (bindings: string[]) => data.bots.filter(bot => bindings.includes(bot.bindingId)).map(bot => bot.name).join(', ');
  const pageSize = 20;
  const pageCount = Math.max(1, Math.ceil(data.people.rows.length / pageSize));
  const personPage = Math.max(1, Math.min(Number.parseInt(params.get('page') ?? '1', 10) || 1, pageCount));
  const peopleTable = data.people.rows.length ? <div className="people-directory">
    <table aria-label="People in this crew"><thead><tr><th>Person</th><th>Saved in WhatsApp by</th><th>Wrote privately to</th></tr></thead>
      <tbody>{data.people.rows.slice((personPage - 1) * pageSize, personPage * pageSize).map(person => <tr key={person.identityId} className={person.chatId === selectedId ? 'crew-row-selected' : undefined}>
        <td><button type="button" onClick={() => select(person.chatId)}>{person.name}</button></td>
        <td>{accountNames(person.savedBy) || '—'}</td>
        <td>{accountNames(person.privateInboundTo) || '—'}</td>
      </tr>)}</tbody>
    </table>
    {pageCount > 1 && <nav aria-label="People pages"><Space>
      <Button disabled={personPage === 1} onClick={() => updateQuery('page', String(personPage - 1))}>Previous</Button>
      <span>{personPage} / {pageCount}</span>
      <Button disabled={personPage === pageCount} onClick={() => updateQuery('page', String(personPage + 1))}>Next</Button>
    </Space></nav>}
  </div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No people match these filters." />;

  const forAccount = data.bots.find(bot => bot.bindingId === (params.get('forAccount') ?? crew.bindingId));
  const accountChoice = <Select<string> aria-label="Account for this conversation" value={forAccount?.bindingId ?? null}
    placeholder="Choose an account" options={data.bots.map(bot => ({ value: bot.bindingId, label: bot.name }))}
    onChange={id => updateQuery('forAccount', id)} />;
  const panel = selectedChat || selectedPerson ? <aside className="crew-chat-panel" aria-label="Selected chat">
    <div className="crew-chat-panel-head">
      <div>
        <Typography.Text type="secondary">{selectedChat ? selectedChat.unit ? `${selectedChat.unit.name} · ${ORIGIN_LABEL[selectedChat.chat.origin ?? ''] ?? 'group'}` : 'Group' : 'Private chat'}</Typography.Text>
        <Typography.Title level={4}>{selectedChat?.chat.displayName ?? selectedPerson?.name}</Typography.Title>
      </div>
      <Button type="text" icon={<X size={18} />} aria-label="Close" onClick={close} />
    </div>
    {selectedPerson ? <dl className="person-contact-evidence">
      <div><dt>Saved in WhatsApp by</dt><dd>{data.bots.filter(bot => selectedPerson.savedBy.includes(bot.bindingId)).map(bot => bot.name).join(', ') || 'No observed save'}</dd></div>
      <div><dt>Primary phone address book</dt><dd>No device readback available</dd></div>
      <div><dt>Wrote privately to</dt><dd>{data.bots.filter(bot => selectedPerson.privateInboundTo.includes(bot.bindingId)).map(bot => bot.name).join(', ') || 'No recorded inbound message'}</dd></div>
    </dl> : null}
    <Tabs activeKey={params.get('detailTab') ?? 'profiles'} onChange={tab => updateQuery('detailTab', tab)} items={[
      { key: 'profiles', label: selectedChat ? 'Who answers' : 'Bot Profiles', children: selectedChat
        ? <Space direction="vertical" className="full-width">
            {selectedChat.chat.former ? <Alert type="info" showIcon message={formerLine(selectedChat.chat, data.bots)} /> : null}
            <ChatFixtureControl key={`fixture-${selectedId}`} chatId={selectedId} status={selectedChat.chat.fixture}
              inCommunity={selectedChat.unit?.kind === 'COMMUNITY' && selectedChat.unit.rootChatId !== selectedId}
              communityRoot={selectedChat.unit?.kind === 'COMMUNITY' && selectedChat.unit.rootChatId === selectedId} onChanged={() => void load()} />
            <CrewChatBots key={selectedId} chatId={selectedId} displayName={selectedChat.chat.displayName} runtimeBindingId={crew.bindingId} profiles={profiles} onChanged={() => void load()} />
          </Space>
        : <CrewPersonProfiles key={selectedId} chatId={selectedId} runtimeBindingId={crew.bindingId} profiles={profiles} /> },
      { key: 'language', label: 'Language', children: <Space direction="vertical">{accountChoice}
        {forAccount && <ConversationLanguage key={forAccount.bindingId + selectedId} runtimeBindingId={forAccount.bindingId}
          subjectKind={selectedPerson ? 'IDENTITY' : 'GROUP'} subjectId={selectedPerson?.identityId ?? selectedId}
          name={selectedPerson?.name ?? selectedChat!.chat.displayName} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} />}</Space> },
      ...(selectedPerson ? [{ key: 'access', label: 'Access', children: <Space direction="vertical">{accountChoice}
        {forAccount && <Button onClick={() => navigate(withQueryParams('/chats/person-access', { runtimeBindingId: forAccount.bindingId, person: selectedId }))}>
          Open access for {selectedPerson.name} on {forAccount.name}</Button>}</Space> }] : []),
      { key: 'conversation', label: 'Conversation', children: <OpenAs bots={data.bots} chat={selectedChat?.chat}
        onOpen={(bindingId, panelName) => navigate(withQueryParams(chatsPath,
          { runtimeBindingId: crew.bindingId, as: bindingId, chatId: selectedId, ...(panelName ? { panel: panelName } : {}) }))} /> }
    ]} />
    {(() => {
      const current = data.bots.flatMap(bot => {
        if (selectedChat) {
          const profile = selectedChat.chat.cells[bot.bindingId]?.profile;
          return profile ? [{ bot, profile: profile.id, name: profile.name }] : [];
        }
        const contexts = selectedPerson?.cells[bot.bindingId]?.contexts ?? [];
        return [...new Map(contexts.map(context => [context.botProfileId, { bot, profile: context.botProfileId, name: context.label }])).values()];
      });
      const target = selectedPerson ? 'person' : selectedChat?.unit?.rootChatId === selectedId && selectedChat.unit.kind === 'COMMUNITY' ? 'community' : 'group';
      const contexts = current.filter(row => row.profile);
      return contexts.map(row => <ContextualTools key={row.bot.bindingId + row.profile} {...props} target={target}
        label={`Tools · ${row.bot.name} · ${row.name}`} targetId={selectedId} runtimeBindingId={row.bot.bindingId} scopeId={row.profile!} />);

    })()}
    {selectedChat?.unit?.id && selectedChat.unit.kind === 'COMMUNITY' ? <Button type="link" onClick={() => navigate(communityLink(selectedChat.unit!.id!))}>
      Open the community in Chats</Button> : null}
  </aside> : null;

  return <div className="crew-page">

    <Space wrap className="crew-filters">
      <Input.Search allowClear aria-label={peopleOnly ? 'Find a person' : 'Find a chat or person'} placeholder={peopleOnly ? 'Find a person' : 'Find a chat or person'} value={query} onChange={event => setQuery(event.target.value)} style={{ width: 300 }} />
      {peopleOnly && <Button aria-expanded={filtersOpen} onClick={() => updateQuery('filters', filtersOpen ? '' : 'open')}>Filters</Button>}
      {peopleOnly && filtersOpen && <>
        {([{ key:'savedBy', label:'Saved in WhatsApp by', value:savedBy }, { key:'inboundTo', label:'Wrote privately to', value:inboundTo }]).map(field =>
          <Select key={field.key} aria-label={field.label} placeholder={field.label} allowClear value={field.value || undefined}
            options={data.bots.map(bot => ({ value:bot.bindingId, label:bot.name }))} onChange={value => updateQuery(field.key, value ?? '')} />)}
        <Select aria-label="Profile source" placeholder="Profile source" allowClear value={profileSource || undefined}
          options={[{ value:'direct', label:'Direct private assignment' }, { value:'inherited', label:'Inherited from a group or community' }]}
          onChange={value => updateQuery('profileSource', value ?? '')} />
        <Select aria-label="Filter by Bot Profile" placeholder="Bot Profile" showSearch optionFilterProp="label" allowClear value={profileId || undefined}
          options={profiles} onChange={value => updateQuery('profileId', value ?? '')} />
      </>}
      {!peopleOnly && <><div className="crew-filter-scroll"><Segmented<Filter> value={filter} onChange={setFilter} options={[
        { value: 'all', label: 'All' }, { value: 'communities', label: `Communities ${counts.communities}` }, { value: 'groups', label: `Groups ${counts.groups}` },
        { value: 'people', label: `People ${counts.people}` }, ...(data.bots.length > 1 ? [{ value: 'differ' as Filter, label: `Profiles differ ${counts.differ}` }] : [])]} /></div>
      <div className="crew-filter-scroll"><Segmented<Kind> aria-label="Production or test groups" value={kind} onChange={setKind} options={[
        { value: 'production', label: `Production ${counts.production}` }, { value: 'fixture', label: `Fixtures ${counts.fixture}` }, { value: 'both', label: 'Both' }]} /></div>
      <div className="crew-filter-scroll"><Segmented<When> aria-label="Current or former chats" value={when} onChange={setWhen} options={[
        { value: 'current', label: `Current ${counts.current}` }, { value: 'former', label: `Former ${counts.former}` }, { value: 'both', label: 'Both' }]} /></div></>}
    </Space>
    <div className={`crew-chats-layout${panel ? ' has-panel' : ''}`}>
      <div className="crew-chats-list">
        {show('communities') ? communities.map(unit => <Card key={unit.id ?? unit.name} size="small" className="crew-section"
          title={<Space wrap><Tag color="blue">Community</Tag><span>{unit.name}</span>{kind === 'both' ? <FixtureTag status={unit.fixture} /> : null}
            <Typography.Text type="secondary">{unit.chats.length} chats · {unit.members} members · {profilesSummary(unit, data.bots)}</Typography.Text></Space>}
          extra={unit.id ? <Button type="link" onClick={() => navigate(communityLink(unit.id!))}>Open community</Button> : null}>
          {chatList(unit.chats, unit)}
        </Card>) : null}
        {show('groups') && groups.length ? <Card size="small" className="crew-section" title={<Space><span>Groups</span><Typography.Text type="secondary">not in a community</Typography.Text></Space>}>
          {chatList(groups, null)}
        </Card> : null}
        {show('people') && filter !== 'differ' ? <Card size="small" className="crew-section"
          title={peopleOnly ? undefined : 'People'}
          extra={data.people.total > data.people.rows.length ? <Typography.Text type="secondary">{data.people.rows.length} of {data.people.total}: search to find others</Typography.Text> : null}>
          {peopleTable}
        </Card> : null}
        {!communities.length && !groups.length && !(show('people') && data.people.rows.length)
          ? <Empty description={search || kind !== 'both' || when !== 'both' ? 'Nothing matches.' : 'This crew is in no chats yet.'} /> : null}
      </div>
      {panel}
    </div>
  </div>;
}

/** Why a former chat is listed: which crew bots left, were removed or dismantled it. */
function formerLine(chat: CrewChat, bots: CrewBot[]): string {
  const gone = bots.flatMap(bot => { const departure = chat.cells[bot.bindingId]?.departure; return departure ? [{ bot, departure }] : []; });
  const parts = gone.map(({ bot, departure }) => `${bot.name} ${departure === 'dismantled' ? 'dismantled it' : departure === 'removed' ? 'was removed' : 'left'}`);
  const via = chat.dismantled?.via === 'community' ? ' with its community' : '';
  return `${parts.join(' · ')}${via}${chat.dismantled ? ` (${new Date(chat.dismantled.at).toLocaleDateString()})` : ''}`;
}

function profilesSummary(unit: CrewUnit, bots: CrewBot[]): string {
  const counts = bots.map(bot => unit.profilesPerBot[bot.bindingId] ?? 0);
  const max = Math.max(0, ...counts);
  return max === 1 ? '1 profile' : `${max} profiles${bots.length > 1 ? ' per bot' : ''}`;
}

/** Messages are read and sent as one bot: pick which. */
function OpenAs(props: { bots: CrewBot[]; chat: CrewChat | undefined; onOpen: (bindingId: string, panel?: string) => void }): ReactElement {
  // A bot that left can still read what it archived there.
  const bots = props.chat ? props.bots.filter(bot => props.chat!.cells[bot.bindingId]?.present || props.chat!.cells[bot.bindingId]?.departure) : props.bots;
  if (!bots.length) return <Empty description="No bot of this crew is in this chat." />;
  return <Space direction="vertical" className="full-width">
    <Typography.Text type="secondary">{props.chat?.former ? 'No crew bot is in this chat any more: its archive is read as one bot.' : 'Messages are read and sent as one bot.'}</Typography.Text>
    {bots.map(bot => <Space key={bot.bindingId} wrap>
      <Button type="primary" onClick={() => props.onOpen(bot.bindingId)}>Open in Chats as {bot.name}</Button>
      <Button onClick={() => props.onOpen(bot.bindingId, 'settings')}>Settings</Button>
    </Space>)}
  </Space>;
}
