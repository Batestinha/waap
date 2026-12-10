import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { Alert, Button, Card, Empty, Grid, Input, Segmented, Space, Spin, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { X } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { errorMessage, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { CrewChatBots } from '../groups/CrewChatBots';
import { CrewPersonProfiles } from '../whatsapp/CrewPersonProfiles';
import { DISTRIBUTION_LABEL, ORIGIN_LABEL, ProfileCell, pagePath, profilesDiffer, runAction, useCrew,
  type CrewBot, type CrewChat, type CrewChats, type CrewPerson, type CrewUnit } from './crewModel';

type Filter = 'all' | 'communities' | 'groups' | 'people' | 'differ';

/**
 * Bot Profiles console (user 12-10, mockup "Chats"): every chat a bot of the crew is in, grouped by community, then
 * standalone groups, then people; one column per crew bot with the profile it uses there. A chat opens a side panel
 * with each bot's profile choice and links to read or reply as one bot.
 */
export function CrewChatsPage(props: RoutedPageProps): ReactElement {
  const crew = useCrew(props);
  const screens = Grid.useBreakpoint();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<CrewChats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const selectedId = params.get('chatId') ?? '';
  const crewId = crew?.crewId ?? '';

  const load = useCallback(async () => {
    if (!crewId) return;
    try { setError(null); setData(await runAction<CrewChats>('crew.chats', { crewId, ...(search ? { query: search } : {}) })); }
    catch (failure) { setError(errorMessage(failure)); }
  }, [crewId, search]);
  useEffect(() => { void load(); }, [load, props.refreshKey]);
  useEffect(() => { const timer = window.setTimeout(() => setSearch(query.trim()), 300); return () => window.clearTimeout(timer); }, [query]);

  const profileList = useOptionalPageData<unknown[]>(crew ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId: crew.bindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const profiles = useMemo(() => asArray(profileList.data).map(asRecord).filter(row => stringValue(row.kind) !== 'GLOBAL')
    .map(row => ({ value: stringValue(row.id), label: stringValue(row.name, stringValue(row.id)) })), [profileList.data]);

  if (!crew) return <Alert type="info" showIcon message="Choose a crew or a bot in the rail." />;
  if (error) return <Alert type="error" showIcon message={error} action={<Button onClick={() => void load()}>Retry</Button>} />;
  if (!data) return <Spin />;

  const needle = search.toLocaleLowerCase();
  const matches = (chat: CrewChat) => (!needle || chat.displayName.toLocaleLowerCase().includes(needle)) && (filter !== 'differ' || profilesDiffer(chat));
  const communities = data.communities.map(unit => ({ ...unit, chats: unit.chats.filter(matches) }))
    .filter(unit => unit.chats.length || (!needle && filter !== 'differ'));
  const groups = data.groups.filter(matches);
  const counts = {
    communities: data.communities.length, groups: data.groups.length, people: data.people.total,
    differ: [...data.communities.flatMap(unit => unit.chats), ...data.groups].filter(profilesDiffer).length
  };
  const show = (section: Filter) => filter === 'all' || filter === section || (filter === 'differ' && section !== 'people');
  const select = (chatId: string) => { const next = new URLSearchParams(params); next.set('chatId', chatId); setParams(next); };
  const close = () => { const next = new URLSearchParams(params); next.delete('chatId'); setParams(next); };
  const allChats = [...data.communities.flatMap(unit => unit.chats.map(chat => ({ chat, unit }))), ...data.groups.map(chat => ({ chat, unit: null as CrewUnit | null }))];
  const selectedChat = allChats.find(entry => entry.chat.chatId === selectedId);
  const selectedPerson = data.people.rows.find(person => person.chatId === selectedId);
  const unitsPath = pagePath(props, 'units', '/crew/communities');

  const answers = (chat: CrewChat): ReactElement => {
    const acting = data.bots.filter(bot => chat.cells[bot.bindingId]?.acts);
    if (acting.length === 1) return <Typography.Text type="secondary">{acting[0]!.name}</Typography.Text>;
    if (!acting.length) return <Typography.Text type="secondary">Nobody</Typography.Text>;
    return chat.distribution ? <Tag color="gold">{DISTRIBUTION_LABEL[chat.distribution]}</Tag>
      : <Typography.Text type="secondary">{DISTRIBUTION_LABEL[data.distribution]}</Typography.Text>;
  };
  const compact = Boolean(selectedChat || selectedPerson) || !screens.lg;
  const botColumns = (unitName?: string) => data.bots.map(bot => ({
    title: <Tooltip title={bot.standing === 'employer' ? 'Employer' : bot.standing === 'worker' ? 'Worker' : undefined}>{bot.name}</Tooltip>,
    key: bot.bindingId, width: '24%',
    render: (_: unknown, chat: CrewChat) => <ProfileCell cell={chat.cells[bot.bindingId]} unitName={unitName} />
  }));
  const chatTable = (chats: CrewChat[], unit: CrewUnit | null) => <Table<CrewChat> size="small" rowKey="chatId" dataSource={chats}
    pagination={chats.length > 15 ? { pageSize: 15, size: 'small' } : false} scroll={{ x: 'max-content' }}
    rowClassName={chat => chat.chatId === selectedId ? 'crew-row-selected' : ''}
    onRow={chat => ({ onClick: () => select(chat.chatId), style: { cursor: 'pointer' } })}
    columns={[
      { title: 'Chat', key: 'chat', render: (_, chat) => <div className="crew-chat-name">
        <Typography.Text strong>{chat.displayName}</Typography.Text>
        <Typography.Text type="secondary">{unit ? ORIGIN_LABEL[chat.origin ?? ''] ?? 'Group' : `${chat.members} ${chat.members === 1 ? 'member' : 'members'}`}</Typography.Text>
        {compact && data.bots.length > 1 ? <span className="crew-chat-answers"><Typography.Text type="secondary">Answers: </Typography.Text>{answers(chat)}</span> : null}
      </div> },
      ...botColumns(unit?.name),
      ...(data.bots.length > 1 && !compact ? [{ title: 'Who answers', key: 'answers', render: (_: unknown, chat: CrewChat) => answers(chat) }] : [])
    ]} />;

  const peopleTable = <Table<CrewPerson> size="small" rowKey="identityId" dataSource={data.people.rows}
    pagination={data.people.rows.length > 20 ? { pageSize: 20, size: 'small' } : false} scroll={{ x: 'max-content' }}
    rowClassName={person => person.chatId === selectedId ? 'crew-row-selected' : ''}
    onRow={person => ({ onClick: () => select(person.chatId), style: { cursor: 'pointer' } })}
    columns={[
      { title: 'Person', key: 'person', render: (_, person) => <div className="crew-chat-name">
        <Typography.Text strong>{person.name}</Typography.Text>
        <Typography.Text type="secondary">{person.units.length ? person.units.join(', ') : 'No groups'}{compact && person.asked ? ' · answered which' : ''}</Typography.Text>
      </div> },
      ...data.bots.map(bot => ({ title: bot.name, key: bot.bindingId, width: '24%', render: (_: unknown, person: CrewPerson) => {
        const cell = person.cells[bot.bindingId];
        if (!data.profilesV2) return <Typography.Text type="secondary">Bot Profiles is off</Typography.Text>;
        if (cell?.standsAside) return <Tag className="crew-pill is-none">Doesn't act</Tag>;
        const contexts = cell?.contexts ?? [];
        if (!contexts.length) return <Typography.Text type="secondary">None · plugins decide, as before</Typography.Text>;
        if (contexts.length === 1) return <Tag className="crew-pill">{contexts[0]!.label}</Tag>;
        return <Tooltip title={<div>{contexts.map(context => <div key={context.label}>{context.label}</div>)}</div>}>
          <Tag className="crew-pill">{contexts.length} profiles</Tag></Tooltip>;
      } })),
      ...(compact ? [] : [{ title: 'Asked which', key: 'asked', render: (_: unknown, person: CrewPerson) => <Typography.Text type="secondary">{person.asked ? 'Answered' : '—'}</Typography.Text> }])
    ]} locale={{ emptyText: 'No private chats with a profile yet.' }} />;

  const panel = selectedChat || selectedPerson ? <aside className="crew-chat-panel" aria-label="Selected chat">
    <div className="crew-chat-panel-head">
      <div>
        <Typography.Text type="secondary">{selectedChat ? selectedChat.unit ? `${selectedChat.unit.name} · ${ORIGIN_LABEL[selectedChat.chat.origin ?? ''] ?? 'group'}` : 'Group' : 'Private chat'}</Typography.Text>
        <Typography.Title level={4}>{selectedChat?.chat.displayName ?? selectedPerson?.name}</Typography.Title>
      </div>
      <Button type="text" icon={<X size={18} />} aria-label="Close" onClick={close} />
    </div>
    <Tabs items={[
      { key: 'profiles', label: 'Bot profiles', children: selectedChat
        ? <CrewChatBots key={selectedId} chatId={selectedId} displayName={selectedChat.chat.displayName} runtimeBindingId={crew.bindingId} profiles={profiles} onChanged={() => void load()} />
        : <CrewPersonProfiles key={selectedId} chatId={selectedId} runtimeBindingId={crew.bindingId} profiles={profiles} /> },
      { key: 'conversation', label: 'Conversation', children: <OpenAs bots={data.bots} chat={selectedChat?.chat}
        onOpen={(bindingId, panelName) => navigate(withQueryParams(pagePath(props, 'chat-archive', '/whatsapp/archive'),
          { runtimeBindingId: bindingId, chatId: selectedId, ...(panelName ? { panel: panelName } : {}) }))} /> }
    ]} />
    {selectedChat?.unit?.id ? <Button type="link" onClick={() => navigate(withQueryParams(unitsPath, { unitId: selectedChat.unit!.id!, runtimeBindingId: crew.bindingId }))}>
      Open {selectedChat.unit.kind === 'COMMUNITY' ? 'community' : 'group'} page</Button> : null}
  </aside> : null;

  return <div className="crew-page">
    <div className="crew-page-head">
      <div>
        <Typography.Title level={3}>Chats</Typography.Title>
        <Typography.Paragraph type="secondary">Every chat a bot of {crew.name} is in, grouped by community. One column per crew bot: the Bot Profile it uses in that chat.</Typography.Paragraph>
      </div>
    </div>
    {!data.profilesV2 ? <Alert type="info" showIcon message="Bot Profiles is off: each bot still uses its settings entries. Switch it on on the Crew page." /> : null}
    <Space wrap className="crew-filters">
      <Input.Search allowClear aria-label="Search chats and people" placeholder="Search chats and people" value={query} onChange={event => setQuery(event.target.value)} style={{ width: 300 }} />
      <div className="crew-filter-scroll"><Segmented<Filter> value={filter} onChange={setFilter} options={[
        { value: 'all', label: 'All' }, { value: 'communities', label: `Communities ${counts.communities}` }, { value: 'groups', label: `Groups ${counts.groups}` },
        { value: 'people', label: `People ${counts.people}` }, ...(data.bots.length > 1 ? [{ value: 'differ' as Filter, label: `Profiles differ ${counts.differ}` }] : [])]} /></div>
    </Space>
    <div className={`crew-chats-layout${panel ? ' has-panel' : ''}`}>
      <div className="crew-chats-list">
        {show('communities') ? communities.map(unit => <Card key={unit.id ?? unit.name} size="small" className="crew-section"
          title={<Space wrap><Tag color="blue">Community</Tag><span>{unit.name}</span>
            <Typography.Text type="secondary">{unit.chats.length} chats · {unit.members} members · {profilesSummary(unit, data.bots)}</Typography.Text></Space>}
          extra={unit.id ? <Button type="link" onClick={() => navigate(withQueryParams(unitsPath, { unitId: unit.id!, runtimeBindingId: crew.bindingId }))}>Open community</Button> : null}>
          {chatTable(unit.chats, unit)}
        </Card>) : null}
        {show('groups') && groups.length ? <Card size="small" className="crew-section" title={<Space><span>Groups</span><Typography.Text type="secondary">not in a community</Typography.Text></Space>}>
          {chatTable(groups, null)}
        </Card> : null}
        {show('people') && filter !== 'differ' ? <Card size="small" className="crew-section"
          title={<Space wrap><span>People</span><Typography.Text type="secondary">private chats: each person gets the profiles of their groups and communities, plus private-only ones</Typography.Text></Space>}
          extra={data.people.total > data.people.rows.length ? <Typography.Text type="secondary">{data.people.rows.length} of {data.people.total}: search to find others</Typography.Text> : null}>
          {peopleTable}
        </Card> : null}
        {!communities.length && !groups.length && !data.people.rows.length ? <Empty description={search ? 'Nothing matches.' : 'This crew is in no chats yet.'} /> : null}
      </div>
      {panel}
    </div>
  </div>;
}

function profilesSummary(unit: CrewUnit, bots: CrewBot[]): string {
  const counts = bots.map(bot => unit.profilesPerBot[bot.bindingId] ?? 0);
  const max = Math.max(0, ...counts);
  return max === 1 ? '1 profile' : `${max} profiles${bots.length > 1 ? ' per bot' : ''}`;
}

/** Messages are read and sent as one bot: pick which. */
function OpenAs(props: { bots: CrewBot[]; chat: CrewChat | undefined; onOpen: (bindingId: string, panel?: string) => void }): ReactElement {
  const bots = props.chat ? props.bots.filter(bot => props.chat!.cells[bot.bindingId]?.present) : props.bots;
  if (!bots.length) return <Empty description="No bot of this crew is in this chat." />;
  return <Space direction="vertical" className="full-width">
    <Typography.Text type="secondary">Messages are read and sent as one bot.</Typography.Text>
    {bots.map(bot => <Space key={bot.bindingId} wrap>
      <Button type="primary" onClick={() => props.onOpen(bot.bindingId)}>Open as {bot.name}</Button>
      <Button onClick={() => props.onOpen(bot.bindingId, 'whatsapp')}>WhatsApp settings ({bot.name})</Button>
    </Space>)}
  </Space>;
}
